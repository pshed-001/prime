// Authenticated-user identity for on-device writes. Kept dependency-free
// (apart from SecureStore) so the auth store, queue, repository and reports can
// all use it without circular imports.
import * as SecureStore from 'expo-secure-store'

const SECURE_STORE_OPTIONS = {
  keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY
}

const USER_ID_KEY = 'prime_current_user_id'

// Used only until authentication succeeds. Rows written before login belong to
// no account and are wiped by the auth store on login/register/logout.
export const PLACEHOLDER_USER_ID = 'local-user'

let cached = null

export async function getCurrentUserId() {
  if (cached) return cached
  const stored = await SecureStore.getItemAsync(USER_ID_KEY, SECURE_STORE_OPTIONS)
  if (stored) {
    cached = stored
    return stored
  }
  return PLACEHOLDER_USER_ID
}

export async function setCurrentUserId(userId) {
  if (!userId) {
    cached = null
    await SecureStore.deleteItemAsync(USER_ID_KEY, SECURE_STORE_OPTIONS)
    return
  }
  cached = userId
  await SecureStore.setItemAsync(USER_ID_KEY, userId, SECURE_STORE_OPTIONS)
}
