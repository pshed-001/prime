import test from 'node:test'
import assert from 'node:assert/strict'
import { isValidReportDate, previousDayInTimezone } from '../apps/mobile/utils/format.js'

test('report dates accept real past calendar days', () => {
  assert.equal(isValidReportDate('2026-11-23'), true)
  assert.equal(isValidReportDate('2024-02-29'), true)
})

test('report dates reject malformed and impossible days', () => {
  assert.equal(isValidReportDate('2026-02-30'), false)
  assert.equal(isValidReportDate('2026-13-01'), false)
  assert.equal(isValidReportDate('2026-1-01'), false)
  assert.equal(isValidReportDate(null), false)
  assert.equal(isValidReportDate('2026-11-23T00:00:00Z'), false)
})

test('previous-day helper stays on a calendar-day boundary', () => {
  const noonUtc = new Date('2026-01-01T12:00:00.000Z')
  assert.equal(previousDayInTimezone('UTC', noonUtc), '2025-12-31')
})
