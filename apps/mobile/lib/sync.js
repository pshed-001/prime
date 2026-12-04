// SyncEngine - offline-first sync against the PRIME API (blueprint section 8).
//
// Contract (POST /api/sync):
//   request : { operations, lastSyncTimestamp }
//     operations: [{ idempotencyKey, operation, tableName, recordId, payload, clientVersion }]
//   response: { results, tombstones, serverTimestamp }
//     results[i]: { idempotencyKey, status, serverRecord }
//       status 200/201 -> applied; 409 (CONFLICT) -> server wins; 410 (GONE) -> deleted server-side
//     tombstones: [{ tableName, recordId, deletedAt }] - deletions since lastSyncTimestamp
//
// Rules applied here:
//   - Conflicts: server record overwrites the local row, queued op is dropped (8.2).
//   - Tombstones win, except for records created in the current batch (10.0).
//   - Every op that gets a result is acked exactly once - never re-applied.
//   - The watermark only advances after the over-read succeeds, and uses the
//     server's timestamp whenever the server replied.
// Triggered by connectivity restore (NetInfo), manual refresh, foreground.
import NetInfo from '@react-native-community/netinfo'
import { AppState } from 'react-native'
import * as BackgroundFetch from 'expo-background-fetch'
import * as TaskManager from 'expo-task-manager'
import { getDb, getLastSyncTimestamp, setLastSyncTimestamp } from './database.js'
import { getCurrentUserId } from './session.js'
import { apiClient } from './api.js'
import { useSyncStore } from '../store/sync.js'
import { useTasksStore } from '../store/tasks.js'
import { useExpensesStore } from '../store/expenses.js'
import { useAssetsStore } from '../store/assets.js'
import { normalizeSyncPayload } from '../utils/format.js'
import { describeApiError } from '../utils/errors.js'

const BACKGROUND_TASK = 'prime-background-sync'
const BATCH_SIZE = 50
const OVERREAD_LIMIT = 100
const MAX_RETRIES = 5
const UNKNOWN_STATUS_ATTEMPTS = 3
// A queued change is retried at least this often while the app is active, so
// a missed connectivity/foreground event cannot leave the queue stuck.
const RETRY_INTERVAL_MS = 15_000
// Transient server responses get the same delay/backoff as transport failures;
// deterministic errors still dead-letter quickly.
const RETRYABLE_STATUSES = new Set([408, 429, 500, 502, 503, 504])

const APPLIERS = {
  tasks: (r) => useTasksStore.getState().applyServerRecord(r),
  expenses: (r) => useExpensesStore.getState().applyServerRecord(r),
  assets: (r) => useAssetsStore.getState().applyServerRecord(r)
}

const INDEX_ENDPOINTS = { tasks: '/tasks', expenses: '/expenses', assets: '/assets' }

let running = false
let cancelled = false
// Keep retries quick: an offline queue should drain within seconds of the
// network returning, not minutes. Jitter prevents devices from locking step.
let backoffMs = 500
const MAX_BACKOFF_MS = 8000

class CancelledError extends Error {
  constructor() {
    super('sync cancelled')
    this.name = 'CancelledError'
  }
}

function assertNotCancelled() {
  if (cancelled) throw new CancelledError()
}

// L5: add jitter so parallel devices do not retry in lockstep, and re-check
// cancellation between slices of the delay.
async function sleep(ms) {
  const slice = 250
  let remaining = ms
  while (remaining > 0) {
    assertNotCancelled()
    const wait = Math.min(slice, remaining)
    await new Promise((resolve) => setTimeout(resolve, wait))
    remaining -= wait
  }
  assertNotCancelled()
}

function jitteredBackoff() {
  const ms = Math.round(backoffMs * (0.75 + Math.random() * 0.5))
  backoffMs = Math.min(backoffMs * 2, MAX_BACKOFF_MS)
  return ms
}

async function collectQueue(db, userId, limit = BATCH_SIZE) {
  assertNotCancelled()
  return db.getAllAsync(
    `SELECT id, idempotency_key AS idempotencyKey, operation, table_name AS tableName,
            record_id AS recordId, client_version AS clientVersion, retries, payload
     FROM sync_queue
     WHERE user_id = ? AND synced = 0 AND dead_lettered = 0
     ORDER BY idempotency_key ASC
     LIMIT ${limit}`,
    userId
  )
}

async function pendingCount(userId = null) {
  const db = await getDb()
  const id = userId ?? (await getCurrentUserId())
  const row = await db.getFirstAsync(
    `SELECT COUNT(*) AS count FROM sync_queue
     WHERE user_id = ? AND synced = 0 AND dead_lettered = 0`,
    id
  )
  return row?.count ?? 0
}

// Only an explicit user retry resurrects dead-lettered operations. They stay
// excluded from automatic flushes so a deterministic error cannot loop forever.
async function retryDeadLettered(db, userId) {
  await db.runAsync(
    `UPDATE sync_queue SET dead_lettered = 0, retries = 0, last_error = NULL
     WHERE user_id = ? AND dead_lettered = 1`,
    userId
  )
}

async function isTombstoned(tableName, recordId) {
  const db = await getDb()
  const userId = await getCurrentUserId()
  const row = await db.getFirstAsync(
    'SELECT id FROM tombstones WHERE user_id = ? AND table_name = ? AND record_id = ?',
    userId,
    tableName,
    recordId
  )
  return !!row
}

// Skip applying a server record while a newer local edit is still queued.
async function hasPendingEdit(tableName, recordId) {
  const db = await getDb()
  const userId = await getCurrentUserId()
  const row = await db.getFirstAsync(
    `SELECT id FROM sync_queue
     WHERE user_id = ? AND table_name = ? AND record_id = ? AND synced = 0 AND dead_lettered = 0`,
    userId,
    tableName,
    recordId
  )
  return !!row
}

async function markLocalDeleted(tableName, recordId, deletedAt) {
  assertNotCancelled()
  const db = await getDb()
  const userId = await getCurrentUserId()
  const when = deletedAt ?? new Date().toISOString()
  await db.withTransactionAsync(async () => {
    await db.runAsync(
      `UPDATE ${tableName}
       SET deleted_at = ?, synced_at = datetime('now'), updated_at = datetime('now'), version = version + 1
       WHERE id = ? AND user_id = ? AND deleted_at IS NULL`,
      when,
      recordId,
      userId
    )
    await db.runAsync(
      `INSERT INTO tombstones (id, user_id, table_name, record_id, deleted_at)
       VALUES (lower(hex(randomblob(16))), ?, ?, ?, ?)
       ON CONFLICT(user_id, table_name, record_id) DO NOTHING`,
      userId,
      tableName,
      recordId,
      when
    )
  })
}

async function applyServerRecord(tableName, record) {
  assertNotCancelled()
  if (record.deletedAt) {
    // L3: a server record may arrive already deleted (200/409); honour it.
    await markLocalDeleted(tableName, record.id, record.deletedAt)
    return
  }
  if (!APPLIERS[tableName]) return
  // Tombstone check + write are atomic inside repoApplyServerRecord (L4).
  await APPLIERS[tableName](record)
}

async function recordFailure(db, opRow, message, maxAttempts = MAX_RETRIES) {
  const retries = (opRow.retries ?? 0) + 1
  const dead = retries >= maxAttempts ? 1 : 0
  await db.runAsync(
    `UPDATE sync_queue SET retries = ?, dead_lettered = ?, last_error = ? WHERE id = ?`,
    retries,
    dead,
    String(message),
    opRow.id
  )
}

// Returns true when the op was successfully acknowledged/applied.
async function reconcileResult(db, opRow, result) {
  assertNotCancelled()
  const status = Number(result.status)
  const tableName = opRow.tableName
  const serverRecord = result.serverRecord

  if (status === 200 || status === 201 || status === 409) {
    try {
      if (serverRecord) await applyServerRecord(tableName, serverRecord)
    } finally {
      // H5: the server has processed this op. Even if merging its record fails,
      // delete the queue row so it can never be re-applied on the next run.
      await db.runAsync('DELETE FROM sync_queue WHERE id = ?', opRow.id)
    }
    return true
  }

  if (status === 410) {
    // GONE - record deleted server-side (or never existed). Local delete.
    await markLocalDeleted(tableName, opRow.recordId, serverRecord?.deletedAt)
    await db.runAsync('DELETE FROM sync_queue WHERE id = ?', opRow.id)
    return true
  }

  // H7: deterministic errors dead-letter after N attempts; transient ones use
  // the full retry budget and are backed off by the caller.
  const retryable = RETRYABLE_STATUSES.has(status)
  const detail = describeApiError(result, 'no detail')
  await recordFailure(
    db,
    opRow,
    `${retryable ? 'Retryable' : 'Rejected'} sync status ${detail}`,
    retryable ? MAX_RETRIES : UNKNOWN_STATUS_ATTEMPTS
  )
  return false
}

async function applyServerTombstones(tombstones, createdIds, userId) {
  const db = await getDb()
  for (const t of tombstones ?? []) {
    assertNotCancelled()
    if (!APPLIERS[t.tableName]) continue
    // M8: do not erase a record that was just created in this same batch.
    if (createdIds.has(t.recordId)) continue
    const local = await db.getFirstAsync(
      `SELECT id FROM ${t.tableName}
       WHERE id = ? AND user_id = ? AND deleted_at IS NULL`,
      t.recordId,
      userId
    )
    if (local) await markLocalDeleted(t.tableName, t.recordId, t.deletedAt)
    // Record already missing locally - still keep the tombstone guard.
    await db.runAsync(
      `INSERT INTO tombstones (id, user_id, table_name, record_id, deleted_at)
       VALUES (lower(hex(randomblob(16))), ?, ?, ?, ?)
       ON CONFLICT(user_id, table_name, record_id) DO NOTHING`,
      userId,
      t.tableName,
      t.recordId,
      t.deletedAt ?? new Date().toISOString()
    )
  }
}

// Over-reading recent rows (FR-SYNC-02): pull a window of index data and
// merge it in, skipping rows with pending local edits or tombstones.
// Returns false if any index pull failed so the watermark is not advanced.
async function overRead() {
  const db = await getDb()
  let ok = true
  for (const [tableName, path] of Object.entries(INDEX_ENDPOINTS)) {
    assertNotCancelled()
    try {
      const res = await apiClient.get(path, {
        params: { limit: OVERREAD_LIMIT, page: 1 }
      })
      // Tasks/expenses return { data: rows }; assets return a bare array.
      const rows = res.data.data?.data ?? res.data.data ?? []
      for (const row of rows) {
        assertNotCancelled()
        if (!row.id) continue
        if (await isTombstoned(tableName, row.id)) continue
        if (await hasPendingEdit(tableName, row.id)) continue
        await applyServerRecord(tableName, row)
      }
    } catch (err) {
      // Index pull is best-effort for data, but a failed over-read must block
      // watermark advancement (H4).
      ok = false
      if (err instanceof CancelledError) throw err
    }
  }
  return ok
}

async function flushQueue(db, lastSyncedAt, userId) {
  let queue = await collectQueue(db, userId)
  let serverTimestamp = null
  let success = true
  let needsBackoff = false
  const createdIds = new Set()

  while (queue.length > 0) {
    assertNotCancelled()
    const dataOps = queue.filter((q) => q.operation !== 'SETTINGS_PATCH')
    const settingsOps = queue.filter((q) => q.operation === 'SETTINGS_PATCH')

    if (dataOps.length > 0) {
      const operations = dataOps.map((q) => ({
        idempotencyKey: q.idempotencyKey,
        operation: q.operation,
        tableName: q.tableName,
        recordId: q.recordId,
        clientVersion: q.clientVersion,
        // Repair payloads written by older builds before POSTing them.
        payload: normalizeSyncPayload(JSON.parse(q.payload), q.tableName)
      }))
      let res
      try {
        res = await apiClient.post('/sync', {
          operations,
          lastSyncTimestamp: lastSyncedAt
        })
      } catch (err) {
        // Network/server failure: retry with jittered backoff, dead-lettering
        // ops once MAX_RETRIES is exceeded (FR-SYNC-01). Keep the API's real
        // validation message so Sync Status can explain the failure.
        const detail = describeApiError(err, 'network error')
        for (const op of dataOps) await recordFailure(db, op, `POST /sync ${detail}`)
        success = false
        needsBackoff = true
        const remaining = await collectQueue(db, userId)
        if (remaining.some((op) => op.operation !== 'SETTINGS_PATCH')) {
          await sleep(jitteredBackoff())
          needsBackoff = false
        }
        queue = remaining
        continue
      }

      const data = res.data.data ?? {}
      // H2: the server timestamp is the authoritative sync watermark.
      serverTimestamp = data.serverTimestamp ?? serverTimestamp
      const byKey = new Map(dataOps.map((q) => [q.idempotencyKey, q]))
      const received = new Set()
      for (const result of data.results ?? []) {
        assertNotCancelled()
        const opRow = byKey.get(result.idempotencyKey)
        if (!opRow) continue
        received.add(result.idempotencyKey)
        const reconciled = await reconcileResult(db, opRow, result)
        if (!reconciled) {
          // Keep the watermark behind failed ops so a later run re-reads them.
          success = false
          if (RETRYABLE_STATUSES.has(Number(result.status))) needsBackoff = true
        }
        const status = Number(result.status)
        if (opRow.operation === 'CREATE' && (status === 200 || status === 201)) {
          createdIds.add(opRow.recordId)
        }
      }
      // Sent but not acknowledged: keep these in the queue with a retry and do
      // not advance the watermark past an op we cannot account for.
      for (const op of dataOps) {
        if (!received.has(op.idempotencyKey)) {
          await recordFailure(db, op, 'Missing result from sync server')
          success = false
          needsBackoff = true
        }
      }
      await applyServerTombstones(data.tombstones, createdIds, userId)
      // A successful POST is a clean run; failures above re-arm the backoff.
      if (success) backoffMs = 500
      if (needsBackoff && (await pendingCount(userId)) > 0) {
        await sleep(jitteredBackoff())
        needsBackoff = false
      }
    }

    // Settings preferences have their own endpoint; queue them offline (L7).
    for (const op of settingsOps) {
      assertNotCancelled()
      try {
        await apiClient.patch('/auth/settings', JSON.parse(op.payload))
        await db.runAsync('DELETE FROM sync_queue WHERE id = ?', op.id)
      } catch (err) {
        await recordFailure(db, op, `PATCH /auth/settings ${describeApiError(err, 'network error')}`)
        success = false
        needsBackoff = true
      }
    }

    if (needsBackoff && (await pendingCount(userId)) > 0) {
      await sleep(jitteredBackoff())
      needsBackoff = false
    }
    queue = await collectQueue(db, userId)
  }

  return { serverTimestamp, success, createdIds }
}

export async function runOnce({ manual = false } = {}) {
  if (running) return BackgroundFetch.BackgroundFetchResult.Success
  running = true
  const store = useSyncStore.getState()
  store.setSyncing(true)
  let failed = false
  try {
    assertNotCancelled()
    const db = await getDb()
    const lastSyncedAt = await getLastSyncTimestamp()
    const userId = await getCurrentUserId()
    // A manual retry (Sync Status / Settings) deliberately gives failed ops
    // another chance; automatic flushes keep them quarantined.
    if (manual) await retryDeadLettered(db, userId)
    const { serverTimestamp, success } = await flushQueue(db, lastSyncedAt, userId)
    const overReadOk = await overRead()
    if (!success || !overReadOk) failed = true

    if (!failed && !cancelled) {
      // H2/H4: server timestamp wins; device time is only the offline fallback
      // and is committed only after a successful over-read.
      const watermark = serverTimestamp ?? new Date().toISOString()
      await setLastSyncTimestamp(watermark)
      store.setLastSyncTimestamp(new Date(watermark).getTime())
    }

    if (!cancelled) {
      await Promise.all([
        useTasksStore.getState().load(),
        useExpensesStore.getState().load(),
        useAssetsStore.getState().load()
      ])
    }
  } catch (err) {
    if (!(err instanceof CancelledError)) {
      failed = true
      backoffMs = Math.min(backoffMs * 2, MAX_BACKOFF_MS)
    }
    // 401 is handled by the API interceptor (sessionExpired).
  } finally {
    store.setSyncing(false)
    await store.refreshCounts()
    running = false
  }
  return failed
    ? BackgroundFetch.BackgroundFetchResult.Failed
    : BackgroundFetch.BackgroundFetchResult.Success
}

TaskManager.defineTask(BACKGROUND_TASK, async () => {
  try {
    // M6: propagate Failed when a sync attempt fails.
    return await runOnce()
  } catch {
    return BackgroundFetch.BackgroundFetchResult.Failed
  }
})

let registered = false

export async function registerBackgroundTask() {
  if (registered) return
  registered = true
  try {
    const isRegistered = await TaskManager.isTaskRegisteredAsync(BACKGROUND_TASK)
    if (!isRegistered) {
      await BackgroundFetch.registerTaskAsync(BACKGROUND_TASK, { minimumInterval: 30 })
    }
  } catch {
    // Background fetch unsupported - foreground sync only.
  }
}

let unsubscribeNetInfo = null
let unsubscribeAppState = null
let retryTimer = null

export function startAutoSync() {
  // H6: idempotent - drop any previous listeners and clear stale cancellation.
  stopAutoSync()
  cancelled = false
  unsubscribeNetInfo = NetInfo.addEventListener((state) => {
    if (state.isConnected && !cancelled) {
      runOnce()
    }
  })
  // MOB-04: sync immediately when the app returns to the foreground.
  unsubscribeAppState = AppState.addEventListener('change', (state) => {
    if (state === 'active' && !cancelled) {
      runOnce()
    }
  })
  // Event triggers can be missed or arrive during an active run. Poll only
  // while something is actually queued, so an idle app does not burn requests.
  retryTimer = setInterval(async () => {
    if (cancelled || running) return
    try {
      if ((await pendingCount()) > 0) await runOnce()
    } catch {
      // Next interval retries; never let a count failure break auto-sync.
    }
  }, RETRY_INTERVAL_MS)
  registerBackgroundTask()
  runOnce()
}

export function stopAutoSync() {
  cancelled = true
  if (unsubscribeNetInfo) unsubscribeNetInfo()
  if (unsubscribeAppState) unsubscribeAppState.remove()
  if (retryTimer) clearInterval(retryTimer)
  unsubscribeNetInfo = null
  unsubscribeAppState = null
  retryTimer = null
}

export function setCancelled(value) {
  cancelled = value
}
