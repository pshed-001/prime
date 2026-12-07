// Currency formatting. Rule MOB-08: currency code always shown beside the
// number. Bare numbers are never displayed.
export function formatMoney(amount, currency = 'NGN', { zeroAs = null } = {}) {
  const n = Number(amount)
  if (Number.isNaN(n)) return `${currency} 0.00`
  if (n === 0 && zeroAs != null) return zeroAs
  const formatted = n.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  })
  return `${currency} ${formatted}`
}

// SQLite's datetime('now') produces "YYYY-MM-DD HH:MM:SS" in UTC, but JS
// parses the space-separated form as device-local. Normalize to an explicit UTC
// instant before any timezone conversion.
export function parseTimestamp(raw) {
  if (raw == null) return null
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null
  let value = String(raw).trim()
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?$/.test(value)) {
    value = `${value.replace(' ', 'T')}Z`
  }
  const timestamp = new Date(value).getTime()
  return Number.isNaN(timestamp) ? null : timestamp
}

export function timeAgo(date) {
  const then = new Date(date).getTime()
  if (Number.isNaN(then)) return 'unknown'
  const seconds = Math.round((Date.now() - then) / 1000)
  if (seconds < 60) return `${seconds}s ago`
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes} min ago`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours}h ago`
  const days = Math.round(hours / 24)
  return `${days} days ago`
}

export function todayInTimezone(timezone = 'Africa/Lagos') {
  return dateInTimezone(timezone, new Date())
}

// Real calendar dates only - Date.UTC would silently normalise 2026-02-30.
export function isValidReportDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const [year, month, day] = value.split('-').map(Number)
  const parsed = new Date(Date.UTC(year, month - 1, day))
  return (
    parsed.getUTCFullYear() === year &&
    parsed.getUTCMonth() === month - 1 &&
    parsed.getUTCDate() === day
  )
}

// Local YYYY-MM-DD for an arbitrary instant in the given IANA timezone.
export function dateInTimezone(timezone, date) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(date)
  const values = Object.fromEntries(parts.map((p) => [p.type, p.value]))
  return `${values.year}-${values.month}-${values.day}`
}

// Local YYYY-MM-DD for the previous calendar day in the user's timezone.
// Computed from local noon to avoid DST boundary jump/duplicate days (6.1.1).
export function previousDayInTimezone(timezone = 'Africa/Lagos', now = new Date()) {
  const today = dateInTimezone(timezone, now)
  const noon = new Date(`${today}T12:00:00Z`)
  noon.setUTCDate(noon.getUTCDate() - 1)
  return dateInTimezone(timezone, noon)
}

export function timeOfDay(datetime) {
  const d = new Date(datetime)
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
}

// Shared Zod schemas use z.string().datetime(), which requires a UTC "Z"
// suffix. Build the instant from the device's local wall-clock and serialize
// it as UTC so the calendar day is preserved without an invalid offset.
export function toLocalDateTime(dateOnly, time = '00:00:00') {
  if (!dateOnly) return null
  const [year, month, day] = String(dateOnly).split('-').map(Number)
  const [hour, minute, second] = String(time).split(':').map(Number)
  const local = new Date(year, month - 1, day, hour, minute, second)
  return Number.isNaN(local.getTime()) ? null : local.toISOString()
}

// Older queued operations may contain offset datetimes from the previous
// helper. Normalize them at send time so existing offline changes still sync.
const SYNC_DATETIME_FIELDS = new Set([
  'date',
  'dueDate',
  'acquiredAt',
  'deletedAt',
  'createdAt',
  'updatedAt'
])

export function toUtcDateTime(value) {
  if (typeof value !== 'string') return value
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(value)) {
    return value
  }
  const timestamp = new Date(value).getTime()
  return Number.isNaN(timestamp) ? value : new Date(timestamp).toISOString()
}

export function normalizeSyncDatetimes(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return payload
  const result = {}
  for (const [key, value] of Object.entries(payload)) {
    result[key] = SYNC_DATETIME_FIELDS.has(key) ? toUtcDateTime(value) : value
  }
  return result
}

// Older builds offered an asset taxonomy the API never accepted (CASH,
// CRYPTO, REAL_ESTATE, RECEIVABLE). Repair those queued payloads at send time
// so existing offline changes are not stuck dead-lettering with a 422.
const LEGACY_ASSET_CATEGORIES = Object.freeze({
  CASH: 'BANK_ACCOUNT',
  CRYPTO: 'INVESTMENT',
  REAL_ESTATE: 'PROPERTY',
  RECEIVABLE: 'OTHER'
})

export function normalizeSyncPayload(payload, tableName) {
  const normalized = normalizeSyncDatetimes(payload)
  if (tableName !== 'assets' || !normalized || typeof normalized.category !== 'string') {
    return normalized
  }
  const category = LEGACY_ASSET_CATEGORIES[normalized.category]
  return category ? { ...normalized, category } : normalized
}
