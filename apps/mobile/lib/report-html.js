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
  // Keep the column narrow enough for portrait A4: two decimals for large
  // rates (e.g. USD -> NGN), four for mid-range, six for tiny rates.
  const decimals = rate >= 100 ? 2 : rate >= 1 ? 4 : 6
  return `${rate.toFixed(decimals)}${row.rate_is_est ? ' ~' : ''}`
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
                <td class="wrap">${escapeHtml(description)}</td>
                <td class="wrap">${escapeHtml(category)}</td>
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
          @page { size: A4 portrait; margin: 10mm; }
          * { box-sizing: border-box; }
          body {
            font-family: -apple-system, 'Segoe UI', Arial, sans-serif;
            color: #111827;
            font-size: 9px;
            margin: 0;
          }
          .header {
            display: flex;
            align-items: center;
            justify-content: space-between;
            border-bottom: 2.5px solid #059669;
            padding-bottom: 9px;
          }
          .brand { display: flex; align-items: center; gap: 10px; }
          .logo {
            width: 40px; height: 40px;
            border-radius: 9px;
            border: 1px solid #d1fae5;
          }
          .brand h1 {
            font-size: 18px; margin: 0;
            color: #065f46; letter-spacing: 1px;
          }
          .brand p { margin: 1px 0 0; color: #6b7280; font-size: 9px; }
          .meta { text-align: right; color: #374151; font-size: 8.5px; line-height: 1.55; }
          .meta strong { color: #111827; }
          .cards { display: flex; gap: 6px; margin: 11px 0 8px; }
          .card {
            flex: 1;
            border: 1px solid #e5e7eb;
            border-radius: 6px;
            padding: 6px 8px;
            background: #f9fafb;
          }
          .card .label {
            color: #6b7280; font-size: 7px;
            text-transform: uppercase; letter-spacing: 0.5px;
          }
          .card .value { font-size: 12px; font-weight: 700; margin-top: 2px; }
          .income { color: #047857; }
          .expense { color: #b91c1c; }
          .neutral { color: #111827; }
          table {
            width: 100%; border-collapse: collapse; margin-top: 4px;
            table-layout: fixed;
          }
          thead { display: table-header-group; }
          thead th {
            background: #065f46; color: #ffffff;
            text-align: left; padding: 5px 3px;
            font-size: 7px; text-transform: uppercase; letter-spacing: 0.3px;
            word-break: break-word;
          }
          tbody td {
            padding: 4px 3px;
            font-size: 8px;
            border-bottom: 1px solid #e5e7eb;
            vertical-align: top;
          }
          tbody tr:nth-child(even) { background: #f9fafb; }
          tfoot td {
            padding: 6px 3px;
            border-top: 2px solid #065f46;
            font-weight: 700;
            font-size: 8.5px;
          }
          .num { text-align: right; white-space: nowrap; }
          .nowrap { white-space: nowrap; }
          .wrap { word-break: break-word; }
          .muted { color: #6b7280; }
          .strong { font-weight: 700; }
          .type-income { color: #047857; font-weight: 600; }
          .type-expense { color: #b91c1c; font-weight: 600; }
          .empty { text-align: center; color: #6b7280; padding: 20px; }
          .footer {
            display: flex; justify-content: space-between;
            margin-top: 10px; color: #9ca3af; font-size: 7.5px;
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
          <colgroup>
            <col style="width: 3%" />
            <col style="width: 10%" />
            <col style="width: 8%" />
            <col style="width: 19%" />
            <col style="width: 11%" />
            <col style="width: 7%" />
            <col style="width: 11%" />
            <col style="width: 8%" />
            <col style="width: 11%" />
            <col style="width: 12%" />
          </colgroup>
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
