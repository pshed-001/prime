import { create } from 'zustand'
import { getDb } from '../lib/database.js'
import { apiClient } from '../lib/api.js'
import { enqueueOperation } from '../lib/queue.js'
import { getCurrentUserId } from '../lib/session.js'
import { getRate } from '../lib/exchange-rates.js'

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

// The API recomputes every amountBase/valueBase when the base currency changes
// (design doc 19.3). Do the same locally, otherwise the dashboard keeps showing
// values in the old base until the next sync overwrites them - which looks like
// the user's balance being reverted.
async function recomputeLocalAmounts(db, userId, baseCurrency) {
  const rates = new Map()
  const rateFor = async (currency) => {
    if (currency === baseCurrency) return { rate: 1, estimated: false }
    if (!rates.has(currency)) rates.set(currency, await getRate({ from: currency, to: baseCurrency }))
    return rates.get(currency)
  }

  const expenses = await db.getAllAsync(
    'SELECT id, amount, currency FROM expenses WHERE user_id = ? AND deleted_at IS NULL',
    userId
  )
  for (const row of expenses) {
    const { rate, estimated } = await rateFor(row.currency)
    await db.runAsync(
      `UPDATE expenses
       SET amount_base = ?, exchange_rate = ?, rate_is_est = ?, updated_at = datetime('now')
       WHERE id = ?`,
      Number(row.amount) * rate,
      rate,
      estimated ? 1 : 0,
      row.id
    )
  }

  const assets = await db.getAllAsync(
    'SELECT id, value, currency FROM assets WHERE user_id = ? AND deleted_at IS NULL',
    userId
  )
  for (const row of assets) {
    const { rate, estimated } = await rateFor(row.currency)
    await db.runAsync(
      `UPDATE assets
       SET value_base = ?, exchange_rate = ?, rate_is_est = ?, updated_at = datetime('now')
       WHERE id = ?`,
      Number(row.value) * rate,
      rate,
      estimated ? 1 : 0,
      row.id
    )
  }
}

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

  // Recompute the stored base values after the base currency changes so the
  // dashboard matches what the API will return on the next sync.
  async refreshAmountsForBase(baseCurrency) {
    try {
      const db = await getDb()
      const userId = await getCurrentUserId()
      await recomputeLocalAmounts(db, userId, baseCurrency)
      const [{ useExpensesStore }, { useAssetsStore }] = await Promise.all([
        import('./expenses.js'),
        import('./assets.js')
      ])
      await Promise.all([
        useExpensesStore.getState().load(),
        useAssetsStore.getState().load()
      ])
    } catch {
      // Best effort - the next successful sync reconciles any values we missed.
    }
  },

  // Applied once after login/restore. The API is the source of truth for an
  // account's preferences, but a queued offline change must win.
  async applyServerSettings(serverSettings) {
    if (!serverSettings) return
    const db = await getDb()
    const userId = await getCurrentUserId()
    const pending = await db.getFirstAsync(
      `SELECT id FROM sync_queue
       WHERE user_id = ? AND table_name = 'user_settings'
         AND synced = 0 AND dead_lettered = 0`,
      userId
    )
    if (pending) return

    const current = get()
    const next = { ...current }
    let baseChanged = false
    for (const key of ['timezone', 'baseCurrency', 'dailyBudget', 'theme']) {
      const value = serverSettings[key]
      if (value === undefined || value === null || value === current[key]) continue
      if (key === 'baseCurrency') baseChanged = true
      next[key] = value
    }
    if (
      next.timezone === current.timezone &&
      next.baseCurrency === current.baseCurrency &&
      next.dailyBudget === current.dailyBudget &&
      next.theme === current.theme
    ) {
      return
    }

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
    if (baseChanged) await get().refreshAmountsForBase(next.baseCurrency)
  },

  async update(partial) {
    const current = get()
    const next = { ...current, ...partial }
    const baseChanged =
      partial.baseCurrency !== undefined && partial.baseCurrency !== current.baseCurrency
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

    if (baseChanged) await get().refreshAmountsForBase(next.baseCurrency)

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
