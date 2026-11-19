// Generic offline repository helpers for tasks / expenses / assets. Every
// mutation writes to SQLite AND the sync queue atomically (FR-SYNC-01).
import { getDb } from './database.js'
import { enqueueOperation } from './queue.js'
import { getCurrentUserId } from './session.js'
import { useSyncStore } from '../store/sync.js'
import { uuidv7 } from '../utils/uuid.js'

const MAX_VERSION_RETRIES = 3

function now() {
  return new Date().toISOString()
}

function versionConflict(table, id) {
  const error = new Error(`Local ${table} record ${id} changed concurrently`)
  error.code = 'VERSION_CONFLICT'
  return error
}

function insertTombstone(db, { table, id, userId, deletedAt }) {
  return db.runAsync(
    `INSERT INTO tombstones (id, user_id, table_name, record_id, deleted_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(user_id, table_name, record_id) DO NOTHING`,
    uuidv7(),
    userId,
    table,
    id,
    deletedAt ?? now()
  )
}

export async function repoCreate({ table, columns, record, payload }) {
  const db = await getDb()
  const userId = record.user_id ?? (await getCurrentUserId())
  const keys = Object.keys(record)
  const cols = keys.map((k) => columns[k] ?? k)
  const placeholders = keys.map(() => '?').join(', ')
  const values = keys.map((k) => (record[k] == null ? null : record[k]))

  // FR-SYNC-01: table write + queue insert must be atomic - never a local
  // mutation without a matching sync_queue entry (and vice versa).
  await db.withTransactionAsync(async () => {
    await db.runAsync(
      `INSERT INTO ${table} (id, version, created_at, updated_at, ${cols.join(', ')})
       VALUES (?, 1, ?, ?, ${placeholders})`,
      record.id,
      now(),
      now(),
      ...values
    )

    await enqueueOperation({
      db,
      tableName: table,
      recordId: record.id,
      operation: 'CREATE',
      payload: payload ?? record,
      clientVersion: 1,
      userId
    })
  })
  // L2: refresh the queue badge only after the transaction has committed.
  await useSyncStore.getState().refreshCounts()
  return { ...record, version: 1 }
}

export async function repoUpdate({ table, id, changed, columns }) {
  const db = await getDb()
  // Never let callers overwrite bookkeeping columns via the generic update.
  const keys = Object.keys(changed).filter((k) => !['id', 'version', 'user_id'].includes(k))
  const sets = keys.map((k) => `${columns[k] ?? k} = ?`)
  sets.push(keys.length > 0 ? 'version = version + 1' : 'version = version')
  sets.push("updated_at = datetime('now')")
  const values = keys.map((k) => (changed[k] == null ? null : changed[k]))

  let clientVersion = 1
  await db.withTransactionAsync(async () => {
    let applied = false
    for (let attempt = 0; attempt < MAX_VERSION_RETRIES && !applied; attempt += 1) {
      // M5: read the version INSIDE the write transaction and guard the UPDATE.
      const versionRow = await db.getFirstAsync(
        `SELECT version FROM ${table} WHERE id = ? AND deleted_at IS NULL`,
        id
      )
      if (!versionRow) throw new Error(`Local ${table} record ${id} not found`)
      clientVersion = versionRow.version ?? 1
      const result = await db.runAsync(
        `UPDATE ${table} SET ${sets.join(', ')} WHERE id = ? AND version = ?`,
        ...values,
        id,
        clientVersion
      )
      if (result.changes > 0) applied = true
    }
    if (!applied) throw versionConflict(table, id)

    await enqueueOperation({
      db,
      tableName: table,
      recordId: id,
      operation: 'UPDATE',
      payload: changed,
      clientVersion
    })
  })
  await useSyncStore.getState().refreshCounts()
  return { id, ...changed, version: clientVersion + 1 }
}

export async function repoSoftDelete({ table, id }) {
  const db = await getDb()
  const userId = await getCurrentUserId()
  const deletedAt = now()

  let clientVersion = 1
  await db.withTransactionAsync(async () => {
    let applied = false
    for (let attempt = 0; attempt < MAX_VERSION_RETRIES && !applied; attempt += 1) {
      const versionRow = await db.getFirstAsync(
        `SELECT version FROM ${table} WHERE id = ? AND deleted_at IS NULL`,
        id
      )
      if (!versionRow) break
      clientVersion = versionRow.version ?? 1
      const result = await db.runAsync(
        `UPDATE ${table}
         SET deleted_at = ?, updated_at = datetime('now'), version = version + 1
         WHERE id = ? AND version = ? AND deleted_at IS NULL`,
        deletedAt,
        id,
        clientVersion
      )
      if (result.changes > 0) applied = true
    }
    if (!applied) return

    // C2: tombstone and the soft delete share one transaction, so a deleted
    // record can never be resurrected by a partial write.
    await insertTombstone(db, { table, id, userId, deletedAt })
    await enqueueOperation({
      db,
      tableName: table,
      recordId: id,
      operation: 'DELETE',
      payload: { deletedAt },
      clientVersion,
      userId
    })
  })
  await useSyncStore.getState().refreshCounts()
}

export async function repoApplyServerRecord({ table, columns, record }) {
  // Called on 200/201/409 - server wins, local record overwritten (8.2).
  const db = await getDb()
  const recordId = record.id
  if (!recordId) throw new Error('Server record is missing an id')
  const userId = record.userId ?? record.user_id ?? (await getCurrentUserId())
  const version = record.version ?? 1

  // Bookkeeping fields are written explicitly below; including `version` here
  // would produce a duplicate SET assignment (L10).
  const excluded = new Set([
    'id',
    'version',
    'userId',
    'user_id',
    'createdAt',
    'created_at',
    'updatedAt',
    'updated_at',
    'deletedAt',
    'deleted_at',
    'syncedAt',
    'synced_at'
  ])
  const keys = Object.keys(record).filter((k) => !excluded.has(k))
  const cols = keys.map((k) => columns[k] ?? k)
  const sets = cols.map((c) => `${c} = ?`)
  sets.push('version = ?', "updated_at = datetime('now')")
  const values = keys.map((k) => (record[k] == null ? null : record[k]))

  await db.withTransactionAsync(async () => {
    // L4: tombstone check and the write are in the SAME transaction; no gap
    // exists for a concurrent delete to slip between check and apply.
    const tombstone = await db.getFirstAsync(
      'SELECT id FROM tombstones WHERE table_name = ? AND record_id = ?',
      table,
      recordId
    )
    if (tombstone) return
    const local = await db.getFirstAsync(
      `SELECT id, deleted_at FROM ${table} WHERE id = ?`,
      recordId
    )
    if (local?.deleted_at) return

    if (local) {
      let applied = false
      for (let attempt = 0; attempt < MAX_VERSION_RETRIES && !applied; attempt += 1) {
        const versionRow = await db.getFirstAsync(
          `SELECT version FROM ${table} WHERE id = ?`,
          recordId
        )
        const currentVersion = versionRow?.version ?? 1
        const result = await db.runAsync(
          `UPDATE ${table} SET ${sets.join(', ')}
           WHERE id = ? AND version = ?`,
          ...values,
          version,
          recordId,
          currentVersion
        )
        if (result.changes > 0) applied = true
      }
      if (!applied) throw versionConflict(table, recordId)
    } else {
      await db.runAsync(
        `INSERT INTO ${table} (id, user_id, version, created_at, updated_at, ${cols.join(', ')})
         VALUES (?, ?, ?, ?, ?, ${cols.map(() => '?').join(', ')})`,
        recordId,
        userId,
        version,
        record.createdAt ?? record.created_at ?? now(),
        record.updatedAt ?? record.updated_at ?? now(),
        ...values
      )
    }
  })
}

export async function repoRemoveById({ table, id }) {
  const db = await getDb()
  const userId = await getCurrentUserId()
  const deletedAt = now()
  await db.withTransactionAsync(async () => {
    await db.runAsync(
      `UPDATE ${table}
       SET deleted_at = ?, updated_at = datetime('now'), version = version + 1
       WHERE id = ? AND deleted_at IS NULL`,
      deletedAt,
      id
    )
    await insertTombstone(db, { table, id, userId, deletedAt })
  })
}
