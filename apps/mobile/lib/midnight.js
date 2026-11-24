// Midnight daily report generation (design doc 6.1.1). Runs once per day for
// the previous calendar day. The report is generated locally with
// expo-print and written to the reports table; a notification without raw file
// paths is fired when ready. Generation is idempotent per (user, date).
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
  isValidReportDate
} from '../utils/format.js'
import { useSettingsStore } from '../store/settings.js'

const REPORT_TASK = 'prime-daily-report'

function escapeHtml(value) {
  return String(value ?? '').replace(
    /[&<>"']/g,
    (char) =>
      ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;'
      })[char]
  )
}

async function computeReport(db, reportDate, timezone, userId) {
  // Server expense dates may be UTC ("...Z") while local records carry an
  // offset. Convert every instant to the configured timezone and bucket by the
  // resulting calendar day instead of trusting substr(date, 1, 10).
  const rows = await db.getAllAsync(
    'SELECT type, amount_base, date FROM expenses WHERE user_id = ? AND deleted_at IS NULL',
    userId
  )
  let totalIncome = 0
  let totalExpense = 0
  for (const row of rows) {
    if (!row.date) continue
    const timestamp = new Date(row.date).getTime()
    if (Number.isNaN(timestamp)) continue
    const instant = new Date(timestamp)
    if (dateInTimezone(timezone, instant) !== reportDate) continue
    if (row.type === 'INCOME') totalIncome += row.amount_base
    else totalExpense += row.amount_base
  }
  return {
    totalIncome,
    totalExpense,
    netBalance: totalIncome - totalExpense
  }
}

async function renderPdf(report, date) {
  const html = `
    <html>
      <head><style>
        body { font-family: 'Segoe UI', Arial, sans-serif; padding: 24px; }
        h1 { font-size: 20px; color: #059669; }
        .row { display: flex; justify-content: space-between; margin: 6px 0; }
        .label { color: #6b7280; }
        .total { border-top: 1px solid #e2e8f0; margin-top: 8px; padding-top: 8px; font-weight: 700; }
      </style></head>
      <body>
        <h1>PRIME Daily Report - ${escapeHtml(date)}</h1>
        <div class="row"><span class="label">Income</span><span>${escapeHtml(report.totalIncome)}</span></div>
        <div class="row"><span class="label">Expense</span><span>${escapeHtml(report.totalExpense)}</span></div>
        <div class="row total"><span class="label">Net balance</span><span>${escapeHtml(report.netBalance)}</span></div>
        <p style="color:#6b7280;font-size:12px">All figures in ${escapeHtml(report.baseCurrency)}.</p>
      </body>
    </html>`
  const { uri } = await Print.printToFileAsync({ html })
  return uri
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
// other's PDF when they race for the same (user, date).
async function persistPdf(uri, reportDate, userId, id) {
  try {
    const dir = new Directory(Paths.document, 'Reports')
    if (!dir.exists) dir.create({ intermediates: true, idempotent: true })
    const destination = new File(dir, `${userId}-${reportDate}-${id}.pdf`)
    await new File(uri).copy(destination, { overwrite: true })
    return destination.uri
  } catch {
    return uri // still shareable immediately if stable storage is unavailable
  }
}

export async function generateReportForDate(reportDate, reportUserId = null) {
  if (!isValidReportDate(reportDate)) {
    throw new Error('Choose a valid report date in YYYY-MM-DD format.')
  }
  const settings = useSettingsStore.getState()
  if (reportDate > todayInTimezone(settings.timezone)) {
    throw new Error('Reports can only be generated for today or an earlier date.')
  }
  const userId = reportUserId ?? (await getCurrentUserId())

  const db = await getDb()
  const id = uuidv7()
  const existing = await db.getFirstAsync(
    'SELECT id, pdf_path FROM reports WHERE user_id = ? AND date = ?',
    userId,
    reportDate
  )

  // Older reports may point at an evicted cache file. Regenerate the PDF in
  // stable storage so previously generated days stay exportable.
  if (existing && (await fileExists(existing.pdf_path))) {
    return { id: existing.id, created: false }
  }

  const summary = await computeReport(db, reportDate, settings.timezone, userId)
  const rendered = await renderPdf({ ...summary, baseCurrency: settings.baseCurrency }, reportDate)
  const pdfPath = await persistPdf(rendered, reportDate, userId, id)

  if (existing) {
    await db.runAsync(
      `UPDATE reports
       SET pdf_path = ?, total_income = ?, total_expense = ?, net_balance = ?
       WHERE id = ?`,
      pdfPath,
      summary.totalIncome,
      summary.totalExpense,
      summary.netBalance,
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
  // both insert a report for the same (user, date).
  const result = await db.runAsync(
    `INSERT INTO reports
       (id, user_id, date, base_currency, total_income, total_expense, net_balance, pdf_path)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id, date) DO NOTHING`,
    id,
    userId,
    reportDate,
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
      reportDate
    )
    return { id: winner?.id ?? null, created: false }
  }

  await Notifications.scheduleNotificationAsync({
    content: {
      title: 'PRIME Report ready',
      body: `${reportDate} report generated. Open Reports to view the PDF.`,
      // No raw file path is sent in notification payloads.
      data: { reportId: id, reportDate }
    },
    trigger: null
  })
  return { id, created: true }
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
