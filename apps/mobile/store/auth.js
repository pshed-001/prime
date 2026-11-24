import { create } from 'zustand'
import axios from 'axios'
import * as SecureStore from 'expo-secure-store'
import { apiClient, unwrap, BASE_URL } from '../lib/api.js'
import { setCurrentUserId } from '../lib/session.js'

const SECURE_STORE_OPTIONS = {
  keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY
}

const LEGACY_BIOMETRIC_KEY = 'prime_biometric_enabled'
// SecureStore keys allow only alphanumerics, '.', '-' and '_' - no colons.
const BIOMETRIC_KEY_PREFIX = 'prime_biometric_'

// 'launch' locks on every cold start; timed modes re-lock when the app returns
// to the foreground after the interval. Password fallback also satisfies the
// interval, so choosing "Use password" does not trap the user in a lock loop.
export const BIOMETRIC_FREQUENCY_MS = {
  launch: 0,
  '15m': 15 * 60 * 1000,
  '1h': 60 * 60 * 1000
}
export const BIOMETRIC_FREQUENCIES = Object.keys(BIOMETRIC_FREQUENCY_MS)

const biometricKey = (userId) =>
  `${BIOMETRIC_KEY_PREFIX}${String(userId).replace(/[^a-zA-Z0-9._-]/g, '_')}`

function emptyConfig(userId) {
  return { userId, enabled: false, frequency: 'launch', lastUnlockAt: null }
}

function decodeConfig(raw, userId) {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw)
    if (parsed?.userId !== userId) return null
    return {
      userId,
      enabled: parsed.enabled === true,
      frequency: BIOMETRIC_FREQUENCY_MS[parsed.frequency] ? parsed.frequency : 'launch',
      lastUnlockAt: typeof parsed.lastUnlockAt === 'number' ? parsed.lastUnlockAt : null
    }
  } catch {
    return null
  }
}

export async function getBiometricConfig(userId) {
  if (!userId) return null
  const raw = await SecureStore.getItemAsync(biometricKey(userId), SECURE_STORE_OPTIONS)
  const config = decodeConfig(raw, userId)
  if (config) return config

  // One-time migration of the old device-global opt-in to the signed-in user.
  const legacy = await SecureStore.getItemAsync(LEGACY_BIOMETRIC_KEY, SECURE_STORE_OPTIONS)
  if (legacy === '1') {
    await SecureStore.deleteItemAsync(LEGACY_BIOMETRIC_KEY, SECURE_STORE_OPTIONS)
    const migrated = { ...emptyConfig(userId), enabled: true }
    await SecureStore.setItemAsync(biometricKey(userId), JSON.stringify(migrated), SECURE_STORE_OPTIONS)
    return migrated
  }
  return emptyConfig(userId)
}

export async function setBiometricConfig(userId, patch) {
  if (!userId) return null
  const current = (await getBiometricConfig(userId)) ?? emptyConfig(userId)
  const next = { ...current, ...patch, userId }
  await SecureStore.setItemAsync(biometricKey(userId), JSON.stringify(next), SECURE_STORE_OPTIONS)
  return next
}

export async function markBiometricUnlock(userId) {
  if (!userId) return null
  return setBiometricConfig(userId, { lastUnlockAt: Date.now() })
}

export function biometricUnlockRequired(config, now = Date.now()) {
  if (!config?.enabled || !config.userId) return false
  if (config.frequency === 'launch') return true
  const interval = BIOMETRIC_FREQUENCY_MS[config.frequency]
  if (!interval) return true
  return !config.lastUnlockAt || now - config.lastUnlockAt >= interval
}

// Backwards-compatible helper; callers that need frequency should use
// getBiometricConfig() directly.
export async function isBiometricEnabled(userId) {
  const config = await getBiometricConfig(userId)
  return !!config?.enabled
}

// Wipe device data so a later login on the same device never leaks the
// previous user's records (logout completeness). Also called at the start of
// login/register (H1) so a stale session cannot contaminate a new account.
// Per-user biometric preferences are deliberately preserved: a password
// fallback or a token expiry must not silently disable them.
async function clearLocalSession() {
  await SecureStore.deleteItemAsync('prime_access_token', SECURE_STORE_OPTIONS)
  await SecureStore.deleteItemAsync('prime_refresh_token', SECURE_STORE_OPTIONS)
  await SecureStore.deleteItemAsync(LEGACY_BIOMETRIC_KEY, SECURE_STORE_OPTIONS)
  await setCurrentUserId(null)

  const { clearDatabase } = await import('../lib/database.js')
  await clearDatabase()
  const { useExpensesStore } = await import('./expenses.js')
  const { useAssetsStore } = await import('./assets.js')
  const { useTasksStore } = await import('./tasks.js')
  const { useSettingsStore } = await import('./settings.js')
  useExpensesStore.setState({ expenses: [], loaded: false })
  useAssetsStore.setState({ assets: [], loaded: false })
  useTasksStore.setState({ tasks: [], loaded: false })
  await useSettingsStore.getState().reset()
}

export const useAuthStore = create((set) => ({
  user: null,
  hasSession: false,
  loading: true,

  async restore() {
    const token = await SecureStore.getItemAsync('prime_access_token', SECURE_STORE_OPTIONS)
    if (!token) {
      set({ hasSession: false, loading: false })
      return false
    }
    try {
      const res = await apiClient.get('/auth/me')
      const user = unwrap(res)
      await setCurrentUserId(user?.id ?? null)
      set({ user, hasSession: true, loading: false })
      return true
    } catch (err) {
      // Only drop local data when the token is genuinely rejected (not on a
      // transient offline blip - the app is offline-first). Business 403s such
      // as EMAIL_NOT_VERIFIED keep the offline queue intact.
      const status = err?.response?.status
      const code = err?.response?.data?.code
      if (status === 401 || (status === 403 && code !== 'EMAIL_NOT_VERIFIED' && code !== 'MFA_REQUIRED')) {
        await clearLocalSession()
      }
      set({ hasSession: false, loading: false })
      return false
    }
  },

  async login(email, password) {
    // A transient session expiry must not destroy offline work when the same
    // account signs back in. A genuinely different account still gets a clean
    // device state so its data cannot be mixed with the previous user's.
    const previousUserId = useAuthStore.getState().user?.id ?? null
    const res = await apiClient.post('/auth/login', { email, password })
    const { accessToken, refreshToken, user } = res.data.data
    if (!previousUserId || user?.id !== previousUserId) await clearLocalSession()
    await SecureStore.setItemAsync('prime_access_token', accessToken, SECURE_STORE_OPTIONS)
    await SecureStore.setItemAsync('prime_refresh_token', refreshToken, SECURE_STORE_OPTIONS)
    await setCurrentUserId(user?.id ?? null)
    set({ user, hasSession: true, loading: false })
    return user
  },

  async register(payload) {
    // Contract (shared registerSchema): email, password, confirmPassword,
    // timezone, baseCurrency, privacyAccepted.
    await clearLocalSession()
    const res = await apiClient.post('/auth/register', payload)
    return res.data.data
  },

  async verifyEmail(token) {
    const res = await apiClient.get('/auth/verify-email', { params: { token } })
    return res.data.data
  },

  async resetPassword(token, newPassword) {
    await apiClient.post('/auth/reset-password', { token, newPassword })
  },

  async logout() {
    // Revoke the token family server-side first (best effort). Uses a raw
    // axios call so the refresh interceptor can't re-enter and recurse.
    try {
      const token = await SecureStore.getItemAsync('prime_access_token', SECURE_STORE_OPTIONS)
      if (token) {
        await axios.post(
          `${BASE_URL}/auth/logout`,
          {},
          {
            headers: { Authorization: `Bearer ${token}` },
            timeout: 8000
          }
        )
      }
    } catch {
      // Offline or expired token - local sign-out still proceeds.
    }
    await clearLocalSession()
    set({ user: null, hasSession: false })
  },

  // Verify a password without tearing down local data. Used by the biometric
  // lock's "Use password" path so pending changes and reports survive.
  async reauthenticate(email, password, expectedUserId = null) {
    const res = await apiClient.post('/auth/login', { email, password })
    const { accessToken, refreshToken, user } = res.data.data
    if (expectedUserId && user?.id !== expectedUserId) {
      throw new Error('These credentials belong to a different account.')
    }
    await SecureStore.setItemAsync('prime_access_token', accessToken, SECURE_STORE_OPTIONS)
    await SecureStore.setItemAsync('prime_refresh_token', refreshToken, SECURE_STORE_OPTIONS)
    await setCurrentUserId(user?.id ?? null)
    set({ user, hasSession: true, loading: false })
    return user
  },

  // Called by the API client when a refresh fails or a session is forbidden;
  // the token is already dead so there is nothing to revoke server-side.
  // Preserve offline data by default so a transient auth error cannot wipe
  // pending changes; explicit sign-out still calls clearLocalSession().
  async sessionExpired({ preserveLocalData = true } = {}) {
    if (preserveLocalData) {
      await SecureStore.deleteItemAsync('prime_access_token', SECURE_STORE_OPTIONS)
      await SecureStore.deleteItemAsync('prime_refresh_token', SECURE_STORE_OPTIONS)
      await SecureStore.deleteItemAsync(LEGACY_BIOMETRIC_KEY, SECURE_STORE_OPTIONS)
      await setCurrentUserId(null)
      const stores = await Promise.all([
        import('./expenses.js'),
        import('./assets.js'),
        import('./tasks.js')
      ])
      stores[0].useExpensesStore.setState({ expenses: [], loaded: false })
      stores[1].useAssetsStore.setState({ assets: [], loaded: false })
      stores[2].useTasksStore.setState({ tasks: [], loaded: false })
    } else {
      await clearLocalSession()
    }
    // Keep `user` so login() can recognise a same-account re-authentication and
    // preserve its offline queue. hasSession drives the routing decision.
    set({ hasSession: false })
  }
}))
