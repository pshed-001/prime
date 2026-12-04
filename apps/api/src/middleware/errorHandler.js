import { logger, redactUrl, redactSensitive } from '../lib/logger.js'
import {
  AppError,
  ErrorCodes,
  ErrorMessage,
  detectPrismaFriendlyError,
  getResponseStatus
} from '../lib/errors.js'
import { fail } from '../lib/response.js'

export function notFoundHandler(req, res) {
  return fail(
    res,
    new AppError(ErrorCodes.NOT_FOUND, ErrorMessage[ErrorCodes.NOT_FOUND], { status: 404 })
  )
}

// Express 5 catches async errors automatically and forwards them here.
export function globalErrorHandler(err, req, res, next) {
  // fail() performs the same Prisma -> AppError mapping; mirror it here so the
  // logged status/code are the ones actually sent to the client (M3).
  let outgoing = err
  try {
    outgoing = detectPrismaFriendlyError(err)
  } catch (mapped) {
    outgoing = mapped
  }
  const status = getResponseStatus(outgoing, res.statusCode)

  logger.error('[http] request failed', {
    method: req.method,
    path: redactUrl(req.originalUrl),
    status,
    userId: req.user?.id ?? null,
    deviceId: req.deviceId ?? null,
    ip: req.ip ?? null,
    code: outgoing?.code ?? err?.code ?? null,
    error: redactSensitive(outgoing?.message ?? err?.message),
    // Field-level Zod issues are what make a 422 actionable; without them every
    // rejected sync batch looks identical in the log.
    details: outgoing?.details ?? null
  })
  // Never leak stack traces in production (rule API-03 / C-01).
  if (req.app.get('env') === 'production' && err?.stack) {
    delete err.stack
  }
  return fail(res, outgoing)
}
