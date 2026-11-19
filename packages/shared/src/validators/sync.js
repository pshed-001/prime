import { z } from 'zod'
import { SYNC_OPS } from '../constants/index.js'
import { createTaskSchema } from './task.js'
import { createExpenseSchema } from './expense.js'
import { createAssetSchema } from './asset.js'

const opEnum = z.enum(SYNC_OPS)

export const syncOperationNameSchema = opEnum

// Fields the server owns. Clients echo full records back in sync payloads, but
// they must never be able to set identity, ownership, versions or derived money
// columns (H2).
export const SERVER_OWNED_FIELDS = Object.freeze([
  'userId',
  'id',
  'version',
  'deletedAt',
  'syncedAt',
  'createdAt',
  'updatedAt',
  'amountBase',
  'valueBase',
  'exchangeRate',
  'rateIsEstimate'
])

export function stripServerOwnedFields(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value
  const clean = {}
  for (const [key, field] of Object.entries(value)) {
    if (!SERVER_OWNED_FIELDS.includes(key)) clean[key] = field
  }
  return clean
}

const withStrippedPayload = (schema) => z.preprocess(stripServerOwnedFields, schema)

const taskFields = createTaskSchema.omit({ id: true })
const expenseFields = createExpenseSchema.omit({ id: true })
const assetFields = createAssetSchema.omit({ id: true })

export const syncTaskCreateSchema = taskFields.strict()
export const syncTaskUpdateSchema = taskFields
  .partial()
  .strict()
  .refine((d) => Object.keys(d).length > 0, {
    message: 'At least one field must be provided for update'
  })

export const syncExpenseCreateSchema = expenseFields.strict()
export const syncExpenseUpdateSchema = expenseFields
  .partial()
  .strict()
  .refine((d) => Object.keys(d).length > 0, {
    message: 'At least one field must be provided for update'
  })

export const syncAssetCreateSchema = assetFields.strict()
export const syncAssetUpdateSchema = assetFields
  .partial()
  .strict()
  .refine((d) => Object.keys(d).length > 0, {
    message: 'At least one field must be provided for update'
  })

const emptyPayloadSchema = z.object({}).strict()

function operationVariant(tableName, operation, payloadSchema) {
  return z.object({
    idempotencyKey: z.string().uuid('idempotencyKey must be a valid UUID'),
    operation: z.literal(operation),
    tableName: z.literal(tableName),
    recordId: z.string().uuid('recordId must be a valid UUID'),
    payload: withStrippedPayload(payloadSchema),
    clientVersion: z.number().int().positive()
  })
}

export const syncOperationSchema = z.union([
  operationVariant('tasks', 'CREATE', syncTaskCreateSchema),
  operationVariant('tasks', 'UPDATE', syncTaskUpdateSchema),
  operationVariant('tasks', 'DELETE', emptyPayloadSchema),
  operationVariant('expenses', 'CREATE', syncExpenseCreateSchema),
  operationVariant('expenses', 'UPDATE', syncExpenseUpdateSchema),
  operationVariant('expenses', 'DELETE', emptyPayloadSchema),
  operationVariant('assets', 'CREATE', syncAssetCreateSchema),
  operationVariant('assets', 'UPDATE', syncAssetUpdateSchema),
  operationVariant('assets', 'DELETE', emptyPayloadSchema)
])

export const syncBatchSchema = z.object({
  operations: z.array(syncOperationSchema).min(1).max(50),
  lastSyncTimestamp: z.string().datetime().optional().nullable()
})

export const sinceQuerySchema = z.object({
  since: z.string().datetime().optional().nullable()
})
