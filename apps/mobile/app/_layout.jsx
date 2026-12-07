import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ActivityIndicator,
  AppState,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View
} from 'react-native'
import { Stack, useRouter, useSegments } from 'expo-router'
import { StatusBar } from 'expo-status-bar'
import { GestureHandlerRootView } from 'react-native-gesture-handler'
import * as LocalAuthentication from 'expo-local-authentication'
import * as Notifications from 'expo-notifications'
import {
  useAuthStore,
  getBiometricConfig,
  biometricUnlockRequired,
  markBiometricUnlock
} from '../store/auth.js'
import { useSettingsStore } from '../store/settings.js'
import { useSyncStore } from '../store/sync.js'
import { startAutoSync, stopAutoSync } from '../lib/sync.js'
import { registerMidnightTask, generatePreviousDayReport } from '../lib/midnight.js'
import { radii, spacing, useTheme, useIsDark } from '../constants/theme.js'

Notifications.setNotificationHandler({
  handleNotification: async () => ({
    shouldShowBanner: true,
    shouldShowList: true,
    shouldPlaySound: false,
    shouldSetBadge: false
  })
})

// Route-independent lock: rendered above the navigator, so a cold launch with
// a restored session cannot bypass biometrics via a deep link or route segment.
// Password fallback verifies credentials in place; it never wipes local data.
function BiometricLock({ styles, email, onUnlocked, onPasswordLogin }) {
  const colors = useTheme()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [passwordEmail, setPasswordEmail] = useState(email)
  const [password, setPassword] = useState('')
  const promptedRef = useRef(false)

  const unlock = useCallback(async () => {
    setBusy(true)
    setError('')
    try {
      const result = await LocalAuthentication.authenticateAsync({
        promptMessage: 'Unlock PRIME',
        cancelLabel: 'Cancel',
        disableDeviceFallback: false
      })
      if (result.success) onUnlocked()
      else setError('Biometric authentication was cancelled. Use your password instead.')
    } catch {
      setError('Biometric authentication is unavailable. Use your password instead.')
    } finally {
      setBusy(false)
    }
  }, [onUnlocked])

  useEffect(() => {
    if (promptedRef.current) return
    promptedRef.current = true
    unlock()
  }, [unlock])

  async function submitPassword() {
    setBusy(true)
    setError('')
    try {
      await onPasswordLogin(passwordEmail.trim(), password)
    } catch (err) {
      setError(err?.response?.data?.error ?? err?.message ?? 'Sign-in failed.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <View style={styles.lockOverlay}>
      <View style={styles.lockCard}>
        <Text style={styles.lockIcon}>🔒</Text>
        <Text style={styles.lockTitle}>PRIME is locked</Text>
        {showPassword ? (
          <>
            <Text style={styles.lockBody}>Sign in with your password to continue.</Text>
            <TextInput
              style={styles.lockInput}
              value={passwordEmail}
              onChangeText={setPasswordEmail}
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="email-address"
              placeholder="Email"
              placeholderTextColor={colors.textSecondary}
            />
            <TextInput
              style={styles.lockInput}
              value={password}
              onChangeText={setPassword}
              secureTextEntry
              placeholder="Password"
              placeholderTextColor={colors.textSecondary}
              onSubmitEditing={submitPassword}
            />
            {error ? <Text style={styles.lockError}>{error}</Text> : null}
            <Pressable style={styles.lockButton} onPress={submitPassword} disabled={busy}>
              <Text style={styles.lockButtonText}>{busy ? 'Checking...' : 'Sign in'}</Text>
            </Pressable>
            <Pressable style={styles.lockSecondary} onPress={() => setShowPassword(false)}>
              <Text style={styles.lockSecondaryText}>Back to biometrics</Text>
            </Pressable>
          </>
        ) : (
          <>
            <Text style={styles.lockBody}>Confirm your fingerprint or face to continue.</Text>
            {error ? <Text style={styles.lockError}>{error}</Text> : null}
            <Pressable style={styles.lockButton} onPress={unlock} disabled={busy}>
              <Text style={styles.lockButtonText}>{busy ? 'Checking...' : 'Unlock'}</Text>
            </Pressable>
            <Pressable style={styles.lockSecondary} onPress={() => setShowPassword(true)}>
              <Text style={styles.lockSecondaryText}>Use password</Text>
            </Pressable>
          </>
        )}
      </View>
    </View>
  )
}

export default function RootLayout() {
  const { hasSession, loading, restore, reauthenticate, user } = useAuthStore()
  const loadSettings = useSettingsStore((s) => s.load)
  const refreshCounts = useSyncStore((s) => s.refreshCounts)
  const segments = useSegments()
  const router = useRouter()
  const colors = useTheme()
  const isDark = useIsDark()
  const styles = useMemo(() => createStyles(colors), [colors])

  const [locked, setLocked] = useState(false)
  const [dbError, setDbError] = useState(null)

  useEffect(() => {
    let active = true
    ;(async () => {
      try {
        const restored = await restore()
        if (!active) return
        if (restored) {
          const config = await getBiometricConfig(useAuthStore.getState().user?.id)
          if (biometricUnlockRequired(config)) setLocked(true)
        }
      } catch (err) {
        useAuthStore.setState({ loading: false })
        if (active) setDbError(err)
      }
      try {
        await loadSettings()
        await refreshCounts()
        await registerMidnightTask()
      } catch (err) {
        if (active) setDbError(err)
      }
    })()
    return () => {
      active = false
    }
  }, [])

  // Reload preferences for the newly authenticated user; a restored session
  // keeps the lock engaged until biometrics succeed.
  useEffect(() => {
    if (!hasSession) {
      setLocked(false)
      return
    }
    // Local preferences first, then reconcile them with the account's saved
    // preferences (the local DB starts from defaults on a fresh login).
    ;(async () => {
      await loadSettings()
      const serverSettings = useAuthStore.getState().user?.settings
      if (serverSettings) {
        await useSettingsStore.getState().applyServerSettings(serverSettings)
      }
    })().catch(setDbError)
  }, [hasSession, loadSettings])

  // 6.1.1: daily report for the previous day is generated on every foreground.
  // Timed biometric modes also re-lock when the app returns after the interval.
  useEffect(() => {
    const sub = AppState.addEventListener('change', async (state) => {
      if (state !== 'active' || !hasSession || dbError) return
      generatePreviousDayReport()
      const config = await getBiometricConfig(useAuthStore.getState().user?.id)
      if (biometricUnlockRequired(config)) setLocked(true)
    })
    return () => sub.remove()
  }, [hasSession, dbError])

  useEffect(() => {
    if (hasSession && !dbError && !locked) startAutoSync()
    else stopAutoSync()
    return () => stopAutoSync()
  }, [hasSession, dbError, locked])

  useEffect(() => {
    if (loading || locked) return
    const inAuthGroup = segments[0] === '(auth)'
    if (!hasSession && !inAuthGroup) router.replace('/(auth)/login')
    else if (hasSession && inAuthGroup) {
      // Layout owns post-authentication routing; screens never redirect here.
      router.replace('/(tabs)')
    }
  }, [hasSession, loading, locked, segments])

  // M10: report notifications deep-link to the Reports tab, with cleanup.
  useEffect(() => {
    const sub = Notifications.addNotificationResponseReceivedListener(() => {
      router.push('/(tabs)/reports')
    })
    return () => sub.remove()
  }, [router])

  const handleUnlocked = useCallback(async () => {
    await markBiometricUnlock(useAuthStore.getState().user?.id)
    setLocked(false)
  }, [])

  // Password fallback stays on this screen until credentials verify, so the
  // session, pending queue and generated reports are never wiped.
  const handlePasswordLogin = useCallback(
    async (email, password) => {
      const expectedUserId = useAuthStore.getState().user?.id
      await reauthenticate(email, password, expectedUserId)
      await markBiometricUnlock(expectedUserId)
      setLocked(false)
    },
    [reauthenticate]
  )

  async function retryDatabase() {
    setDbError(null)
    try {
      await loadSettings()
      await refreshCounts()
    } catch (err) {
      setDbError(err)
    }
  }

  if (loading) {
    return (
      <View style={styles.center}>
        <ActivityIndicator color={colors.primary} />
      </View>
    )
  }

  if (dbError) {
    return (
      <View style={styles.center}>
        <View style={styles.lockCard}>
          <Text style={styles.lockTitle}>Local data needs attention</Text>
          <Text style={styles.lockBody}>{dbError.message}</Text>
          {dbError.recovery ? <Text style={styles.lockRecovery}>{dbError.recovery}</Text> : null}
          <Pressable style={styles.lockButton} onPress={retryDatabase}>
            <Text style={styles.lockButtonText}>Retry</Text>
          </Pressable>
        </View>
      </View>
    )
  }

  return (
    <GestureHandlerRootView style={styles.flex}>
      <StatusBar style={isDark ? 'light' : 'dark'} />
      <Stack screenOptions={{ headerShown: false }}>
        <Stack.Screen name="(auth)" />
        <Stack.Screen name="(tabs)" />
        <Stack.Screen
          name="sync-status"
          options={{ headerShown: true, title: 'Sync Status', presentation: 'modal' }}
        />
      </Stack>
      {locked ? (
        <View style={StyleSheet.absoluteFill}>
          <BiometricLock
            styles={styles}
            email={user?.email ?? ''}
            onUnlocked={handleUnlocked}
            onPasswordLogin={handlePasswordLogin}
          />
        </View>
      ) : null}
    </GestureHandlerRootView>
  )
}

const createStyles = (colors) =>
  StyleSheet.create({
    flex: { flex: 1, backgroundColor: colors.background },
    center: {
      flex: 1,
      alignItems: 'center',
      justifyContent: 'center',
      padding: spacing.xl,
      backgroundColor: colors.background
    },
    lockOverlay: {
      flex: 1,
      alignItems: 'center',
      justifyContent: 'center',
      padding: spacing.xl,
      backgroundColor: colors.background
    },
    lockCard: {
      width: '100%',
      maxWidth: 360,
      backgroundColor: colors.surface,
      borderColor: colors.border,
      borderWidth: 1,
      borderRadius: radii.lg,
      padding: spacing.xl,
      alignItems: 'center'
    },
    lockIcon: { fontSize: 36 },
    lockTitle: {
      fontSize: 21,
      fontWeight: '700',
      color: colors.textPrimary,
      marginTop: spacing.md,
      textAlign: 'center'
    },
    lockBody: {
      fontSize: 14,
      color: colors.textSecondary,
      textAlign: 'center',
      marginTop: spacing.sm
    },
    lockRecovery: {
      fontSize: 13,
      color: colors.textSecondary,
      textAlign: 'center',
      marginTop: spacing.md
    },
    lockError: {
      fontSize: 13,
      color: colors.warningRed,
      textAlign: 'center',
      marginTop: spacing.md
    },
    lockInput: {
      width: '100%',
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: radii.md,
      paddingHorizontal: 12,
      paddingVertical: 10,
      color: colors.textPrimary,
      backgroundColor: colors.background,
      marginTop: spacing.sm
    },
    lockButton: {
      backgroundColor: colors.primary,
      borderRadius: radii.md,
      paddingVertical: 12,
      paddingHorizontal: 48,
      marginTop: spacing.lg
    },
    lockButtonText: { color: '#ffffff', fontWeight: '700', fontSize: 15 },
    lockSecondary: { marginTop: spacing.md, paddingVertical: 8 },
    lockSecondaryText: { color: colors.textSecondary, fontSize: 14, fontWeight: '600' }
  })
