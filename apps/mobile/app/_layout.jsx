import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ActivityIndicator,
  AppState,
  Pressable,
  StyleSheet,
  Text,
  View
} from 'react-native'
import { Stack, useRouter, useSegments } from 'expo-router'
import { StatusBar } from 'expo-status-bar'
import { GestureHandlerRootView } from 'react-native-gesture-handler'
import * as LocalAuthentication from 'expo-local-authentication'
import * as Notifications from 'expo-notifications'
import { useAuthStore, isBiometricEnabled } from '../store/auth.js'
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
function BiometricLock({ styles, onUnlocked, onUsePassword }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const promptedRef = useRef(false)

  const unlock = useCallback(async () => {
    setBusy(true)
    setError('')
    try {
      const result = await LocalAuthentication.authenticateAsync({
        promptMessage: 'Unlock PRIME',
        cancelLabel: 'Cancel',
        disableDeviceFallback: true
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

  return (
    <View style={styles.lockOverlay}>
      <View style={styles.lockCard}>
        <Text style={styles.lockIcon}>🔒</Text>
        <Text style={styles.lockTitle}>PRIME is locked</Text>
        <Text style={styles.lockBody}>Confirm your fingerprint or face to continue.</Text>
        {error ? <Text style={styles.lockError}>{error}</Text> : null}
        <Pressable style={styles.lockButton} onPress={unlock} disabled={busy}>
          <Text style={styles.lockButtonText}>{busy ? 'Checking...' : 'Unlock'}</Text>
        </Pressable>
        <Pressable style={styles.lockSecondary} onPress={onUsePassword}>
          <Text style={styles.lockSecondaryText}>Use password</Text>
        </Pressable>
      </View>
    </View>
  )
}

export default function RootLayout() {
  const { hasSession, loading, restore, sessionExpired } = useAuthStore()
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
        const enabled = await isBiometricEnabled()
        if (!active) return
        if (restored && enabled) setLocked(true)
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
    loadSettings().catch(setDbError)
  }, [hasSession])

  // 6.1.1: daily report for the previous day is generated on every foreground.
  useEffect(() => {
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active' && hasSession && !dbError && !locked) generatePreviousDayReport()
    })
    return () => sub.remove()
  }, [hasSession, dbError, locked])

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

  const handleUnlocked = useCallback(() => setLocked(false), [])

  const handleUsePassword = useCallback(async () => {
    setLocked(false)
    await sessionExpired()
  }, [sessionExpired])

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
            onUnlocked={handleUnlocked}
            onUsePassword={handleUsePassword}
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
