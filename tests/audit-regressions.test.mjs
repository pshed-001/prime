import test from 'node:test'
import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))

async function walk(dir) {
  const found = []
  for (const entry of await readdir(join(root, dir), { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'android' || entry.name === '.expo') continue
    const path = `${dir}/${entry.name}`
    if (entry.isDirectory()) found.push(...(await walk(path)))
    else found.push(path)
  }
  return found
}

async function readAll(paths) {
  return Promise.all(paths.map(async (p) => [p, await readFile(join(root, p), 'utf8')]))
}

test('FORCE RLS covers every user-owned table, including token tables', async () => {
  const files = (await walk('apps/api/prisma/migrations'))
    .filter((p) => p.endsWith('.sql'))
    .filter((p) => !p.includes('20260916223549_init'))
  const sql = (await readAll(files)).map(([, content]) => content).join('\n')
  for (const table of [
    'tasks',
    'expenses',
    'assets',
    'reports',
    'sync_queue',
    'audit_logs',
    'exchange_rate_snapshots',
    'tombstones',
    'user_settings',
    'password_reset_tokens',
    'refresh_tokens'
  ]) {
    assert.match(sql, new RegExp(`ALTER TABLE\\s+"?${table}"?\\s+FORCE ROW LEVEL SECURITY`, 'i'), `${table} must have FORCE RLS`)
  }
})

test('removed live-market and AI-scanning features leave no source references', async () => {
  const files = [
    ...(await walk('apps/api/src')),
    ...(await walk('apps/mobile/app')),
    ...(await walk('apps/mobile/lib')),
    ...(await walk('apps/mobile/store')),
    ...(await walk('packages/shared/src'))
  ].filter((p) => /\.(js|jsx|mjs)$/.test(p))
  for (const [path, content] of await readAll(files)) {
    assert.doesNotMatch(content, /Qwen|\/api\/ai\b|\/market\/live\b|aiConsentGiven/i, `stale feature reference in ${relative(root, path)}`)
    // The legacy SQLite column is intentionally kept for installed databases,
    // but it must not be referenced by any code that reads or writes settings.
    if (!path.endsWith('apps/mobile/lib/database.js')) {
      assert.doesNotMatch(content, /ai_consent/i, `stale AI consent reference in ${relative(root, path)}`)
    }
  }
})

test('docker build context and pgbouncer template are safe and renderable', async () => {
  const ignore = await readFile(join(root, '.dockerignore'), 'utf8')
  assert.match(ignore, /\.env/)
  assert.match(ignore, /node_modules/)

  const dockerfile = await readFile(join(root, 'docker/Dockerfile.pgbouncer'), 'utf8')
  assert.match(dockerfile, /envsubst/)
  assert.doesNotMatch(dockerfile, /USER postgres\b/)
  assert.doesNotMatch(dockerfile, /postgres:postgres/)

  const ini = await readFile(join(root, 'docker/pgbouncer.ini.tmpl'), 'utf8')
  assert.match(ini, /\$\{PGBOUNCER_DB_HOST\}/)

  const compose = await readFile(join(root, 'docker/docker-compose.yml'), 'utf8')
  assert.match(compose, /api-migrate/)
  assert.match(compose, /service_completed_successfully/)
})
