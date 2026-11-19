import test from 'node:test'
import assert from 'node:assert/strict'

process.env.NODE_ENV = 'test'
process.env.DATABASE_URL ||= 'postgresql://x:x@localhost:5432/x'
process.env.JWT_SECRET ||= 'test-access-secret'
process.env.JWT_REFRESH_SECRET ||= 'test-refresh-secret'

const { hashToken, verifyTokenHash, hashPassword, verifyPassword } = await import(
  '../apps/api/src/lib/argon2.js'
)

test('token hashes are deterministic so findUnique({ tokenHash }) can resolve them', () => {
  const token = '01900000-0000-7000-8000-0000000000ff'
  const first = hashToken(token)
  const second = hashToken(token)

  assert.equal(first, second, 'the same token must always produce the same lookup key')
  assert.match(first, /^[0-9a-f]{64}$/)
  assert.notEqual(first, token, 'raw tokens must never be stored')
  assert.notEqual(first, hashToken('a different token'))
})

test('verifyTokenHash compares digests without leaking timing', () => {
  const hash = hashToken('correct-token')
  assert.equal(verifyTokenHash(hash, 'correct-token'), true)
  assert.equal(verifyTokenHash(hash, 'wrong-token'), false)
  assert.equal(verifyTokenHash('not-a-hash', 'correct-token'), false)
})

test('tokens issued in the same second are unique (jti) and hash distinctly', async () => {
  const { signRefreshToken, signAccessToken } = await import(
    '../apps/api/src/services/auth.service.js'
  )
  const { hashToken } = await import('../apps/api/src/lib/argon2.js')
  const userId = '01900000-0000-7000-8000-000000000001'
  const family = '01900000-0000-7000-8000-000000000002'

  const refreshA = signRefreshToken(userId, family)
  const refreshB = signRefreshToken(userId, family)
  assert.notEqual(refreshA, refreshB)
  assert.notEqual(hashToken(refreshA), hashToken(refreshB))

  const accessA = signAccessToken(userId, family)
  const accessB = signAccessToken(userId, family)
  assert.notEqual(accessA, accessB)
})

test('passwords still use salted Argon2id (distinct hashes both verify)', async () => {
  const hashA = await hashPassword('StrongPass@123!')
  const hashB = await hashPassword('StrongPass@123!')
  assert.notEqual(hashA, hashB)
  assert.equal(await verifyPassword(hashA, 'StrongPass@123!'), true)
  assert.equal(await verifyPassword(hashB, 'StrongPass@123!'), true)
})
