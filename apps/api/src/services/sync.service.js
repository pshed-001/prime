import { v7 as uuidv7 } from 'uuid'
import { Prisma } from '@prisma/client'
import { prisma } from '../lib/prisma.js'
import { asUser, withRls } from '../lib/rls.js'
import { serializeRecord } from '../lib/serialize.js'
import {
  saveIdempotencyResult,
  getIdempotencyResult
} from '../lib/idempotency.js'
import {
  AppError,
  ErrorCodes,
  ErrorMessage,
  getResponseStatus
} from '../lib/errors.js'
import { stripServerOwnedFields } from '@prime/shared'
import * as taskService from './task.service.js'
import * as expenseService from './expense.service.js'
import * as assetService from './asset.service.js'
import { logger } from '../lib/logger.js'

const MODEL_BY_TABLE = {
  tasks: 'task',
  expenses: 'expense',
  assets: 'asset'
}

async function ensureSyncedAt(userId, tableName, recordId, timestamp) {
  const model = MODEL_BY_TABLE[tableName]
  if (!model) return
  await asUser(userId, () =>
    prisma[model].updateMany({ where: { id: recordId }, data: { syncedAt: timestamp } })
  )
}

function conflict(serverRecord) {
  return new AppError(ErrorCodes.CONFLICT, ErrorMessage[ErrorCodes.CONFLICT], {
    status: 409,
    data: serializeRecord(serverRecord)
  })
}

function gone() {
  return new AppError(ErrorCodes.GONE, ErrorMessage[ErrorCodes.GONE], { status: 410 })
}

async function validateOwner(userId, tableName, recordId) {
  const model = MODEL_BY_TABLE[tableName]
  return asUser(userId, () => prisma[model].findFirst({ where: { id: recordId, userId } }))
}

async function setDeleteState(userId, tableName, recordId, deletedAt) {
  const model = MODEL_BY_TABLE[tableName]
  if (!model) throw new AppError(ErrorCodes.NOT_FOUND, ErrorMessage[ErrorCodes.NOT_FOUND], { status: 404 })

  // DB-07: tombstone written in the same transaction as the soft delete.
  const updated = await asUser(userId, () =>
    withRls(async (tx) => {
      const result = await tx[model].update({
        where: { id: recordId },
        data: { deletedAt }
      })
      await tx.tombstone.create({
        data: { id: uuidv7(), userId, tableName, recordId }
      })
      return result
    })
  )
  return serializeRecord(updated)
}

function withRecordId(handler, userId, payload, recordId) {
  // The client-generated record id must be the server id (DB-01). The sync
  // payload does not carry it - the envelope does. Strip again defensively in
  // case a caller bypassed the shared Zod schemas (H2).
  const clean = stripServerOwnedFields(payload)
  return handler(userId, { ...clean, id: recordId })
}

const CREATE_HANDLERS = {
  tasks: (userId, payload) => taskService.createTask({ userId, data: payload }),
  expenses: (userId, payload) => expenseService.createExpense({ userId, data: payload }),
  assets: (userId, payload) => assetService.createAsset({ userId, data: payload })
}

async function runOperation(userId, op, serverTimestamp) {
  const { idempotencyKey, operation, tableName, recordId, payload, clientVersion } = op

  if (operation === 'CREATE') {
    const existing = await validateOwner(userId, tableName, recordId)
    if (existing) {
      // Network retry of a CREATE - return the original record (idempotent).
      return { idempotencyKey, status: 201, serverRecord: serializeRecord(existing) }
    }
    const handler = CREATE_HANDLERS[tableName]
    if (!handler) throw new AppError(ErrorCodes.NOT_FOUND, ErrorMessage[ErrorCodes.NOT_FOUND], { status: 404 })
    const created = await withRecordId(handler, userId, payload, recordId)
    await ensureSyncedAt(userId, tableName, recordId, serverTimestamp)
    return { idempotencyKey, status: 201, serverRecord: created }
  }

  if (operation === 'UPDATE') {
    const existing = await validateOwner(userId, tableName, recordId)
    if (!existing) {
      // Server never saw the record - treat as CREATE (design doc 6.3).
      const handler = CREATE_HANDLERS[tableName]
      const created = await withRecordId(handler, userId, payload, recordId)
      await ensureSyncedAt(userId, tableName, recordId, serverTimestamp)
      return { idempotencyKey, status: 201, serverRecord: created }
    }
    if (existing.deletedAt) return { idempotencyKey, status: 410, serverRecord: serializeRecord(existing) }
    if (existing.version > clientVersion) {
      throw conflict(existing)
    }
    // Client is up to date with what it knows - last-write-wins, server applies.
    const updated = await applyUpdate(userId, tableName, recordId, payload, serverTimestamp)
    return { idempotencyKey, status: 200, serverRecord: updated }
  }

  if (operation === 'DELETE') {
    const existing = await validateOwner(userId, tableName, recordId)
    if (!existing || existing.deletedAt) {
      return { idempotencyKey, status: 410, serverRecord: existing ? serializeRecord(existing) : null }
    }
    const deleted = await setDeleteState(userId, tableName, recordId, serverTimestamp)
    return { idempotencyKey, status: 200, serverRecord: deleted }
  }

  throw new AppError(ErrorCodes.VALIDATION_FAILED, ErrorMessage[ErrorCodes.VALIDATION_FAILED], {
    status: 422
  })
}

async function applyUpdate(userId, tableName, recordId, payload, serverTimestamp) {
  const data = { ...stripServerOwnedFields(payload), syncedAt: serverTimestamp }
  const model = MODEL_BY_TABLE[tableName]
  if (!model) throw new AppError(ErrorCodes.NOT_FOUND, ErrorMessage[ErrorCodes.NOT_FOUND], { status: 404 })

  if (model === 'task') {
    await taskService.updateTask({ userId, id: recordId, data })
  } else if (model === 'expense') {
    await expenseService.updateExpense({ userId, id: recordId, data })
  } else {
    await assetService.updateAsset({ userId, id: recordId, data })
  }
  const record = await prisma[model].findUnique({ where: { id: recordId } })
  return serializeRecord(record)
}

function isUniqueViolation(error) {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === 'P2002'
  )
}

// Durable claim: sync_queue.idempotencyKey is UNIQUE, so exactly one request
// may apply an operation. On restart the stored result is replayed from the DB.
async function claimOperation(userId, op) {
  const key = `${userId}:${op.idempotencyKey}`
  const cached = getIdempotencyResult(key)
  if (cached) return { replay: cached }

  try {
    const row = await asUser(userId, () =>
      withRls((tx) =>
        tx.syncQueue.create({
          data: {
            id: uuidv7(),
            userId,
            idempotencyKey: key,
            operation: op.operation,
            tableName: op.tableName,
            recordId: op.recordId,
            payload: op.payload ?? {},
            clientVersion: op.clientVersion
          }
        })
      )
    )
    return { row }
  } catch (error) {
    if (!isUniqueViolation(error)) throw error
    const row = await asUser(userId, () =>
      withRls((tx) => tx.syncQueue.findUnique({ where: { idempotencyKey: key } }))
    )
    if (row?.result) return { replay: row.result }
    // A previous attempt died before storing its result: safely re-run it.
    return { row }
  }
}

async function persistResult(userId, row, result, errorMessage = null) {
  if (!row) return
  saveIdempotencyResult(`${userId}:${result.idempotencyKey}`, result)
  try {
    await asUser(userId, () =>
      withRls((tx) =>
        tx.syncQueue.update({
          where: { id: row.id },
          data: {
            result,
            synced: true,
            syncedAt: new Date(),
            lastError: errorMessage
          }
        })
      )
    )
  } catch (error) {
    // The operation itself succeeded - never fail the batch because the
    // durable result write failed; the next retry re-applies it idempotently.
    logger.error('[sync] failed to persist idempotency result', {
      userId,
      idempotencyKey: result.idempotencyKey,
      error: error.message
    })
  }
}

function operationError(op, error) {
  const appError = error instanceof AppError ? error : null
  const code = appError?.code ?? ErrorCodes.INTERNAL_ERROR
  return {
    idempotencyKey: op.idempotencyKey,
    status: getResponseStatus(error),
    code,
    error: appError?.message ?? ErrorMessage[ErrorCodes.INTERNAL_ERROR],
    serverRecord: appError?.data ?? null
  }
}

async function processOperation(userId, op, serverTimestamp) {
  const { row, replay } = await claimOperation(userId, op)
  if (replay) return replay

  try {
    const result = await runOperation(userId, op, serverTimestamp)
    await persistResult(userId, row, result)
    return result
  } catch (error) {
    const result = operationError(op, error)
    if (!(error instanceof AppError)) {
      logger.error('[sync] operation failed', {
        userId,
        idempotencyKey: op.idempotencyKey,
        error: error.message
      })
    }
    await persistResult(userId, row, result, error.message)
    return result
  }
}

export async function fetchTombstones({ userId, since, limit = 500 }) {
  const where = { userId }
  if (since) where.deletedAt = { gte: new Date(since) }
  const rows = await asUser(userId, () =>
    prisma.tombstone.findMany({
      where,
      orderBy: { deletedAt: 'asc' },
      take: limit
    })
  )
  return serializeRecord(
    rows.map((t) => ({ tableName: t.tableName, recordId: t.recordId, deletedAt: t.deletedAt }))
  )
}

export async function processSyncBatch({ userId, operations, lastSyncTimestamp }) {
  const serverTimestamp = new Date()
  const results = []

  // H5: one bad operation must not throw away the whole batch - every op gets
  // a result with its own status so the client can ack the successful ones.
  for (const op of operations) {
    try {
      results.push(await processOperation(userId, op, serverTimestamp))
    } catch (error) {
      logger.error('[sync] operation could not be claimed', {
        userId,
        idempotencyKey: op.idempotencyKey,
        error: error.message
      })
      results.push(operationError(op, error))
    }
  }

  const tombstones = await fetchTombstones({ userId, since: lastSyncTimestamp })

  return serializeRecord({
    results,
    tombstones,
    serverTimestamp
  })
}
