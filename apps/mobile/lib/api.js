// API client with JWT attachment, transparent refresh, and a fail-closed
// transport-security guard (blueprint 9.1 / 9.3).
import axios from 'axios'
import * as SecureStore from 'expo-secure-store'
import { getDeviceFingerprint } from './device.js'
import { assertSecureEndpoint } from './network-security.js'

const SECURE_STORE_OPTIONS = {
  keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY
}

const BASE_URL = process.env.EXPO_PUBLIC_API_URL ?? 'http://localhost:3000/api'
const REFRESH_TIMEOUT_MS = 8000

// React Native's fetch/axios stack cannot inspect server certificates from JS,
// so TLS is verified by the OS. Certificate/public-key pinning is NOT
// implemented here; it would require a native module (react-native-ssl-pinning)
// and a native rebuild. Do not add a JS "pin list" that implies otherwise.
//
// Fail closed in production builds: refuse a clear-text external API endpoint
// at module load. LOCAL / emulator http aliases stay available for debug
// builds running against a machine-local API.
const isProductionBuild = typeof __DEV__ === 'undefined' ? true : !__DEV__
if (isProductionBuild) {
  const check = assertSecureEndpoint(BASE_URL, { production: true })
  if (!check.ok) {
    throw new Error(`[api] refusing to start: ${check.reason}`)
  }
}

export const apiClient = axios.create({
  baseURL: BASE_URL,
  timeout: 30000,
  headers: { 'Content-Type': 'application/json' }
})

// Attach JWT + device fingerprint to every request.
apiClient.interceptors.request.use(async (config) => {
  const token = await SecureStore.getItemAsync('prime_access_token', SECURE_STORE_OPTIONS)
  if (token) config.headers.Authorization = `Bearer ${token}`
  config.headers['X-Device-ID'] = await getDeviceFingerprint()
  return config
})

let refreshing = null

// Public auth endpoints return 403/401 for business reasons (e.g.
// EMAIL_NOT_VERIFIED, bad credentials) and must not trigger session teardown.
const PUBLIC_AUTH_PATHS = new Set([
  '/auth/login',
  '/auth/register',
  '/auth/verify-email',
  '/auth/reset-password',
  '/auth/refresh'
])

function isPublicAuthRequest(config) {
  const url = config?.url ?? ''
  for (const path of PUBLIC_AUTH_PATHS) {
    if (url === path || url.startsWith(`${path}?`)) return true
  }
  return false
}

// Handle 401 transparently with a single in-flight refresh; a 403 on an
// authenticated request means the session is no longer valid. `_retry` is the
// re-entry guard for both paths.
apiClient.interceptors.response.use(
  (response) => response,
  async (error) => {
    const original = error.config
    if (!original || original._retry) return Promise.reject(error)

    if (error.response?.status === 403 && !isPublicAuthRequest(original)) {
      original._retry = true
      const { useAuthStore } = await import('../store/auth.js')
      useAuthStore.getState().sessionExpired()
      return Promise.reject(error)
    }

    if (error.response?.status !== 401) return Promise.reject(error)
    original._retry = true

    if (!refreshing) {
      refreshing = (async () => {
        const refreshToken = await SecureStore.getItemAsync(
          'prime_refresh_token',
          SECURE_STORE_OPTIONS
        )
        if (!refreshToken) throw new Error('no refresh token')
        // Raw axios call: the response interceptor must not re-enter here.
        const res = await axios.post(
          `${BASE_URL}/auth/refresh`,
          {},
          {
            headers: { Authorization: `Bearer ${refreshToken}` },
            timeout: REFRESH_TIMEOUT_MS
          }
        )
        const { accessToken, refreshToken: newRefresh } = res.data.data
        await SecureStore.setItemAsync('prime_access_token', accessToken, SECURE_STORE_OPTIONS)
        await SecureStore.setItemAsync('prime_refresh_token', newRefresh, SECURE_STORE_OPTIONS)
        return accessToken
      })().finally(() => {
        refreshing = null
      })
    }

    try {
      const accessToken = await refreshing
      original.headers.Authorization = `Bearer ${accessToken}`
      return apiClient(original)
    } catch (refreshError) {
      const { useAuthStore } = await import('../store/auth.js')
      useAuthStore.getState().sessionExpired()
      return Promise.reject(refreshError)
    }
  }
)

export { BASE_URL }

// Unwrap the standard envelope { success, data, error, code }.
export function unwrap(response) {
  const body = response.data
  return body.data
}
