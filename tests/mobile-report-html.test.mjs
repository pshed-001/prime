import test from 'node:test'
import assert from 'node:assert/strict'
import { renderReportHtml, escapeHtml, timeInTimezone } from '../apps/mobile/lib/report-html.js'
import { REPORT_LOGO_DATA_URI } from '../apps/mobile/lib/report-logo.js'
import { parseTimestamp } from '../apps/mobile/utils/format.js'

const baseReport = {
  baseCurrency: 'USD',
  periodLabel: '2026-12-01 – 2026-12-06',
  timezone: 'Africa/Lagos',
  opening: 100,
  closing: 168.25,
  totalIncome: 250,
  totalExpense: 181.75,
  netBalance: 68.25,
  generatedAt: '2026-12-07 09:30:00',
  lines: [
    {
      index: 1,
      day: '2026-12-02',
      timestamp: Date.parse('2026-12-02T14:05:09.000Z'),
      amount: 250,
      currency: 'USD',
      exchange_rate: 1,
      rate_is_est: 0,
      category: 'INCOME',
      note: 'Freelance invoice',
      amountBase: 250,
      runningBalance: 350
    },
    {
      index: 2,
      day: '2026-12-03',
      timestamp: Date.parse('2026-12-03T08:15:00.000Z'),
      amount: 181.75,
      currency: 'USD',
      exchange_rate: 1,
      rate_is_est: 0,
      category: 'FOOD_AND_DRINKS',
      note: 'Weekly groceries',
      amountBase: 181.75,
      runningBalance: 168.25
    }
  ]
}

test('report HTML embeds the app logo and period metadata', () => {
  const html = renderReportHtml(baseReport)
  assert.ok(html.includes(REPORT_LOGO_DATA_URI), 'logo data URI is embedded')
  assert.ok(html.includes('data:image/png;base64,'))
  assert.ok(html.includes('2026-12-01 – 2026-12-06'))
  assert.ok(html.includes('USD'))
  assert.ok(html.includes('Africa/Lagos'))
  assert.ok(html.includes('size: A4 portrait'), 'portrait A4, not landscape')
  assert.ok(!html.includes('landscape'))
  assert.ok(html.includes('<colgroup>'))
})

test('report HTML renders a detailed table with logged time and running balance', () => {
  const html = renderReportHtml(baseReport)
  // 14:05:09Z is 15:05:09 in Africa/Lagos (UTC+1).
  assert.ok(html.includes('15:05:09'), 'shows the exact logged time')
  assert.ok(!html.includes('08:15:00'), 'converted, not raw UTC')
  assert.ok(html.includes('09:15:00'), 'second row converted to local time')
  assert.ok(html.includes('Freelance invoice'))
  assert.ok(html.includes('Weekly groceries'))
  assert.ok(html.includes('Food &amp; Drinks'), 'category is HTML-escaped')
  assert.ok(html.includes('USD 350.00'), 'running balance column')
  assert.ok(html.includes('USD 168.25'), 'closing running balance')
})

test('report HTML shows opening/income/expense/closing totals', () => {
  const html = renderReportHtml(baseReport)
  assert.ok(html.includes('Opening balance'))
  assert.ok(html.includes('USD 100.00'))
  assert.ok(html.includes('USD 250.00'))
  assert.ok(html.includes('USD 181.75'))
  assert.ok(html.includes('Net change'))
})

test('large exchange rates stay compact enough for portrait A4', () => {
  const html = renderReportHtml({
    ...baseReport,
    baseCurrency: 'NGN',
    lines: [
      {
        ...baseReport.lines[1],
        currency: 'USD',
        exchange_rate: 1500,
        rate_is_est: false,
        amountBase: 272625
      }
    ]
  })
  assert.ok(html.includes('1500.00'))
  assert.ok(!html.includes('1500.000000'))
})

test('empty period renders a friendly empty state instead of a broken table', () => {  const html = renderReportHtml({
    ...baseReport,
    lines: [],
    opening: 0,
    closing: 0,
    totalIncome: 0,
    totalExpense: 0,
    netBalance: 0
  })
  assert.ok(html.includes('No income or expenses were recorded in this period.'))
  assert.ok(html.includes('0 entries'))
  assert.ok(html.includes('colspan="10"'))
})

test('user-supplied text is escaped so a note cannot inject markup', () => {
  assert.equal(escapeHtml('<b>"x" & y</b>'), '&lt;b&gt;&quot;x&quot; &amp; y&lt;/b&gt;')
  const html = renderReportHtml({
    ...baseReport,
    lines: [{ ...baseReport.lines[0], note: '<img src=x onerror=alert(1)>' }]
  })
  assert.ok(!html.includes('<img src=x'))
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'))
})

test('time helper is stable for a fixed instant in a fixed zone', () => {
  assert.equal(timeInTimezone('UTC', new Date('2026-12-02T14:05:09.000Z')), '14:05:09')
  assert.equal(timeInTimezone('Africa/Lagos', new Date('2026-12-02T23:30:00.000Z')), '00:30:00')
})

test('SQLite UTC datetimes parse without a device-timezone shift', () => {
  // sqlite datetime('now') -> "YYYY-MM-DD HH:MM:SS" in UTC.
  assert.equal(parseTimestamp('2026-12-02 14:05:09'), Date.parse('2026-12-02T14:05:09Z'))
  assert.equal(parseTimestamp('2026-12-02T14:05:09.000Z'), Date.parse('2026-12-02T14:05:09Z'))
  assert.equal(parseTimestamp(null), null)
  assert.equal(parseTimestamp('not-a-date'), null)
})
