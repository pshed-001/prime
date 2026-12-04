import test from 'node:test'
import assert from 'node:assert/strict'
import { ASSET_CATEGORIES, SUPPORTED_CURRENCIES, syncBatchSchema } from '@prime/shared'
import { ASSET_CATEGORY_DICT, currencyList } from '../apps/mobile/constants/categories.js'
import { normalizeSyncPayload, toLocalDateTime } from '../apps/mobile/utils/format.js'

const UUID = '01900000-0000-7000-8000-000000000001'

test('mobile asset categories and currencies match the API contract', () => {
  for (const category of Object.keys(ASSET_CATEGORY_DICT)) {
    assert.ok(ASSET_CATEGORIES.includes(category), `unknown asset category ${category}`)
  }
  for (const code of currencyList) {
    assert.ok(SUPPORTED_CURRENCIES.includes(code), `unknown currency ${code}`)
  }
})

test('asset operations from every UI category validate after normalization', () => {
  for (const category of Object.keys(ASSET_CATEGORY_DICT)) {
    const payload = normalizeSyncPayload(
      {
        id: UUID,
        name: 'Test asset',
        category,
        value: 12500,
        currency: 'NGN',
        note: null,
        acquiredAt: '2026-11-24T10:00:00+01:00',
        source: 'MANUAL'
      },
      'assets'
    )
    const parsed = syncBatchSchema.safeParse({
      operations: [
        {
          idempotencyKey: UUID,
          operation: 'CREATE',
          tableName: 'assets',
          recordId: UUID,
          clientVersion: 1,
          payload
        }
      ]
    })
    assert.equal(
      parsed.success,
      true,
      `${category}: ${JSON.stringify(parsed.error?.issues ?? [])}`
    )
    assert.equal(parsed.data.operations[0].payload.acquiredAt, '2026-11-24T09:00:00.000Z')
  }
})

test('default task and expense payloads from the UI validate', () => {
  const cases = [
    {
      tableName: 'tasks',
      payload: {
        title: 'Buy groceries',
        description: null,
        priority: 'MEDIUM',
        status: 'PENDING',
        dueDate: null,
        source: 'MANUAL'
      }
    },
    {
      tableName: 'expenses',
      payload: {
        amount: 12500,
        currency: 'NGN',
        type: 'EXPENSE',
        category: 'FOOD_AND_DRINKS',
        note: null,
        date: toLocalDateTime('2026-11-24', '09:30:00'),
        source: 'MANUAL'
      }
    }
  ]
  for (const { tableName, payload } of cases) {
    const parsed = syncBatchSchema.safeParse({
      operations: [
        {
          idempotencyKey: UUID,
          operation: 'CREATE',
          tableName,
          recordId: UUID,
          clientVersion: 1,
          payload: normalizeSyncPayload(payload, tableName)
        }
      ]
    })
    assert.equal(parsed.success, true, `${tableName}: ${JSON.stringify(parsed.error?.issues ?? [])}`)
  }
})

test('legacy asset categories are repaired without touching other tables', () => {
  const aliases = {
    CASH: 'BANK_ACCOUNT',
    CRYPTO: 'INVESTMENT',
    REAL_ESTATE: 'PROPERTY',
    RECEIVABLE: 'OTHER'
  }
  for (const [legacy, current] of Object.entries(aliases)) {
    assert.equal(normalizeSyncPayload({ category: legacy }, 'assets').category, current)
    assert.equal(normalizeSyncPayload({ category: legacy }, 'expenses').category, legacy)
  }
})
