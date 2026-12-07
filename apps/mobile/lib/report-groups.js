// Saved reports can pile up quickly (one per day plus ad-hoc ranges). Grouping
// them by the month of their period start lets the Reports screen collapse
// older months instead of showing an endless list.
//
// A report row's `date` is the period key: "YYYY-MM-DD" for one day or
// "YYYY-MM-DD_YYYY-MM-DD" for a range.
export function reportMonthKey(periodKey) {
  const start = String(periodKey ?? '').split('_')[0]
  return /^\d{4}-\d{2}/.test(start) ? start.slice(0, 7) : 'unknown'
}

export function reportMonthLabel(monthKey) {
  if (!/^\d{4}-\d{2}$/.test(monthKey)) return 'Undated'
  const [year, month] = monthKey.split('-').map(Number)
  return new Intl.DateTimeFormat('en-US', {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC'
  }).format(new Date(Date.UTC(year, month - 1, 1)))
}

// Preserves the incoming order (the screen loads newest first).
export function groupReportsByMonth(reports) {
  const groups = []
  const byKey = new Map()
  for (const row of reports ?? []) {
    const key = reportMonthKey(row.date)
    let group = byKey.get(key)
    if (!group) {
      group = { key, title: reportMonthLabel(key), data: [] }
      byKey.set(key, group)
      groups.push(group)
    }
    group.data.push(row)
  }
  return groups
}
