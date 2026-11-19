import { PrismaClient } from '@prisma/client'
import { PrismaPg } from '@prisma/adapter-pg'
import { getActiveTx, getRlsUserId } from './rls-context.js'
import { env } from '../config/env.js'

export const basePrisma = new PrismaClient({
  // pg.PoolConfig: fail fast when the pool is exhausted (connectionTimeoutMillis)
  // instead of hanging an operation, which supports the API's <3s operation goal.
  adapter: new PrismaPg({
    connectionString: env.databaseUrl,
    max: 10,
    connectionTimeoutMillis: 2000,
    idleTimeoutMillis: 30000
  }),
  log: process.env.NODE_ENV === 'development' ? ['warn', 'error'] : ['error']
})

// Sane bounds for every transaction opened here. A pool stall must fail one
// request, not cascade into P2028 ("Unable to start a transaction in the given
// time") across unrelated reads.
export const TRANSACTION_OPTIONS = Object.freeze({ maxWait: 2000, timeout: 5000 })

// Prisma reports model names as "Task"/"UserSettings", while the client
// delegates are lower-camel-case ("task"/"userSettings").
function delegate(client, model) {
  const key = model.charAt(0).toLowerCase() + model.slice(1)
  return client[key]
}

// DB-09: every protected operation runs inside a single PostgreSQL transaction
// that first executes SET LOCAL app.current_user_id, so PgBouncer transaction
// pooling cannot leak the app.current_user_id between requests. Without a user
// context (public routes) the query runs unmodified; FORCE RLS policies then
// fail closed (zero rows / WITH CHECK violation) - defence-in-depth.
export const prisma = basePrisma.$extends({
  query: {
    $allModels: {
      async $allOperations({ model, operation, args, query }) {
        // Already inside withRls(): reuse that transaction instead of opening
        // a nested one (nested batches were the source of pool-exhaustion P2028).
        const activeTx = getActiveTx()
        if (activeTx) {
          if (!model) return query(args)
          return delegate(activeTx, model)[operation](args)
        }
        const userId = getRlsUserId()
        if (!userId || !model) return query(args)
        return basePrisma.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT set_config('app.current_user_id', ${userId}, true)`
          return delegate(tx, model)[operation](args)
        }, TRANSACTION_OPTIONS)
      }
    }
  }
})

export async function disconnect() {
  await basePrisma.$disconnect()
}
