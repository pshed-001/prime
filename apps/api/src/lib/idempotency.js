// Short-lived in-memory FAST PATH only. The durable source of truth is
// sync_queue.result (unique idempotencyKey); a process restart therefore never
// loses a result and concurrent requests cannot both apply an operation (M2).

export const IDEMPOTENCY_TTL_MS = 15 * 60 * 1000
const store = new Map()

export function saveIdempotencyResult(key, result) {
  store.set(key, { result, expiresAt: Date.now() + IDEMPOTENCY_TTL_MS })
}

export function getIdempotencyResult(key) {
  const entry = store.get(key)
  if (!entry) return null
  if (entry.expiresAt < Date.now()) {
    store.delete(key)
    return null
  }
  return entry.result
}

export function clearIdempotencyResult(key) {
  store.delete(key)
}
