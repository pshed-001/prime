import { useMemo, useState } from 'react'
import { Pressable, StyleSheet, Text, View } from 'react-native'
import DateTimePicker from '@react-native-community/datetimepicker'
import { isValidReportDate } from '../utils/format.js'
import { radii, useTheme } from '../constants/theme.js'

function toPickerDate(value) {
  if (isValidReportDate(value)) return new Date(`${value}T12:00:00`)
  return new Date()
}

function toDateString(date) {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

// Shared date-only field. Shows a readable YYYY-MM-DD value and opens the
// native date picker instead of asking the user to type/remember the format.
export function DatePickerField({ label, value, onChange, placeholder = 'Select date', maximumDate }) {
  const colors = useTheme()
  const styles = useMemo(() => createStyles(colors), [colors])
  const [open, setOpen] = useState(false)

  function handleChange(_event, picked) {
    if (!picked) return
    onChange(toDateString(picked))
    setOpen(false)
  }

  return (
    <View>
      <Text style={styles.label}>{label}</Text>
      <Pressable
        style={styles.button}
        onPress={() => setOpen((current) => !current)}
        accessibilityRole="button"
        accessibilityLabel={`${label}: ${value || placeholder}`}
      >
        <Text style={value ? styles.value : styles.placeholder}>{value || placeholder}</Text>
        <Text style={styles.calendar}>📅</Text>
      </Pressable>
      {open ? (
        <DateTimePicker
          mode="date"
          display="default"
          value={toPickerDate(value)}
          maximumDate={maximumDate}
          onChange={handleChange}
        />
      ) : null}
    </View>
  )
}

const createStyles = (colors) =>
  StyleSheet.create({
    label: { fontSize: 12, color: colors.textSecondary, marginBottom: 4, marginTop: 12 },
    button: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: radii.md,
      paddingHorizontal: 12,
      paddingVertical: 10,
      backgroundColor: colors.surface
    },
    value: { fontSize: 14, fontWeight: '600', color: colors.textPrimary },
    placeholder: { fontSize: 14, color: '#9ca3af' },
    calendar: { fontSize: 16 }
  })
