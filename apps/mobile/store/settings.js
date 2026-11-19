import { create } from 'zustand'
import { getDb } from '../lib/database.js'
import { apiClient } from '../lib/api.js'
import { enqueueOperation } from '../lib/queue.js'
import { getCurrentUserId } from '../lib/session.js'

// Defaults are shared by first-run seeding and the post-logout reset so the
// next account never inherits the previous account's preferences.
export const DEFAULT_SETTINGS = Object.freeze({
  timezone: 'Africa/Lagos',
  baseCurrency: 'NGN',
  dailyBudget: 50000,
  theme: 'system'
})

const UPSERT_SETTINGS = `
  INSERT INTO user_settings (id, user_id, timezone, base_currency, daily_budget, theme)
  VALUES (?, ?, ?, ?, ?, ?)
  ON CONFLICT(user_id) DO UPDATE SET
    timezone = excluded.timezone,
    base_currency = excluded.base_currency,
    daily_budget = excluded.daily_budget,
    theme = excluded.theme,
    updated_at = datetime('now')
`

export const useSettingsStore = create((set, get) => ({
  ...DEFAULT_SETTINGS,
  loaded: false,

  async load() {
    const db = await getDb()
    const userId = await getCurrentUserId()
    let row = await db.getFirstAsync('SELECT * FROM user_settings WHERE user_id = ?', userId)
    if (!row) {
      // Legacy rows were keyed by the pre-auth placeholder; adopt them once.
      row = await db.getFirstAsync('SELECT * FROM user_settings LIMIT 1')
      if (row && row.user_id !== userId) {
        await db.runAsync('UPDATE user_settings SET user_id = ? WHERE id = ?', userId, row.id)
      }
    }
    if (row) {
      set({
        timezone: row.timezone ?? DEFAULT_SETTINGS.timezone,
        baseCurrency: row.base_currency ?? DEFAULT_SETTINGS.baseCurrency,
        dailyBudget: row.daily_budget ?? DEFAULT_SETTINGS.dailyBudget,
        theme: row.theme ?? DEFAULT_SETTINGS.theme
      })
    } else {
      const current = get()
      await db.runAsync(
        UPSERT_SETTINGS,
        'local-settings',
        userId,
        current.timezone,
        current.baseCurrency,
        current.dailyBudget,
        current.theme
      )
    }
    set({ loaded: true })
  },

  async update(partial) {
    const current = get()
    const next = { ...current, ...partial }
    const db = await getDb()
    const userId = await getCurrentUserId()
    await db.runAsync(
      UPSERT_SETTINGS,
      'local-settings',
      userId,
      next.timezone,
      next.baseCurrency,
      next.dailyBudget,
      next.theme
    )
    set(next)

    // Best-effort server sync (PATCH /api/auth/settings). If offline, the
    // change is queued and replayed by the sync engine when connectivity returns.
    const payload = {}
    if (partial.timezone !== undefined) payload.timezone = partial.timezone
    if (partial.baseCurrency !== undefined) payload.baseCurrency = partial.baseCurrency
    if (partial.dailyBudget !== undefined) payload.dailyBudget = partial.dailyBudget
    if (partial.theme !== undefined) payload.theme = partial.theme
    if (Object.keys(payload).length === 0) return
    try {
      await apiClient.patch('/auth/settings', payload)
    } catch {
      await enqueueOperation({
        tableName: 'user_settings',
        recordId: userId,
        operation: 'SETTINGS_PATCH',
        payload,
        clientVersion: 1
      })
    }
  },

  async reset() {
    const db = await getDb()
    const userId = await getCurrentUserId()
    await db.runAsync('DELETE FROM user_settings')
    await db.runAsync(
      UPSERT_SETTINGS,
      'local-settings',
      userId,
      DEFAULT_SETTINGS.timezone,
      DEFAULT_SETTINGS.baseCurrency,
      DEFAULT_SETTINGS.dailyBudget,
      DEFAULT_SETTINGS.theme
    )
    set({ ...DEFAULT_SETTINGS, loaded: true })
  }
}))
