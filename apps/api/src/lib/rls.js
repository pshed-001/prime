import { basePrisma, TRANSACTION_OPTIONS } from './prisma.js'
import {
  getActiveTx,
  getRlsUserId,
  rlsStorage,
  runWithUserId,
  txStorage
} from './rls-context.js'

// DB-09: SET LOCAL app.current_user_id must share a PostgreSQL transaction
// with the queries it protects (PgBouncer transaction pooling). lib/prisma.js
// injects the stored user id via an RLS query extension; identity for public
// routes (register/login) is provided explicitly through asUser().
export { getActiveTx, getRlsUserId, rlsStorage, runWithUserId, txStorage }

// Deterministic multi-statement transactions. Runs on the base (non-extended)
// client so every statement shares ONE connection with the SET LOCAL config.
// The RLS query extension detects the active transaction through txStorage and
// never opens a nested one. fn receives the raw tx.
export async function withRls(fn) {
  const activeTx = getActiveTx()
  if (activeTx) return fn(activeTx)

  const userId = getRlsUserId()
  return txStorage.run(null, () =>
    basePrisma.$transaction(async (tx) => {
      if (userId) {
        await tx.$executeRaw`SELECT set_config('app.current_user_id', ${userId}, true)`
      }
      return txStorage.run(tx, () => fn(tx))
    }, TRANSACTION_OPTIONS)
  )
}

// Runs fn with the user id set for the whole await chain. Must be awaited
// directly (the ALS context only covers the async chain started by run()).
export function asUser(userId, fn) {
  return rlsStorage.run(userId, async () => fn())
}

// Public token flows (refresh / password reset / email verification) cannot
// know the userId before looking the hashed token up. The narrow RLS policy
// added in the security migration only permits SELECT on the two token tables
// while this explicit, transaction-scoped flag is set by the base client.
export async function withAnonymousTokenLookup(fn) {
  return basePrisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.anonymous_token_lookup', 'on', true)`
    return fn(tx)
  }, TRANSACTION_OPTIONS)
}
