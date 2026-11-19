import { AsyncLocalStorage } from 'node:async_hooks'

// Shared, dependency-free AsyncLocalStorage holders. Keeping them separate
// from lib/prisma.js and lib/rls.js avoids an import cycle and lets the query
// extension detect that a statement is already inside a withRls transaction.

export const rlsStorage = new AsyncLocalStorage()
export const txStorage = new AsyncLocalStorage()

export function getRlsUserId() {
  return rlsStorage.getStore() ?? null
}

// The raw transaction opened by withRls(), if the current async chain is inside
// one. Its SET LOCAL is already in effect, so nested transactions are forbidden.
export function getActiveTx() {
  return txStorage.getStore() ?? null
}

export function runWithUserId(userId, fn) {
  return rlsStorage.run(userId, fn)
}
