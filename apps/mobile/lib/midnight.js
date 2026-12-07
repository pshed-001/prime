// Report generation (design doc 6.1.1). Reports are generated locally with
// expo-print and written to the reports table; a notification without raw file
// paths is fired when ready.
//
// A report covers either a single day or a date range. The report row's `date`
// column stores the period key: "YYYY-MM-DD" for one day, or
// "YYYY-MM-DD_YYYY-MM-DD" for a range. This keeps the existing
// UNIQUE(user_id, date) idempotency rule without a schema change.
//
// Triggered three ways:
//   1. Background task (best effort, OS may delay).
//   2. On every app foreground (AppState 'active') - MOB-04.
//   3. Manual "Generate" button on the Reports screen.
import * as Print from 'expo-print'
import * as Notifications from 'expo-notifications'
import * as BackgroundFetch from 'expo-background-fetch'
import * as TaskManager from 'expo-task-manager'
import { Directory, File, Paths } from 'expo-file-system'
import { getDb } from './database.js'
import { getCurrentUserId } from './session.js'
import { uuidv7 } from '../utils/uuid.js'
import {
  previousDayInTimezone,
  dateInTimezone,
  todayInTimezone,
  isValidReportDate,
  parseTimestamp
} from '../utils/format.js'
import { renderReportHtml, timeInTimezone } from './report-html.js'
import { useSettingsStore } from '../store/settings.js'

const REPORT_TASK = 'prime-daily-report'
const MAX_RANGE_DAYS = 366

export function reportPeriodKey(startDate, endDate = startDate) {
  return startDate === endDate ? startDate : `${startDate}_${endDate}`
}

export function reportPeriodLabel(key) {
  const [start, end = start] = String(key ?? '').split('_')
  if (!start) return ''
  return start === end ? start : `${start} – ${end}`
}

function daysBetween(startDate, endDate) {
  const start = Date.parse(`${startDate}T00:00:00Z`)
  const end = Date.parse(`${endDate}T00:00:00Z`)
  if (Number.isNaN(start) || Number.isNaN(end)) return 0
  return Math.round((end - start) / 86_400_000)
}

// `date` is the calendar day the user filed the entry under; manual entries
// store it at local midnight. `created_at` is the instant the record was
// actually logged, which is what the statement's time column must show. Rows
// imported with a real time in `date` keep that more precise value.
function loggedInstant(row, timezone) {
  const dateTimestamp = parseTimestamp(row.date)
  if (dateTimestamp !== null) {
    const localTime = timeInTimezone(timezone, new Date(dateTimestamp))
    if (localTime !== '00:00:00') return dateTimestamp
  }
  return parseTimestamp(row.created_at) ?? dateTimestamp
}

async function openingBalance(db, startDate, timezone, userId) {
  const rows = await db.getAllAsync(
    `SELECT type, amount_base, date, created_at
     FROM expenses WHERE user_id = ? AND deleted_at IS NULL`,
    userId
  )
  let opening = 0
  for (const row of rows) {
    const timestamp = parseTimestamp(row.date ?? row.created_at)
    if (timestamp === null) continue
    if (dateInTimezone(timezone, new Date(timestamp)) >= startDate) continue
    const amount = Number(row.amount_base) || 0
    opening += row.type === 'INCOME' ? amount : -amount
  }
  return opening
}

async function periodRows(db, startDate, endDate, timezone, userId) {
  // Server expense dates may be UTC ("...Z") while local records carry an
  // offset. Convert every instant to the configured timezone and bucket by the
  // resulting calendar day instead of trusting substr(date, 1, 10).
  const rows = await db.getAllAsync(
    `SELECT id, type, amount, currency, amount_base, exchange_rate, rate_is_est,
            category, note, date, created_at, source
     FROM expenses
     WHERE user_id = ? AND deleted_at IS NULL
     ORDER BY date ASC, created_at ASC`,
    userId
  )
  const inPeriod = []
  for (const row of rows) {
    // The filed day comes from `date`; the time column comes from the instant
    // the record was logged (see loggedInstant).
    const dayTimestamp = parseTimestamp(row.date ?? row.created_at)
    if (dayTimestamp === null) continue
    const day = dateInTimezone(timezone, new Date(dayTimestamp))
    if (day < startDate || day > endDate) continue
    const timestamp = loggedInstant(row, timezone)
    inPeriod.push({ ...row, timestamp, day })
  }
  return inPeriod
}

function summarise(rows, opening) {
  let totalIncome = 0
  let totalExpense = 0
  let balance = opening
  const lines = rows.map((row, index) => {
    const amountBase = Number(row.amount_base) || 0
    if (row.type === 'INCOME') totalIncome += amountBase
    else totalExpense += amountBase
    balance += row.type === 'INCOME' ? amountBase : -amountBase
    return {
      ...row,
      index: index + 1,
      amountBase,
      runningBalance: balance
    }
  })
  return {
    lines,
    totalIncome,
    totalExpense,
    netBalance: totalIncome - totalExpense,
    opening,
    closing: balance
  }
}

async function fileExists(uri) {
  if (!uri) return false
  try {
    return new File(uri).exists
  } catch {
    return false
  }
}

// expo-print writes to a temporary cache file that the OS may evict. Copying
// into document storage keeps reports from older days exportable later. A
// unique destination also prevents two concurrent triggers from deleting each
// other's PDF when they race for the same (user, period).
async function persistPdf(uri, periodKey, userId, id) {
  try {
    const dir = new Directory(Paths.document, 'Reports')
    if (!dir.exists) dir.create({ intermediates: true, idempotent: true })
    const destination = new File(dir, `${userId}-${periodKey}-${id}.pdf`)
    await new File(uri).copy(destination, { overwrite: true })
    return destination.uri
  } catch {
    return uri // still shareable immediately if stable storage is unavailable
  }
}

export async function generateReportForPeriod({
  startDate,
  endDate = startDate,
  reportUserId = null,
  force = false
} = {}) {
  if (!isValidReportDate(startDate) || !isValidReportDate(endDate)) {
    throw new Error('Choose a valid report date in YYYY-MM-DD format.')
  }
  if (endDate < startDate) {
    throw new Error('The end date must be on or after the start date.')
  }
  if (daysBetween(startDate, endDate) > MAX_RANGE_DAYS) {
    throw new Error(`Choose a range of ${MAX_RANGE_DAYS} days or less.`)
  }

  const settings = useSettingsStore.getState()
  const today = todayInTimezone(settings.timezone)
  if (endDate > today) {
    throw new Error('Reports can only be generated for today or an earlier date.')
  }

  const userId = reportUserId ?? (await getCurrentUserId())
  const db = await getDb()
  const id = uuidv7()
  const periodKey = reportPeriodKey(startDate, endDate)
  const existing = await db.getFirstAsync(
    'SELECT id, pdf_path FROM reports WHERE user_id = ? AND date = ?',
    userId,
    periodKey
  )

  // Automatic triggers stay idempotent; a manual generate can refresh stale
  // numbers by passing force=true.
  if (!force && existing && (await fileExists(existing.pdf_path))) {
    return { id: existing.id, created: false }
  }

  const opening = await openingBalance(db, startDate, settings.timezone, userId)
  const rows = await periodRows(db, startDate, endDate, settings.timezone, userId)
  const summary = summarise(rows, opening)
  const periodLabel = reportPeriodLabel(periodKey)
  const generatedAt = `${today} ${timeInTimezone(settings.timezone, new Date())}`

  const html = renderReportHtml({
    ...summary,
    baseCurrency: settings.baseCurrency,
    periodLabel,
    timezone: settings.timezone,
    generatedAt
  })
  // Portrait A4 at 72 PPI (595 x 842) matches the @page rule in the HTML.
  const rendered = await Print.printToFileAsync({ html, width: 595, height: 842 })
  const pdfPath = await persistPdf(rendered.uri, periodKey, userId, id)

  if (existing) {
    await db.runAsync(
      `UPDATE reports
       SET pdf_path = ?, total_income = ?, total_expense = ?, net_balance = ?, base_currency = ?
       WHERE id = ?`,
      pdfPath,
      summary.totalIncome,
      summary.totalExpense,
      summary.netBalance,
      settings.baseCurrency,
      existing.id
    )
    if (existing.pdf_path && existing.pdf_path !== pdfPath) {
      try {
        const old = new File(existing.pdf_path)
        if (old.exists) await old.delete()
      } catch {
        // best effort
      }
    }
    return { id: existing.id, created: false, repaired: true }
  }

  // Atomic idempotency: two triggers (foreground + manual/background) cannot
  // both insert a report for the same (user, period).
  const result = await db.runAsync(
    `INSERT INTO reports
       (id, user_id, date, base_currency, total_income, total_expense, net_balance, pdf_path)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id, date) DO NOTHING`,
    id,
    userId,
    periodKey,
    settings.baseCurrency,
    summary.totalIncome,
    summary.totalExpense,
    summary.netBalance,
    pdfPath
  )
  if (result.changes === 0) {
    // Another trigger won: discard our rendered copy so no orphan PDF remains.
    try {
      const file = new File(pdfPath)
      if (file.exists) await file.delete()
    } catch {
      // best effort
    }
    const winner = await db.getFirstAsync(
      'SELECT id FROM reports WHERE user_id = ? AND date = ?',
      userId,
      periodKey
    )
    return { id: winner?.id ?? null, created: false }
  }

  await Notifications.scheduleNotificationAsync({
    content: {
      title: 'PRIME Report ready',
      body: `${periodLabel} report generated. Open Reports to view the PDF.`,
      // No raw file path is sent in notification payloads.
      data: { reportId: id, reportDate: startDate, reportEndDate: endDate }
    },
    trigger: null
  })
  return { id, created: true }
}

export async function generateReportForDate(reportDate, reportUserId = null, options = {}) {
  return generateReportForPeriod({
    startDate: reportDate,
    endDate: reportDate,
    reportUserId,
    ...options
  })
}

export async function generateReportForRange(startDate, endDate, reportUserId = null, options = {}) {
  return generateReportForPeriod({ startDate, endDate, reportUserId, ...options })
}

// Kept for the automatic triggers; they always target the previous local day.
export async function generatePreviousDayReport(checkDate = new Date(), reportUserId = null) {
  const settings = useSettingsStore.getState()
  const reportDate = previousDayInTimezone(settings.timezone, checkDate)
  const result = await generateReportForDate(reportDate, reportUserId)
  return result?.id ?? null
}

// Background fallback - the OS schedules this near-daily; foreground runs
// (below) are the reliable trigger.
TaskManager.defineTask(REPORT_TASK, async () => {
  try {
    await generatePreviousDayReport()
    return BackgroundFetch.BackgroundFetchResult.NewData
  } catch {
    return BackgroundFetch.BackgroundFetchResult.Failed
  }
})

let midnightRegistered = false

export async function registerMidnightTask() {
  if (midnightRegistered) return
  midnightRegistered = true
  try {
    const isRegistered = await TaskManager.isTaskRegisteredAsync(REPORT_TASK)
    if (!isRegistered) {
      await BackgroundFetch.registerTaskAsync(REPORT_TASK, { minimumInterval: 60 * 24 })
    }
  } catch {
    // Foreground trigger below still covers report generation.
  }
}
