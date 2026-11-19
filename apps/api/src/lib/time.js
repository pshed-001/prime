// Timezone helpers: compute the real UTC instant of a *local* midnight using
// the IANA timezone database, instead of pretending local midnight is 00:00Z
// (M9).

const formatterCache = new Map()

function formatterFor(timeZone) {
  let formatter = formatterCache.get(timeZone)
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23'
    })
    formatterCache.set(timeZone, formatter)
  }
  return formatter
}

export function getZonedParts(date, timeZone = 'UTC') {
  const parts = formatterFor(timeZone).formatToParts(date)
  const out = {}
  for (const part of parts) {
    if (part.type !== 'literal') out[part.type] = Number(part.value)
  }
  out.hour %= 24
  return out
}

function offsetMsAt(date, timeZone) {
  const parts = getZonedParts(date, timeZone)
  const asUtc = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second
  )
  return asUtc - Math.floor(date.getTime() / 1000) * 1000
}

// Midnight of the given calendar date in `timeZone`, expressed as a UTC Date.
export function localMidnightUtc({ year, month, day }, timeZone = 'UTC') {
  const target = Date.UTC(year, month - 1, day, 0, 0, 0, 0)
  let instant = target
  // Resolve the local->UTC offset iteratively: the offset at the candidate
  // instant is the one that actually applies on that date (including DST).
  for (let i = 0; i < 3; i += 1) {
    const next = target - offsetMsAt(new Date(instant), timeZone)
    if (next === instant) break
    instant = next
  }
  return new Date(instant)
}

// [start, end) of the calendar date containing `date` in `timeZone`.
export function dayRangeInTimezone(date, timeZone = 'UTC') {
  const parts = getZonedParts(date, timeZone)
  const start = localMidnightUtc(parts, timeZone)
  const noonNextDay = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + 1, 12))
  const nextParts = getZonedParts(noonNextDay, timeZone)
  const end = localMidnightUtc(nextParts, timeZone)
  return { start, end }
}
