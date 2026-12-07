// Pure HTML builder for the PRIME statement PDF. Kept free of native imports so
// it can be unit-tested outside the app runtime.
import { formatMoney } from '../utils/format.js'
import { CATEGORY_DICT } from '../constants/categories.js'
import { REPORT_LOGO_DATA_URI } from './report-logo.js'

export function escapeHtml(value) {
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

export function timeInTimezone(timezone, value) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  }).formatToParts(value)
  const values = Object.fromEntries(parts.map((p) => [p.type, p.value]))
  const hour = values.hour === '24' ? '00' : values.hour
  return `${hour}:${values.minute}:${values.second}`
}

function money(amount, currency) {
  return formatMoney(Number(amount) || 0, currency)
}

function rateLabel(row, baseCurrency) {
  if (row.currency === baseCurrency) return '1.00'
  const rate = Number(row.exchange_rate)
  if (!Number.isFinite(rate) || rate <= 0) return '—'
  return `${rate.toFixed(6)}${row.rate_is_est ? ' ~' : ''}`
}

export function renderReportHtml(report) {
  const {
    baseCurrency,
    periodLabel,
    timezone,
    opening,
    closing,
    totalIncome,
    totalExpense,
    netBalance,
    lines,
    generatedAt
  } = report

  const bodyRows =
    lines.length === 0
      ? '<tr><td colspan="10" class="empty">No income or expenses were recorded in this period.</td></tr>'
      : lines
          .map((row) => {
            const category = CATEGORY_DICT[row.category]?.label ?? row.category ?? '—'
            const description =
              (row.note ?? '').trim() ||
              CATEGORY_DICT[row.category]?.label ||
              (row.type === 'INCOME' ? 'Income' : 'Expense')
            const typeLabel = row.type === 'INCOME' ? 'Income' : 'Expense'
            const typeClass = row.type === 'INCOME' ? 'type-income' : 'type-expense'
            return `
              <tr>
                <td class="num muted">${row.index}</td>
                <td class="nowrap">${escapeHtml(row.day)}</td>
                <td class="nowrap">${timeInTimezone(timezone, new Date(row.timestamp))}</td>
                <td>${escapeHtml(description)}</td>
                <td>${escapeHtml(category)}</td>
                <td class="${typeClass}">${typeLabel}</td>
                <td class="num">${escapeHtml(money(row.amount, row.currency))}</td>
                <td class="num muted">${escapeHtml(rateLabel(row, baseCurrency))}</td>
                <td class="num">${escapeHtml(money(row.amountBase, baseCurrency))}</td>
                <td class="num strong">${escapeHtml(money(row.runningBalance, baseCurrency))}</td>
              </tr>`
          })
          .join('')

  return `
    <!doctype html>
    <html>
      <head>
        <meta charset="utf-8" />
        <style>
          @page { size: A4 landscape; margin: 12mm; }
          * { box-sizing: border-box; }
          body {
            font-family: -apple-system, 'Segoe UI', Arial, sans-serif;
            color: #111827;
            font-size: 10px;
            margin: 0;
          }
          .header {
            display: flex;
            align-items: center;
            justify-content: space-between;
            border-bottom: 3px solid #059669;
            padding-bottom: 12px;
          }
          .brand { display: flex; align-items: center; gap: 12px; }
          .logo {
            width: 46px; height: 46px;
            border-radius: 10px;
            border: 1px solid #d1fae5;
          }
          .brand h1 {
            font-size: 21px; margin: 0;
            color: #065f46; letter-spacing: 1px;
          }
          .brand p { margin: 2px 0 0; color: #6b7280; font-size: 10px; }
          .meta { text-align: right; color: #374151; font-size: 9.5px; line-height: 1.6; }
          .meta strong { color: #111827; }
          .cards { display: flex; gap: 8px; margin: 14px 0 10px; }
          .card {
            flex: 1;
            border: 1px solid #e5e7eb;
            border-radius: 7px;
            padding: 8px 10px;
            background: #f9fafb;
          }
          .card .label {
            color: #6b7280; font-size: 8px;
            text-transform: uppercase; letter-spacing: 0.6px;
          }
          .card .value { font-size: 14px; font-weight: 700; margin-top: 2px; }
          .income { color: #047857; }
          .expense { color: #b91c1c; }
          .neutral { color: #111827; }
          table { width: 100%; border-collapse: collapse; margin-top: 6px; }
          thead th {
            background: #065f46; color: #ffffff;
            text-align: left; padding: 6px 5px;
            font-size: 8px; text-transform: uppercase; letter-spacing: 0.4px;
          }
          tbody td {
            padding: 5px;
            border-bottom: 1px solid #e5e7eb;
            vertical-align: top;
          }
          tbody tr:nth-child(even) { background: #f9fafb; }
          tfoot td {
            padding: 7px 5px;
            border-top: 2px solid #065f46;
            font-weight: 700;
          }
          .num { text-align: right; white-space: nowrap; }
          .nowrap { white-space: nowrap; }
          .muted { color: #6b7280; }
          .strong { font-weight: 700; }
          .type-income { color: #047857; font-weight: 600; white-space: nowrap; }
          .type-expense { color: #b91c1c; font-weight: 600; white-space: nowrap; }
          .empty { text-align: center; color: #6b7280; padding: 22px; }
          .footer {
            display: flex; justify-content: space-between;
            margin-top: 14px; color: #9ca3af; font-size: 8px;
          }
        </style>
      </head>
      <body>
        <div class="header">
          <div class="brand">
            <img class="logo" src="${REPORT_LOGO_DATA_URI}" alt="PRIME" />
            <div>
              <h1>PRIME</h1>
              <p>Financial statement</p>
            </div>
          </div>
          <div class="meta">
            <div><strong>Period</strong> ${escapeHtml(periodLabel)}</div>
            <div><strong>Base currency</strong> ${escapeHtml(baseCurrency)}</div>
            <div><strong>Generated</strong> ${escapeHtml(generatedAt)}</div>
            <div><strong>Timezone</strong> ${escapeHtml(timezone)}</div>
          </div>
        </div>

        <div class="cards">
          <div class="card">
            <div class="label">Opening balance</div>
            <div class="value neutral">${escapeHtml(money(opening, baseCurrency))}</div>
          </div>
          <div class="card">
            <div class="label">Income</div>
            <div class="value income">${escapeHtml(money(totalIncome, baseCurrency))}</div>
          </div>
          <div class="card">
            <div class="label">Expenses</div>
            <div class="value expense">${escapeHtml(money(totalExpense, baseCurrency))}</div>
          </div>
          <div class="card">
            <div class="label">Closing balance</div>
            <div class="value neutral">${escapeHtml(money(closing, baseCurrency))}</div>
          </div>
        </div>

        <table>
          <thead>
            <tr>
              <th>#</th>
              <th>Date</th>
              <th>Time</th>
              <th>Description</th>
              <th>Category</th>
              <th>Type</th>
              <th class="num">Amount</th>
              <th class="num">Rate</th>
              <th class="num">${escapeHtml(baseCurrency)} value</th>
              <th class="num">Balance</th>
            </tr>
          </thead>
          <tbody>${bodyRows}</tbody>
          <tfoot>
            <tr>
              <td colspan="8" class="num">Net change</td>
              <td class="num">${escapeHtml(money(netBalance, baseCurrency))}</td>
              <td class="num">${escapeHtml(money(closing, baseCurrency))}</td>
            </tr>
          </tfoot>
        </table>

        <div class="footer">
          <span>Generated by PRIME · ${escapeHtml(periodLabel)}</span>
          <span>${lines.length} ${lines.length === 1 ? 'entry' : 'entries'}</span>
        </div>
      </body>
    </html>`
}
