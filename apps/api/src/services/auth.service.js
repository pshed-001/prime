import { v7 as uuidv7 } from 'uuid'
import { prisma, basePrisma, TRANSACTION_OPTIONS } from '../lib/prisma.js'
import { asUser, withRls, withAnonymousTokenLookup } from '../lib/rls.js'
import { generateBase32Secret, verifyTotp, otpauthUrl } from '../lib/totp.js'
import { logger, redactSensitive } from '../lib/logger.js'
import { env } from '../config/env.js'
import { hashPassword, verifyPassword, hashToken } from '../lib/argon2.js'
import { AppError, ErrorCodes, ErrorMessage } from '../lib/errors.js'
import { serializeRecord } from '../lib/serialize.js'
import { sendVerificationEmail, sendPasswordResetEmail } from '../lib/email.js'
import { AccountLockedError, ipKey } from '../middleware/rateLimit.js'
import * as expenseService from './expense.service.js'
import * as assetService from './asset.service.js'
import {
  EMAIL_VERIFY_EXPIRY_HOURS,
  PASSWORD_RESET_EXPIRY_MINUTES
} from '@prime/shared'
import jwt from 'jsonwebtoken'

const MAX_FAILED_ATTEMPTS = 10
const ACCOUNT_LOCK_MS = 10 * 60 * 1000
const FAILURE_WINDOW_MS = 15 * 60 * 1000
const MAX_IP_FAILURES = 20

// Per-IP failure counters complement the per-account counter: an attacker who
// knows an email cannot lock somebody else's account from a single address,
// while distributed brute force still trips the account lock (M5).
const failuresByIp = new Map()
const ipsByUser = new Map()

function pruneFailures(now) {
  for (const [key, entry] of failuresByIp) {
    if (entry.expiresAt <= now) failuresByIp.delete(key)
  }
  for (const [key, ips] of ipsByUser) {
    for (const [ip, expiresAt] of ips) {
      if (expiresAt <= now) ips.delete(ip)
    }
    if (ips.size === 0) ipsByUser.delete(key)
  }
}

function noteFailure(ipAddress, userId, now = Date.now()) {
  pruneFailures(now)
  const key = ipAddress || 'unknown'
  const entry = failuresByIp.get(key) ?? { count: 0, expiresAt: now + FAILURE_WINDOW_MS }
  entry.count += 1
  failuresByIp.set(key, entry)

  let ips = userId ? ipsByUser.get(userId) : null
  if (userId) {
    if (!ips) {
      ips = new Map()
      ipsByUser.set(userId, ips)
    }
    ips.set(key, now + FAILURE_WINDOW_MS)
  }
  return { ipFailures: entry.count, distinctIps: ips?.size ?? 0 }
}

function clearFailures(userId, ipAddress) {
  if (userId) ipsByUser.delete(userId)
  if (ipAddress) failuresByIp.delete(ipAddress)
}

function invalidCredentials() {
  return new AppError(ErrorCodes.INVALID_CREDENTIALS, ErrorMessage[ErrorCodes.INVALID_CREDENTIALS], {
    status: 401
  })
}

async function handleLoginFailure({ user, ipAddress, error }) {
  const { ipFailures, distinctIps } = noteFailure(ipAddress, user?.id ?? null)
  if (user) {
    const failedAttempts = user.failedAttempts + 1
    // Lock only on a combined signal: enough account failures AND failures
    // observed from more than one address. A single hostile IP gets throttled
    // instead of being able to deny service to the account owner.
    const lockedUntil =
      failedAttempts >= MAX_FAILED_ATTEMPTS && distinctIps >= 2
        ? new Date(Date.now() + ACCOUNT_LOCK_MS)
        : null
    await prisma.user.update({
      where: { id: user.id },
      data: { failedAttempts, lockedUntil }
    })
    if (lockedUntil) throw AccountLockedError(lockedUntil)
  }
  if (ipFailures > MAX_IP_FAILURES) {
    throw new AppError(
      ErrorCodes.RATE_LIMIT_EXCEEDED,
      ErrorMessage[ErrorCodes.RATE_LIMIT_EXCEEDED],
      { status: 429 }
    )
  }
  throw error
}

// ------------------------------------------------------------------ JWT (M6)

// jti makes every issuance unique even within the same second (JWT iat has
// one-second resolution). Without it a refresh issued immediately after login
// is byte-identical to the original, which collides on tokenHash.
export function signAccessToken(userId, tokenFamilyId) {
  return jwt.sign({ userId, tokenFamilyId, typ: 'access', jti: uuidv7() }, env.jwtSecret, {
    algorithm: 'HS256',
    expiresIn: env.jwtExpiresIn
  })
}

export function signRefreshToken(userId, tokenFamilyId) {
  return jwt.sign({ userId, tokenFamilyId, typ: 'refresh', jti: uuidv7() }, env.jwtRefreshSecret, {
    algorithm: 'HS256',
    expiresIn: env.jwtRefreshExpiresIn
  })
}

function verifyJwt(rawToken, secret, expectedTyp) {
  const payload = jwt.verify(rawToken, secret, { algorithms: ['HS256'] })
  if (!payload || payload.typ !== expectedTyp || !payload.userId) {
    throw new Error('Unexpected JWT type')
  }
  return payload
}

function createRefreshRecord(tx, { userId, tokenFamilyId, tokenHash }) {
  return tx.refreshToken.create({
    data: {
      id: uuidv7(),
      userId,
      tokenFamilyId,
      tokenHash,
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000)
    }
  })
}

async function issueTokenPair(userId, tokenFamilyId) {
  const accessToken = signAccessToken(userId, tokenFamilyId)
  const refreshToken = signRefreshToken(userId, tokenFamilyId)
  const tokenHash = await hashToken(refreshToken)
  await asUser(userId, () =>
    prisma.refreshToken.create({
      data: {
        id: uuidv7(),
        userId,
        tokenFamilyId,
        tokenHash,
        expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000)
      }
    })
  )
  return { accessToken, refreshToken }
}

async function assertPassword(user, password) {
  let matches = false
  try {
    matches = await verifyPassword(user.passwordHash, password)
  } catch {
    matches = false
  }
  if (!matches) throw invalidCredentials()
  return user
}

// ---------------------------------------------------------------- register

export async function register({ email, password, timezone, baseCurrency }) {
  const existing = await prisma.user.findUnique({ where: { email } })
  if (existing) {
    throw new AppError(ErrorCodes.EMAIL_ALREADY_EXISTS, ErrorMessage[ErrorCodes.EMAIL_ALREADY_EXISTS], {
      status: 409
    })
  }

  const passwordHash = await hashPassword(password)
  const userId = uuidv7()
  const token = crypto.randomUUID()
  const tokenHash = await hashToken(token)

  // user_settings and password_reset_tokens carry FORCE RLS with WITH CHECK:
  // the creating transaction must run on one connection that first sets
  // app.current_user_id to the new user's id (DB-09, M1).
  await basePrisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.current_user_id', ${userId}, TRUE)`
    await tx.user.create({ data: { id: userId, email, passwordHash } })
    await tx.userSettings.create({ data: { id: uuidv7(), userId, timezone, baseCurrency } })
    await tx.passwordResetToken.create({
      data: {
        id: uuidv7(),
        userId,
        tokenHash,
        expiresAt: new Date(Date.now() + EMAIL_VERIFY_EXPIRY_HOURS * 60 * 60 * 1000),
        usedAt: null,
        purpose: 'EMAIL_VERIFY'
      }
    })
  }, TRANSACTION_OPTIONS)

  // Fire-and-forget: the response must stay in the ms range; failures are still
  // captured and logged (matching the previous try/catch semantics).
  sendVerificationEmail({ to: email, token }).catch((error) => {
    logger.error('[auth] verification email send failed', { email, error: redactSensitive(error.message) })
  })

  return { message: 'Account created. Check your email to verify your account.' }
}

// -------------------------------------------------------------- verifyEmail

export async function verifyEmail(token) {
  const tokenHash = await hashToken(token)
  const record = await withAnonymousTokenLookup((tx) =>
    tx.passwordResetToken.findUnique({ where: { tokenHash } })
  )
  const invalid = () =>
    new AppError(
      ErrorCodes.INVALID_VERIFICATION_TOKEN,
      ErrorMessage[ErrorCodes.INVALID_VERIFICATION_TOKEN],
      { status: 400 }
    )
  if (!record || record.purpose !== 'EMAIL_VERIFY') throw invalid()
  if (record.usedAt || record.expiresAt < new Date()) throw invalid()

  // H4: one base-client transaction + one SET LOCAL for both statements.
  const claimed = await asUser(record.userId, () =>
    withRls(async (tx) => {
      const result = await tx.passwordResetToken.updateMany({
        where: { id: record.id, usedAt: null, expiresAt: { gt: new Date() } },
        data: { usedAt: new Date() }
      })
      if (result.count !== 1) return false
      await tx.user.update({ where: { id: record.userId }, data: { emailVerified: true } })
      return true
    })
  )
  if (!claimed) throw invalid()
  return { message: 'Email verified. You can now log in.' }
}

// ------------------------------------------------------------------- login

export async function login({ email, password, totpCode, ipAddress }) {
  // users is not RLS-protected: lookup by email works without a session var.
  const user = await prisma.user.findUnique({ where: { email } })
  if (!user) {
    // Byte-identical to wrong-password (API-05). No user enumeration.
    await handleLoginFailure({ user: null, ipAddress, error: invalidCredentials() })
  }
  if (!user.emailVerified) {
    throw new AppError(ErrorCodes.EMAIL_NOT_VERIFIED, ErrorMessage[ErrorCodes.EMAIL_NOT_VERIFIED], {
      status: 403
    })
  }
  if (user.lockedUntil && user.lockedUntil > new Date()) {
    throw AccountLockedError(user.lockedUntil)
  }

  const valid = await verifyPassword(user.passwordHash, password)
  if (!valid) {
    await handleLoginFailure({ user, ipAddress, error: invalidCredentials() })
  }

  // FR-AUTH-06: a second factor when the user enabled MFA. Missing code and a
  // wrong code are distinguishable (MFA_REQUIRED 403 vs INVALID_MFA_CODE 401).
  // Failed TOTP attempts count toward the combined lockout (M5).
  if (user.mfaEnabled) {
    if (!totpCode) {
      throw new AppError(ErrorCodes.MFA_REQUIRED, ErrorMessage[ErrorCodes.MFA_REQUIRED], {
        status: 403
      })
    }
    if (!verifyTotp(user.mfaSecret, totpCode)) {
      await handleLoginFailure({
        user,
        ipAddress,
        error: new AppError(ErrorCodes.INVALID_MFA_CODE, ErrorMessage[ErrorCodes.INVALID_MFA_CODE], {
          status: 401
        })
      })
    }
  }

  if (user.failedAttempts > 0 || user.lockedUntil) {
    await prisma.user.update({
      where: { id: user.id },
      data: { failedAttempts: 0, lockedUntil: null }
    })
  }
  clearFailures(user.id, ipAddress)

  const tokenFamilyId = uuidv7()
  const { accessToken, refreshToken } = await issueTokenPair(user.id, tokenFamilyId)

  // user_settings is FORCE RLS: read it under the authenticated user's id.
  const settings =
    (await asUser(user.id, () =>
      prisma.user.findUnique({ where: { id: user.id }, select: { settings: true } })
    ))?.settings ?? null

  return {
    accessToken,
    refreshToken,
    user: serializeRecord({
      id: user.id,
      email: user.email,
      emailVerified: user.emailVerified,
      settings: settings
        ? {
            timezone: settings.timezone,
            baseCurrency: settings.baseCurrency,
            dailyBudget: settings.dailyBudget,
            theme: settings.theme
          }
        : null
    })
  }
}

// ------------------------------------------------------------- MFA (FR-AUTH-06)

export async function startMfaSetup(userId, password) {
  const user = await prisma.user.findUnique({ where: { id: userId } })
  if (!user) {
    throw new AppError(ErrorCodes.NOT_FOUND, ErrorMessage[ErrorCodes.NOT_FOUND], { status: 404 })
  }
  await assertPassword(user, password)
  if (user.mfaEnabled) {
    throw new AppError(ErrorCodes.FORBIDDEN, 'Two-factor authentication is already enabled.', {
      status: 409
    })
  }
  const secret = generateBase32Secret()
  // Rotate the pending secret on every setup until the confirm step succeeds.
  await prisma.user.update({ where: { id: userId }, data: { mfaSecret: secret } })
  return serializeRecord({ secret, otpauthUrl: otpauthUrl(secret, user.email) })
}

export async function confirmMfaSetup({ userId, password, totpCode }) {
  const user = await prisma.user.findUnique({ where: { id: userId } })
  if (!user) {
    throw new AppError(ErrorCodes.NOT_FOUND, ErrorMessage[ErrorCodes.NOT_FOUND], { status: 404 })
  }
  await assertPassword(user, password)
  if (user.mfaEnabled) {
    throw new AppError(ErrorCodes.FORBIDDEN, 'Two-factor authentication is already enabled.', {
      status: 409
    })
  }
  if (!verifyTotp(user.mfaSecret, totpCode)) {
    throw new AppError(ErrorCodes.INVALID_MFA_CODE, ErrorMessage[ErrorCodes.INVALID_MFA_CODE], {
      status: 401
    })
  }
  await prisma.user.update({ where: { id: userId }, data: { mfaEnabled: true } })
  return serializeRecord({ message: 'Two-factor authentication enabled.' })
}

export async function disableMfa({ userId, totpCode }) {
  const user = await prisma.user.findUnique({ where: { id: userId } })
  if (!user) {
    throw new AppError(ErrorCodes.NOT_FOUND, ErrorMessage[ErrorCodes.NOT_FOUND], { status: 404 })
  }
  if (user.mfaEnabled && !verifyTotp(user.mfaSecret, totpCode)) {
    throw new AppError(ErrorCodes.INVALID_MFA_CODE, ErrorMessage[ErrorCodes.INVALID_MFA_CODE], {
      status: 401
    })
  }
  await prisma.user.update({
    where: { id: userId },
    data: { mfaEnabled: false, mfaSecret: null }
  })
  return serializeRecord({ message: 'Two-factor authentication disabled.' })
}

// ----------------------------------------------------------------- refresh

export async function refresh(rawRefreshToken) {
  let payload
  try {
    payload = verifyJwt(rawRefreshToken, env.jwtRefreshSecret, 'refresh')
  } catch (error) {
    if (error?.name === 'TokenExpiredError') {
      throw new AppError(ErrorCodes.REFRESH_TOKEN_EXPIRED, ErrorMessage[ErrorCodes.REFRESH_TOKEN_EXPIRED], {
        status: 401
      })
    }
    throw new AppError(ErrorCodes.TOKEN_INVALID, ErrorMessage[ErrorCodes.TOKEN_INVALID], {
      status: 401
    })
  }

  const tokenHash = await hashToken(rawRefreshToken)
  const record = await withAnonymousTokenLookup((tx) =>
    tx.refreshToken.findUnique({ where: { tokenHash } })
  )
  const invalid = () =>
    new AppError(ErrorCodes.TOKEN_INVALID, ErrorMessage[ErrorCodes.TOKEN_INVALID], { status: 401 })
  if (!record || record.userId !== payload.userId) throw invalid()
  if (record.expiresAt < new Date()) {
    throw new AppError(ErrorCodes.REFRESH_TOKEN_EXPIRED, ErrorMessage[ErrorCodes.REFRESH_TOKEN_EXPIRED], {
      status: 401
    })
  }

  const tokenFamilyId = record.tokenFamilyId
  const accessToken = signAccessToken(record.userId, tokenFamilyId)
  const refreshToken = signRefreshToken(record.userId, tokenFamilyId)
  const nextTokenHash = await hashToken(refreshToken)

  // H1/H4: claim, revoke-on-reuse and issue the replacement pair in ONE
  // base-client transaction with ONE SET LOCAL. A concurrent request with the
  // same token sees count===0 and revokes the whole family.
  const outcome = await asUser(record.userId, () =>
    withRls(async (tx) => {
      const claimed = await tx.refreshToken.updateMany({
        where: { id: record.id, consumed: false, expiresAt: { gt: new Date() } },
        data: { consumed: true, consumedAt: new Date() }
      })
      if (claimed.count !== 1) {
        await tx.refreshToken.updateMany({
          where: { tokenFamilyId, consumed: false },
          data: { consumed: true, consumedAt: new Date() }
        })
        return { reused: true }
      }
      await createRefreshRecord(tx, {
        userId: record.userId,
        tokenFamilyId,
        tokenHash: nextTokenHash
      })
      return { reused: false, tokens: { accessToken, refreshToken } }
    })
  )

  if (outcome.reused) {
    throw new AppError(ErrorCodes.REFRESH_TOKEN_REUSED, ErrorMessage[ErrorCodes.REFRESH_TOKEN_REUSED], {
      status: 401
    })
  }
  return outcome.tokens
}

// ------------------------------------------------------------------ logout

export async function logout(userId, familyId) {
  const where = familyId ? { userId, tokenFamilyId: familyId } : { userId }
  await asUser(userId, () =>
    prisma.refreshToken.updateMany({
      where,
      data: { consumed: true, consumedAt: new Date() }
    })
  )
  return {
    message: familyId ? 'Session signed out.' : 'Signed out on all devices.'
  }
}

// ---------------------------------------------------------------------- me

export async function getMe(userId) {
  const user = await asUser(userId, () =>
    prisma.user.findUnique({
      where: { id: userId },
      include: { settings: true }
    })
  )
  if (!user) {
    throw new AppError(ErrorCodes.NOT_FOUND, ErrorMessage[ErrorCodes.NOT_FOUND], { status: 404 })
  }
  return serializeRecord({
    id: user.id,
    email: user.email,
    emailVerified: user.emailVerified,
    mfaEnabled: user.mfaEnabled,
    settings: user.settings
      ? {
          timezone: user.settings.timezone,
          baseCurrency: user.settings.baseCurrency,
          dailyBudget: user.settings.dailyBudget,
          theme: user.settings.theme
        }
      : null
  })
}

export async function listActiveSessions(userId) {
  const families = await asUser(userId, () =>
    prisma.refreshToken.findMany({
      where: { userId, consumed: false },
      select: {
        tokenFamilyId: true,
        createdAt: true,
        expiresAt: true
      },
      orderBy: { createdAt: 'desc' }
    })
  )
  return serializeRecord(families)
}

// ---------------------------------------------------------- updateSettings

export async function updateSettings(userId, data) {
  if (data.mfaEnabled !== undefined) {
    throw new AppError(
      ErrorCodes.FORBIDDEN,
      'Use the dedicated two-factor endpoints to change MFA.',
      { status: 400 }
    )
  }
  const { totpCode: _totpCode, ...rest } = data

  const previous = await prisma.userSettings.findUnique({ where: { userId } })
  const previousBaseCurrency = previous?.baseCurrency ?? 'NGN'

  const settings = await prisma.userSettings.upsert({
    where: { userId },
    update: rest,
    create: {
      id: uuidv7(),
      userId,
      ...rest
    }
  })
  // Base currency change triggers a full historical recalculation of every
  // amountBase / valueBase in the new base currency (design doc 19.3).
  if (rest.baseCurrency && rest.baseCurrency !== previousBaseCurrency) {
    logger.info('[auth] base currency change; recomputing history', { userId, to: rest.baseCurrency })
    await Promise.all([
      expenseService.recomputeBaseCurrency(userId, rest.baseCurrency),
      assetService.recomputeBaseValues(userId, rest.baseCurrency)
    ])
  }
  return serializeRecord(settings)
}

// ---------------------------------------------------------- forgotPassword

export async function forgotPassword(email) {
  // Always succeeds - no user enumeration (design doc 9.4).
  const user = await prisma.user.findUnique({ where: { email } })
  if (user && user.emailVerified) {
    const token = crypto.randomUUID()
    const tokenHash = await hashToken(token)
    await asUser(user.id, () =>
      withRls(async (tx) => {
        await tx.passwordResetToken.updateMany({
          where: { userId: user.id, usedAt: null, purpose: 'PASSWORD_RESET' },
          data: { usedAt: new Date() }
        })
        await tx.passwordResetToken.create({
          data: {
            id: uuidv7(),
            userId: user.id,
            tokenHash,
            expiresAt: new Date(Date.now() + PASSWORD_RESET_EXPIRY_MINUTES * 60 * 1000),
            purpose: 'PASSWORD_RESET'
          }
        })
      })
    )
    // Fire-and-forget with the same logged failure handling (non-blocking).
    sendPasswordResetEmail({ to: email, token }).catch((error) => {
      logger.error('[auth] reset email failed', { email, error: redactSensitive(error.message) })
    })
  }
  return { message: 'If an account exists for that email, a reset link has been sent.' }
}

// ------------------------------------------------------------- resetPassword

export async function resetPassword(token, newPassword) {
  const tokenHash = await hashToken(token)
  const record = await withAnonymousTokenLookup((tx) =>
    tx.passwordResetToken.findUnique({ where: { tokenHash } })
  )
  const invalid = () =>
    new AppError(ErrorCodes.INVALID_RESET_TOKEN, ErrorMessage[ErrorCodes.INVALID_RESET_TOKEN], {
      status: 400
    })
  if (!record || record.purpose !== 'PASSWORD_RESET') throw invalid()
  if (record.usedAt || record.expiresAt < new Date()) throw invalid()

  const passwordHash = await hashPassword(newPassword)
  const claimed = await asUser(record.userId, () =>
    withRls(async (tx) => {
      const result = await tx.passwordResetToken.updateMany({
        where: { id: record.id, usedAt: null, expiresAt: { gt: new Date() } },
        data: { usedAt: new Date() }
      })
      if (result.count !== 1) return false
      await tx.user.update({ where: { id: record.userId }, data: { passwordHash } })
      // Invalidate all refresh token families (FR-AUTH-11).
      await tx.refreshToken.updateMany({
        where: { userId: record.userId, consumed: false },
        data: { consumed: true, consumedAt: new Date() }
      })
      return true
    })
  )
  if (!claimed) throw invalid()
  return { message: 'Password updated. Please log in.' }
}
