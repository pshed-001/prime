import { createHash, timingSafeEqual } from 'node:crypto'
import argon2 from 'argon2'
import { env } from '../config/env.js'

export function argon2Options() {
  return {
    type: argon2.argon2id,
    memoryCost: env.argon2.memoryCost,
    timeCost: env.argon2.timeCost,
    parallelism: env.argon2.parallelism
  }
}

export function hashPassword(plain) {
  return argon2.hash(plain, argon2Options())
}

export function verifyPassword(hash, plain) {
  return argon2.verify(hash, plain, argon2Options())
}

// Token values are high-entropy (signed JWTs or randomUUID()), so a fast
// deterministic digest is sufficient and - unlike Argon2id's random salt -
// lets the API look a token up by hash with findUnique(). Argon2id here made
// every hashToken() call return a different value, so refresh, e-mail
// verification and password reset could never find their stored record.
export function hashToken(token) {
  return createHash('sha256').update(token).digest('hex')
}

export function verifyTokenHash(hash, token) {
  const expected = Buffer.from(hashToken(token), 'utf8')
  const actual = Buffer.from(hash ?? '', 'utf8')
  return expected.length === actual.length && timingSafeEqual(expected, actual)
}