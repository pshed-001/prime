import { useEffect, useMemo, useRef, useState } from 'react'
import { Alert, Pressable, ScrollView, StyleSheet, Switch, Text, TextInput, View } from 'react-native'
import { useRouter } from 'expo-router'
import * as LocalAuthentication from 'expo-local-authentication'
import { SyncStatusBar } from '../../components/SyncStatusBar.jsx'
import {
  useAuthStore,
  getBiometricConfig,
  setBiometricConfig,
  BIOMETRIC_FREQUENCIES
} from '../../store/auth.js'
import { useSettingsStore } from '../../store/settings.js'
import { useSyncStore } from '../../store/sync.js'
import { runOnce } from '../../lib/sync.js'
import { currencyList } from '../../constants/categories.js'
import { radii, spacing, useTheme } from '../../constants/theme.js'

const THEMES = ['system', 'light', 'dark']
const TIMEZONES = ['Africa/Lagos', 'Africa/Accra', 'Africa/Nairobi', 'Europe/London', 'America/New_York']
const FREQUENCY_LABELS = {
  launch: 'Every launch',
  '15m': 'After 15 min',
  '1h': 'After 1 hour'
}

export default function SettingsScreen() {
  const router = useRouter()
  const user = useAuthStore((s) => s.user)
  const logout = useAuthStore((s) => s.logout)
  const settings = useSettingsStore()
  const sync = useSyncStore()
  const deadLettered = sync.deadLettered
  const colors = useTheme()
  const styles = useMemo(() => createStyles(colors), [colors])

  const [biometric, setBiometric] = useState(false)
  const [frequency, setFrequency] = useState('launch')
  const [budgetText, setBudgetText] = useState(String(settings.dailyBudget ?? ''))
  const committedBudget = useRef(settings.dailyBudget)
  const userId = user?.id

  useEffect(() => {
    sync.refreshCounts()
  }, [])

  useEffect(() => {
    if (!userId) {
      setBiometric(false)
      return
    }
    let active = true
    getBiometricConfig(userId).then((config) => {
      if (!active) return
      setBiometric(config.enabled)
      setFrequency(config.frequency)
    })
    return () => {
      active = false
    }
  }, [userId])

  // Keep the editable field aligned with store changes (including the steppers
  // and the async settings load in the root layout).
  useEffect(() => {
    setBudgetText(settings.dailyBudget == null ? '' : String(settings.dailyBudget))
    committedBudget.current = settings.dailyBudget
  }, [settings.dailyBudget])

  function commitBudget() {
    const text = budgetText.trim()
    const value = Number(text)
    const valid = /^\d+(\.\d{1,2})?$/.test(text) && Number.isFinite(value) && value > 0 && value <= 9_999_999_999.99
    if (!valid) {
      Alert.alert(
        'Invalid daily budget',
        'Enter an amount greater than zero with at most two decimal places.'
      )
      setBudgetText(settings.dailyBudget == null ? '' : String(settings.dailyBudget))
      return
    }
    // onSubmitEditing and onEndEditing can both fire; persist only once.
    if (value === committedBudget.current) return
    committedBudget.current = value
    settings.update({ dailyBudget: value })
  }

  async function handleLogout() {
    Alert.alert('Sign out', 'You will need to sign in again on this device.', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Sign out',
        style: 'destructive',
        onPress: async () => {
          await logout()
          router.replace('/(auth)/login')
        }
      }
    ])
  }

  async function changeFrequency(next) {
    if (!userId) return
    const config = await setBiometricConfig(userId, { frequency: next })
    setFrequency(config.frequency)
  }

  async function handleToggleBiometric(enabled) {
    if (!userId) return
    if (enabled) {
      const hardware = await LocalAuthentication.hasHardwareAsync()
      const enrolled = await LocalAuthentication.isEnrolledAsync()
      if (!hardware || !enrolled) {
        Alert.alert(
          'Biometrics unavailable',
          'Enroll a fingerprint or face on this device before enabling biometric unlock.'
        )
        return
      }
      try {
        const result = await LocalAuthentication.authenticateAsync({
          promptMessage: 'Confirm with your fingerprint or face to enable biometric unlock',
          cancelLabel: 'Cancel',
          disableDeviceFallback: false
        })
        if (!result.success) return
      } catch {
        Alert.alert('Biometrics unavailable', 'The device could not verify you. Try again.')
        return
      }
      await setBiometricConfig(userId, { enabled: true })
      setBiometric(true)
      Alert.alert(
        'Biometric unlock enabled',
        'How often should PRIME ask for biometrics? You can change this any time below.',
        BIOMETRIC_FREQUENCIES.map((value) => ({
          text: FREQUENCY_LABELS[value],
          onPress: () => changeFrequency(value)
        }))
      )
    } else {
      await setBiometricConfig(userId, { enabled: false })
      setBiometric(false)
    }
  }

  async function handleRetry() {
    await runOnce({ manual: true })
    sync.refreshCounts()
  }

  async function handleDiscardAll() {
    Alert.alert(
      'Discard failed changes',
      'All dead-lettered changes will be permanently removed from this device. The server copy is unaffected.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Discard',
          style: 'destructive',
          onPress: async () => {
            const db = await import('../../lib/database.js').then((m) => m.getDb())
            await db.runAsync('DELETE FROM sync_queue WHERE dead_lettered = 1')
            sync.refreshCounts()
          }
        }
      ]
    )
  }

  return (
    <ScrollView style={styles.flex} contentContainerStyle={styles.content}>
      <SyncStatusBar onPress={handleRetry} />

      <Section styles={styles} title="Account">
        <Text style={styles.caption}>{user?.name ?? 'Signed in'}</Text>
        <Text style={styles.caption}>{user?.email ?? ''}</Text>
      </Section>

      <Section styles={styles} title="Preferences">
        <Text style={styles.label}>Theme</Text>
        <View style={styles.chips}>
          {THEMES.map((t) => (
            <Pressable
              key={t}
              onPress={() => settings.update({ theme: t })}
              style={[styles.chip, settings.theme === t && styles.chipActive]}
            >
              <Text style={[styles.chipText, settings.theme === t && styles.chipTextActive]}>
                {t}
              </Text>
            </Pressable>
          ))}
        </View>

        <Text style={styles.label}>Base currency</Text>
        <View style={styles.chips}>
          {currencyList.slice(0, 6).map((c) => (
            <Pressable
              key={c}
              onPress={() => settings.update({ baseCurrency: c })}
              style={[styles.chip, settings.baseCurrency === c && styles.chipActive]}
            >
              <Text style={[styles.chipText, settings.baseCurrency === c && styles.chipTextActive]}>
                {c}
              </Text>
            </Pressable>
          ))}
        </View>

        <Text style={styles.label}>Timezone (report day boundary)</Text>
        <View style={styles.chips}>
          {TIMEZONES.map((tz) => (
            <Pressable
              key={tz}
              onPress={() => settings.update({ timezone: tz })}
              style={[styles.chip, settings.timezone === tz && styles.chipActive]}
            >
              <Text style={[styles.chipText, settings.timezone === tz && styles.chipTextActive]}>
                {tz}
              </Text>
            </Pressable>
          ))}
        </View>

        <View style={[styles.row, { marginTop: spacing.md }]}>
          <View style={styles.middle}>
            <Text style={styles.label}>Daily budget ({settings.baseCurrency})</Text>
            <TextInput
              style={styles.budgetInput}
              value={budgetText}
              keyboardType="decimal-pad"
              returnKeyType="done"
              placeholder="0.00"
              placeholderTextColor={colors.textSecondary}
              onChangeText={setBudgetText}
              onSubmitEditing={commitBudget}
              onEndEditing={commitBudget}
            />
          </View>
          <View style={styles.stepper}>
            <Pressable
              style={styles.stepButton}
              onPress={() => settings.update({ dailyBudget: Math.max(1, (settings.dailyBudget ?? 0) - 1000) })}
            >
              <Text style={styles.stepText}>−</Text>
            </Pressable>
            <Pressable
              style={styles.stepButton}
              onPress={() => settings.update({ dailyBudget: (settings.dailyBudget ?? 0) + 1000 })}
            >
              <Text style={styles.stepText}>+</Text>
            </Pressable>
          </View>
        </View>
      </Section>

      <Section styles={styles} title="Security">
        <View style={styles.row}>
          <View style={styles.middle}>
            <Text style={styles.rowText}>Biometric unlock</Text>
            <Text style={styles.caption}>
              {user ? `Locked to ${user.email ?? 'this account'}.` : 'Sign in to configure biometrics.'}
            </Text>
          </View>
          <Switch
            value={biometric}
            onValueChange={handleToggleBiometric}
            disabled={!userId}
            trackColor={{ true: colors.primary }}
          />
        </View>
        {biometric ? (
          <>
            <Text style={styles.label}>Ask for biometrics</Text>
            <View style={styles.chips}>
              {BIOMETRIC_FREQUENCIES.map((value) => (
                <Pressable
                  key={value}
                  onPress={() => changeFrequency(value)}
                  style={[styles.chip, frequency === value && styles.chipActive]}
                >
                  <Text style={[styles.chipText, frequency === value && styles.chipTextActive]}>
                    {FREQUENCY_LABELS[value]}
                  </Text>
                </Pressable>
              ))}
            </View>
          </>
        ) : null}
      </Section>

      <Section styles={styles} title="Sync">
        {deadLettered > 0 ? (
          <>
            <Text style={styles.caption}>
              {deadLettered} change{deadLettered > 1 ? 's' : ''} failed to sync. You can retry or
              discard them.
            </Text>
            <View style={styles.rowDouble}>
              <Pressable style={styles.button} onPress={handleRetry}>
                <Text style={styles.buttonText}>Retry</Text>
              </Pressable>
              <Pressable style={[styles.button, styles.buttonDanger]} onPress={handleDiscardAll}>
                <Text style={styles.buttonText}>Discard all</Text>
              </Pressable>
            </View>
          </>
        ) : (
          <Text style={styles.caption}>All changes synced.</Text>
        )}
      </Section>

      <Pressable style={styles.logout} onPress={handleLogout}>
        <Text style={styles.logoutText}>Sign Out</Text>
      </Pressable>
    </ScrollView>
  )
}

function Section({ styles, title, children }) {
  return (
    <View style={styles.section}>
      <Text style={styles.sectionTitle}>{title}</Text>
      {children}
    </View>
  )
}

const createStyles = (colors) =>
  StyleSheet.create({
    flex: { flex: 1, backgroundColor: colors.background },
    content: { padding: spacing.lg, paddingBottom: 48 },
    section: {
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: radii.lg,
      padding: spacing.lg,
      marginBottom: spacing.md
    },
    sectionTitle: {
      fontSize: 13,
      fontWeight: '600',
      color: colors.textSecondary,
      marginBottom: 8
    },
    label: { fontSize: 12, color: colors.textSecondary, marginTop: 12 },
    caption: { fontSize: 13, color: colors.textSecondary, marginTop: 2 },
    chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 6 },
    chip: {
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: radii.md,
      paddingHorizontal: 10,
      paddingVertical: 6,
      backgroundColor: colors.background
    },
    chipActive: { borderColor: colors.primary },
    chipText: { fontSize: 12, color: colors.textSecondary },
    chipTextActive: { color: colors.primary, fontWeight: '600' },
    row: { flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 4 },
    rowDouble: { flexDirection: 'row', gap: 8, marginTop: 8 },
    middle: { flex: 1 },
    rowText: { fontSize: 14, color: colors.textPrimary },
    budgetInput: {
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: radii.md,
      paddingHorizontal: 10,
      paddingVertical: 8,
      fontSize: 14,
      color: colors.textPrimary,
      backgroundColor: colors.background,
      marginTop: 6
    },
    button: {
      flex: 1,
      borderWidth: 1,
      borderColor: colors.primary,
      borderRadius: radii.md,
      alignItems: 'center',
      paddingVertical: 10
    },
    buttonText: { color: colors.primary, fontWeight: '600', fontSize: 13 },
    buttonDanger: { borderColor: colors.warningRed },
    stepper: { flexDirection: 'row', gap: 8 },
    stepButton: {
      width: 36,
      height: 36,
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: radii.md,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: colors.background
    },
    stepText: { fontSize: 18, color: colors.textPrimary },
    logout: {
      borderWidth: 1,
      borderColor: colors.warningRed,
      borderRadius: radii.md,
      alignItems: 'center',
      paddingVertical: 12,
      marginTop: spacing.sm
    },
    logoutText: { color: colors.warningRed, fontWeight: '600', fontSize: 15 }
  })