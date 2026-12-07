import { useEffect, useMemo, useState } from 'react'
import { Alert, FlatList, Pressable, StyleSheet, Text, View } from 'react-native'
import DateTimePicker from '@react-native-community/datetimepicker'
import { File } from 'expo-file-system'
import { SyncStatusBar } from '../../components/SyncStatusBar.jsx'
import { CurrencyText } from '../../components/CurrencyText.jsx'
import { getDb } from '../../lib/database.js'
import { getCurrentUserId } from '../../lib/session.js'
import {
  generateReportForPeriod,
  reportPeriodKey,
  reportPeriodLabel
} from '../../lib/midnight.js'
import { groupReportsByMonth } from '../../lib/report-groups.js'
import { useSettingsStore } from '../../store/settings.js'
import { useSyncStore } from '../../store/sync.js'
import { formatMoney, previousDayInTimezone, todayInTimezone } from '../../utils/format.js'
import { radii, spacing, useTheme } from '../../constants/theme.js'

// The picker works in local calendar days; the generator validates against the
// app timezone. Both produce YYYY-MM-DD strings, so no UTC conversion is needed.
function toDateString(date) {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

// Calendar-day arithmetic that is independent of the device timezone.
function shiftDate(dateString, deltaDays) {
  const date = new Date(`${dateString}T12:00:00Z`)
  date.setUTCDate(date.getUTCDate() + deltaDays)
  return date.toISOString().slice(0, 10)
}

export default function ReportsScreen() {
  const refreshCounts = useSyncStore((s) => s.refreshCounts)
  const timezone = useSettingsStore((s) => s.timezone)
  const colors = useTheme()
  const styles = useMemo(() => createStyles(colors), [colors])
  const [reports, setReports] = useState([])
  const [generating, setGenerating] = useState(false)
  const [mode, setMode] = useState('day')
  const [dayDate, setDayDate] = useState(() =>
    previousDayInTimezone(useSettingsStore.getState().timezone)
  )
  const [endDate, setEndDate] = useState(() =>
    previousDayInTimezone(useSettingsStore.getState().timezone)
  )
  const [startDate, setStartDate] = useState(() => {
    const end = previousDayInTimezone(useSettingsStore.getState().timezone)
    return shiftDate(end, -6)
  })
  // which date field the native picker is currently editing
  const [pickerFor, setPickerFor] = useState(null)
  // month keys whose report rows are hidden; null until the first load picks a
  // sensible default (everything except the newest month collapsed).
  const [collapsedMonths, setCollapsedMonths] = useState(null)

  async function load() {
    const db = await getDb()
    const userId = await getCurrentUserId()
    const rows = await db.getAllAsync(
      'SELECT * FROM reports WHERE user_id = ? ORDER BY date DESC',
      userId
    )
    setReports(rows)
    setCollapsedMonths((prev) => {
      if (prev) return prev
      const keys = groupReportsByMonth(rows).map((group) => group.key)
      return new Set(keys.slice(1))
    })
  }

  useEffect(() => {
    load()
    refreshCounts()
  }, [])

  async function generate() {
    setGenerating(true)
    try {
      const single = mode === 'day'
      const from = single ? dayDate : startDate
      const to = single ? dayDate : endDate
      if (to < from) {
        Alert.alert('Invalid range', 'The end date must be on or after the start date.')
        return
      }
      const result = await generateReportForPeriod({
        startDate: from,
        endDate: to,
        force: true
      })
      await load()
      // Make sure the month the user just generated into is visible even if it
      // was collapsed.
      const monthKey = from.slice(0, 7)
      setCollapsedMonths((prev) => {
        if (!prev || !prev.has(monthKey)) return prev
        const next = new Set(prev)
        next.delete(monthKey)
        return next
      })
      const label = reportPeriodLabel(reportPeriodKey(from, to))
      Alert.alert(
        'Report ready',
        result.repaired
          ? `${label}: report refreshed with the latest records.`
          : result.created
            ? `${label}: report generated.`
            : `${label}: report already generated.`
      )
    } catch (err) {
      Alert.alert('Report not generated', err?.message ?? 'Choose an earlier date and try again.')
    } finally {
      setGenerating(false)
    }
  }

  function onDateChange(picked) {
    if (!picked) {
      setPickerFor(null)
      return
    }
    const next = toDateString(picked)
    if (pickerFor === 'day') setDayDate(next)
    else if (pickerFor === 'start') setStartDate(next)
    else if (pickerFor === 'end') setEndDate(next)
    setPickerFor(null)
  }

  async function share(item) {
    let exists = false
    try {
      exists = new File(item.pdf_path).exists
    } catch {
      exists = false
    }
    if (!exists) {
      Alert.alert(
        'PDF unavailable',
        'This report PDF is missing. Generate the report again to recreate it, then share it.'
      )
      return
    }
    try {
      // Lazy import: the module throws when the native side is missing (e.g. an
      // older dev-client APK). Keeping it out of the module scope means the
      // Reports screen still loads and can generate reports.
      const Sharing = await import('expo-sharing')
      if (!(await Sharing.isAvailableAsync())) {
        Alert.alert('Sharing unavailable', 'This device cannot open a share sheet for files.')
        return
      }
      // RN's Share API ignores `url` on Android (it sends an empty message);
      // expo-sharing hands the PDF file to the system share sheet instead.
      await Sharing.shareAsync(item.pdf_path, {
        mimeType: 'application/pdf',
        dialogTitle: `PRIME report ${reportPeriodLabel(item.date)}`,
        UTI: 'com.adobe.pdf'
      })
    } catch (err) {
      if (String(err?.message ?? '').includes('ExpoSharing')) {
        Alert.alert(
          'Rebuild required',
          'PDF sharing needs a newer app build. Rebuild the dev client (npx expo run:android), then try again.'
        )
        return
      }
      Alert.alert('Could not share', 'The PDF could not be opened by another app.')
    }
  }

  function toggleMonth(monthKey) {
    setCollapsedMonths((prev) => {
      const next = new Set(prev ?? [])
      if (next.has(monthKey)) next.delete(monthKey)
      else next.add(monthKey)
      return next
    })
  }

  const groups = useMemo(() => groupReportsByMonth(reports), [reports])
  const listData = useMemo(() => {
    const items = []
    for (const group of groups) {
      const collapsed = collapsedMonths?.has(group.key) ?? false
      items.push({
        type: 'header',
        key: `month-${group.key}`,
        monthKey: group.key,
        title: group.title,
        count: group.data.length,
        collapsed
      })
      if (!collapsed) {
        for (const report of group.data) {
          items.push({ type: 'report', key: report.id, report })
        }
      }
    }
    return items
  }, [groups, collapsedMonths])

  const pickerValue = pickerFor === 'start' ? startDate : pickerFor === 'end' ? endDate : dayDate
  const generateLabel =
    mode === 'day'
      ? `Generate report for ${dayDate}`
      : `Generate report for ${startDate} – ${endDate}`

  return (
    <View style={styles.flex}>
      <View style={styles.header}>
        <SyncStatusBar onPress={load} />

        <View style={styles.modeRow}>
          <Pressable
            style={[styles.modeChip, mode === 'day' && styles.modeChipActive]}
            onPress={() => setMode('day')}
          >
            <Text style={[styles.modeText, mode === 'day' && styles.modeTextActive]}>
              Single day
            </Text>
          </Pressable>
          <Pressable
            style={[styles.modeChip, mode === 'range' && styles.modeChipActive]}
            onPress={() => setMode('range')}
          >
            <Text style={[styles.modeText, mode === 'range' && styles.modeTextActive]}>
              Date range
            </Text>
          </Pressable>
        </View>

        {mode === 'day' ? (
          <Pressable style={styles.dateButton} onPress={() => setPickerFor('day')}>
            <Text style={styles.dateButtonText}>Report date: {dayDate}</Text>
          </Pressable>
        ) : (
          <View style={styles.rangeRow}>
            <Pressable
              style={[styles.dateButton, styles.rangeButton]}
              onPress={() => setPickerFor('start')}
            >
              <Text style={styles.dateLabel}>From</Text>
              <Text style={styles.dateButtonText}>{startDate}</Text>
            </Pressable>
            <Pressable
              style={[styles.dateButton, styles.rangeButton]}
              onPress={() => setPickerFor('end')}
            >
              <Text style={styles.dateLabel}>To</Text>
              <Text style={styles.dateButtonText}>{endDate}</Text>
            </Pressable>
          </View>
        )}

        {pickerFor ? (
          <DateTimePicker
            mode="date"
            display="default"
            value={new Date(`${pickerValue}T12:00:00`)}
            maximumDate={new Date(`${todayInTimezone(timezone)}T23:59:59`)}
            onChange={(_event, picked) => onDateChange(picked)}
          />
        ) : null}

        <Pressable style={styles.generate} onPress={generate} disabled={generating}>
          <Text style={styles.generateText}>
            {generating ? 'Generating...' : generateLabel}
          </Text>
        </Pressable>
      </View>

      <FlatList
        data={listData}
        keyExtractor={(item) => item.key}
        contentContainerStyle={styles.list}
        ListEmptyComponent={
          <Text style={styles.empty}>No reports yet. Generate one above.</Text>
        }
        renderItem={({ item }) => {
          if (item.type === 'header') {
            return (
              <Pressable style={styles.monthRow} onPress={() => toggleMonth(item.monthKey)}>
                <Text style={styles.monthTitle}>{item.title}</Text>
                <Text style={styles.monthMeta}>
                  {item.count} {item.count === 1 ? 'report' : 'reports'}{' '}
                  {item.collapsed ? '▸' : '▾'}
                </Text>
              </Pressable>
            )
          }
          const report = item.report
          return (
            <View style={styles.card}>
              <View style={styles.cardInfo}>
                <Text style={styles.date} numberOfLines={1}>
                  {reportPeriodLabel(report.date)}
                </Text>
                <Text style={styles.caption} numberOfLines={1}>
                  Income {formatMoney(report.total_income, report.base_currency)} ·
                  Expenses {formatMoney(report.total_expense, report.base_currency)}
                </Text>
              </View>
              <View style={styles.cardRight}>
                <CurrencyText
                  amount={report.net_balance}
                  currency={report.base_currency}
                  style={styles.netValue}
                />
                <Pressable style={styles.share} onPress={() => share(report)} hitSlop={8}>
                  <Text style={styles.shareText}>Share</Text>
                </Pressable>
              </View>
            </View>
          )
        }}
      />
    </View>
  )
}

const createStyles = (colors) =>
  StyleSheet.create({
    flex: { flex: 1, backgroundColor: colors.background },
    header: { padding: spacing.lg },
    modeRow: { flexDirection: 'row', gap: 8, marginBottom: spacing.sm },
    modeChip: {
      flex: 1,
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: radii.md,
      alignItems: 'center',
      paddingVertical: 8,
      backgroundColor: colors.surface
    },
    modeChipActive: { backgroundColor: colors.primary, borderColor: colors.primary },
    modeText: { color: colors.textSecondary, fontWeight: '600', fontSize: 13 },
    modeTextActive: { color: '#ffffff' },
    dateButton: {
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: radii.md,
      alignItems: 'center',
      paddingVertical: 10,
      backgroundColor: colors.surface
    },
    dateButtonText: { color: colors.textPrimary, fontWeight: '600', fontSize: 14 },
    dateLabel: { color: colors.textSecondary, fontSize: 11, marginBottom: 2 },
    rangeRow: { flexDirection: 'row', gap: 8 },
    rangeButton: { flex: 1 },
    generate: {
      backgroundColor: colors.secondary,
      borderRadius: radii.md,
      alignItems: 'center',
      paddingVertical: 12,
      marginTop: spacing.sm
    },
    generateText: { color: '#ffffff', fontWeight: '600', fontSize: 14 },
    list: { padding: spacing.lg, paddingTop: 0 },
    monthRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingVertical: 10,
      paddingHorizontal: 2
    },
    monthTitle: { fontSize: 13, fontWeight: '700', color: colors.textPrimary },
    monthMeta: { fontSize: 12, color: colors.textSecondary },
    card: {
      flexDirection: 'row',
      alignItems: 'center',
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: radii.md,
      paddingHorizontal: spacing.md,
      paddingVertical: 10,
      marginBottom: spacing.sm
    },
    cardInfo: { flex: 1, marginRight: spacing.sm },
    cardRight: { alignItems: 'flex-end', gap: 2 },
    date: { fontSize: 14, fontWeight: '600', color: colors.textPrimary, marginBottom: 2 },
    caption: { fontSize: 11, color: colors.textSecondary },
    netValue: { fontSize: 15, fontWeight: '700' },
    share: { alignSelf: 'flex-end' },
    shareText: { color: colors.primary, fontSize: 13, fontWeight: '600' },
    empty: { color: colors.textSecondary, fontSize: 13, paddingVertical: 32, textAlign: 'center' }
  })
