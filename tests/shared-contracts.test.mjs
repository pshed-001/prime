import test from 'node:test'
import assert from 'node:assert/strict'
import {
  createTaskSchema,
  updateTaskSchema,
  createExpenseSchema,
  updateExpenseSchema,
  PUBLIC_ENDPOINTS,
  SOURCES,
  SYNC_BATCH_SIZE
} from '@prime/shared'

const UUID = '01900000-0000-7000-8000-000000000001'
const ISO = '2026-06-17T09:30:00.000Z'

test('task create schema applies defaults and rejects bad ids/titles', () => {
  const parsed = createTaskSchema.safeParse({ id: UUID, title: 'Buy groceries' })
  assert.equal(parsed.success, true)
  assert.equal(parsed.data.priority, 'MEDIUM')
  assert.equal(parsed.data.status, 'PENDING')
  assert.equal(parsed.data.source, 'MANUAL')

  assert.equal(createTaskSchema.safeParse({ id: 'not-a-uuid', title: 'x' }).success, false)
  assert.equal(createTaskSchema.safeParse({ id: UUID, title: '  ' }).success, false)
})

test('task update schema requires at least one field but allows clearing description', () => {
  assert.equal(updateTaskSchema.safeParse({}).success, false)
  assert.equal(updateTaskSchema.safeParse({ description: null }).success, true)
  assert.equal(updateTaskSchema.safeParse({ priority: 'HIGH' }).success, true)
})

test('expense schemas validate money, category and type', () => {
  const valid = {
    id: UUID,
    amount: 12500.5,
    currency: 'NGN',
    type: 'EXPENSE',
    category: 'Food and Dining',
    date: ISO
  }
  assert.equal(createExpenseSchema.safeParse(valid).success, true)
  assert.equal(createExpenseSchema.safeParse({ ...valid, amount: -1 }).success, false)
  assert.equal(createExpenseSchema.safeParse({ ...valid, type: 'GIFT' }).success, false)
  assert.equal(createExpenseSchema.safeParse({ ...valid, category: '' }).success, false)
  assert.equal(updateExpenseSchema.safeParse({}).success, false)
  assert.equal(updateExpenseSchema.safeParse({ amount: 100 }).success, true)
})

test('public endpoints and sync limits stay explicit and stable', () => {
  assert.ok(PUBLIC_ENDPOINTS.includes('/api/auth/register'))
  assert.ok(PUBLIC_ENDPOINTS.includes('/api/auth/verify-email'))
  assert.ok(!PUBLIC_ENDPOINTS.includes('/api/tasks'))
  assert.equal(SYNC_BATCH_SIZE, 50)
  // Legacy rows may still carry source='AI'; keep the enum value for them.
  assert.ok(SOURCES.includes('MANUAL'))
  assert.ok(SOURCES.includes('IMPORTED'))
})
