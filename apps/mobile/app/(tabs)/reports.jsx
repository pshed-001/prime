import { useEffect, useMemo, useState } from 'react'
import { Alert, FlatList, Pressable, StyleSheet, Text, View, Share } from 'react-native'
import DateTimePicker from '@react-native-community/datetimepicker'
import { File } from 'expo-file-system'
import { SyncStatusBar } from '../../components/SyncStatusBar.jsx'
import { CurrencyText } from '../../components/CurrencyText.jsx'
import { getDb } from '../../lib/database.js'
import { getCurrentUserId } from '../../lib/session.js'
import { generateReportForDate } from '../../lib/midnight.js'
import { useSettingsStore } from '../../store/settings.js'
import { useSyncStore } from '../../store/sync.js'
import { previousDayInTimezone, todayInTimezone } from '../../utils/format.js'
import { radii, spacing, useTheme } from '../../constants/theme.js'

// The picker works in local calendar days; the generator validates against the
// app timezone. Both produce YYYY-MM-DD strings, so no UTC conversion is needed.
function toDateString(date) {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

export default function ReportsScreen() {
  const refreshCounts = useSyncStore((s) => s.refreshCounts)
  const timezone = useSettingsStore((s) => s.timezone)
  const colors = useTheme()
  const styles = useMemo(() => createStyles(colors), [colors])
  const [reports, setReports] = useState([])
  const [generating, setGenerating] = useState(false)
  const [selectedDate, setSelectedDate] = useState(() =>
    previousDayInTimezone(useSettingsStore.getState().timezone)
  )
  const [showPicker, setShowPicker] = useState(false)

  async function load() {
    const db = await getDb()
    const userId = await getCurrentUserId()
    const rows = await db.getAllAsync(
      'SELECT * FROM reports WHERE user_id = ? ORDER BY date DESC',
      userId
    )
    setReports(rows)
  }

  useEffect(() => {
    load()
    refreshCounts()
  }, [])

  async function generate() {
    setGenerating(true)
    try {
      const result = await generateReportForDate(selectedDate)
      await load()
      Alert.alert(
        'Report ready',
        result.repaired
          ? `${selectedDate} already had a report. Its PDF was regenerated and is ready to share.`
          : result.created
            ? `Report for ${selectedDate} generated.`
            : `Report for ${selectedDate} was already generated.`
      )
    } catch (err) {
      Alert.alert('Report not generated', err?.message ?? 'Choose an earlier date and try again.')
    } finally {
      setGenerating(false)
    }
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
      await Share.share({ title: `PRIME report ${item.date}`, url: item.pdf_path })
    } catch (err) {
      if (err?.type !== 'dismissed') {
        Alert.alert('Could not share', 'The PDF could not be opened by another app.')
      }
    }
  }

  function onDateChange(_event, picked) {
    if (!picked) return
    const next = toDateString(picked)
    setSelectedDate(next)
    setShowPicker(false)
  }

  return (
    <View style={styles.flex}>
      <View style={styles.header}>
        <SyncStatusBar onPress={load} />
        <Pressable style={styles.dateButton} onPress={() => setShowPicker(true)}>
          <Text style={styles.dateButtonText}>Report date: {selectedDate}</Text>
        </Pressable>
        {showPicker ? (
          <DateTimePicker
            mode="date"
            display="default"
            value={new Date(`${selectedDate}T12:00:00`)}
            maximumDate={new Date(`${todayInTimezone(timezone)}T23:59:59`)}
            onChange={onDateChange}
          />
        ) : null}
        <Pressable style={styles.generate} onPress={generate} disabled={generating}>
          <Text style={styles.generateText}>
            {generating ? 'Generating...' : `Generate report for ${selectedDate}`}
          </Text>
        </Pressable>
      </View>

      <FlatList
        data={reports}
        keyExtractor={(item) => item.id}
        contentContainerStyle={styles.list}
        ListEmptyComponent={<Text style={styles.empty}>No reports yet.</Text>}
        renderItem={({ item }) => (
          <View style={styles.card}>
            <Text style={styles.date}>Report for {item.date}</Text>
            <View style={styles.line}>
              <Text style={styles.label}>Income</Text>
              <CurrencyText amount={item.total_income} currency={item.base_currency} />
            </View>
            <View style={styles.line}>
              <Text style={styles.label}>Expense</Text>
              <CurrencyText amount={item.total_expense} currency={item.base_currency} />
            </View>
            <View style={[styles.line, styles.net]}>
              <Text style={styles.label}>Net balance</Text>
              <CurrencyText amount={item.net_balance} currency={item.base_currency} />
            </View>
            <Pressable style={styles.share} onPress={() => share(item)}>
              <Text style={styles.shareText}>Share PDF</Text>
            </Pressable>
          </View>
        )}
      />
    </View>
  )
}

const createStyles = (colors) =>
  StyleSheet.create({
    flex: { flex: 1, backgroundColor: colors.background },
    header: { padding: spacing.lg },
    dateButton: {
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: radii.md,
      alignItems: 'center',
      paddingVertical: 10,
      marginTop: spacing.sm,
      backgroundColor: colors.surface
    },
    dateButtonText: { color: colors.textPrimary, fontWeight: '600', fontSize: 14 },
    generate: {
      backgroundColor: colors.secondary,
      borderRadius: radii.md,
      alignItems: 'center',
      paddingVertical: 12,
      marginTop: spacing.sm
    },
    generateText: { color: '#ffffff', fontWeight: '600', fontSize: 14 },
    list: { padding: spacing.lg, paddingTop: 0 },
    card: {
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: radii.lg,
      padding: spacing.lg,
      marginBottom: spacing.md
    },
    date: { fontSize: 15, fontWeight: '600', color: colors.textPrimary, marginBottom: 8 },
    line: { flexDirection: 'row', justifyContent: 'space-between', marginVertical: 2 },
    net: { borderTopWidth: 1, borderTopColor: colors.border, paddingTop: 6, marginTop: 6 },
    label: { fontSize: 13, color: colors.textSecondary },
    share: { marginTop: 12, alignSelf: 'flex-end' },
    shareText: { color: colors.primary, fontSize: 14, fontWeight: '600' },
    empty: { color: colors.textSecondary, fontSize: 13, paddingVertical: 32, textAlign: 'center' }
  })