import test from 'node:test'
import assert from 'node:assert/strict'
import {
  reportMonthKey,
  reportMonthLabel,
  groupReportsByMonth
} from '../apps/mobile/lib/report-groups.js'

test('month key comes from the start of a single day or range period', () => {
  assert.equal(reportMonthKey('2026-12-02'), '2026-12')
  assert.equal(reportMonthKey('2026-12-01_2026-12-06'), '2026-12')
  assert.equal(reportMonthKey('2026-11-28_2026-12-03'), '2026-11')
  assert.equal(reportMonthKey(null), 'unknown')
  assert.equal(reportMonthKey('bad-key'), 'unknown')
})

test('month labels are human readable and stable', () => {
  assert.equal(reportMonthLabel('2026-12'), 'December 2026')
  assert.equal(reportMonthLabel('2026-01'), 'January 2026')
  assert.equal(reportMonthLabel('unknown'), 'Undated')
})

test('reports group by month without disturbing the newest-first order', () => {
  const rows = [
    { id: 'a', date: '2026-12-06' },
    { id: 'b', date: '2026-12-01_2026-12-06' },
    { id: 'c', date: '2026-11-30' },
    { id: 'd', date: '2026-11-28_2026-12-03' }
  ]
  const groups = groupReportsByMonth(rows)
  assert.deepEqual(
    groups.map((group) => group.key),
    ['2026-12', '2026-11']
  )
  assert.deepEqual(
    groups[0].data.map((row) => row.id),
    ['a', 'b']
  )
  assert.deepEqual(
    groups[1].data.map((row) => row.id),
    ['c', 'd']
  )
  assert.equal(groups[0].title, 'December 2026')
})

test('empty report lists produce no groups', () => {
  assert.deepEqual(groupReportsByMonth([]), [])
  assert.deepEqual(groupReportsByMonth(null), [])
})
