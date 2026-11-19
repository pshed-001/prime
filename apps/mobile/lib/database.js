// SQLite on-device database, encrypted at rest (blueprint 5.1 / 5.2).
// expo-sqlite is compiled with SQLCipher ("useSQLCipher": true in app.json),
// and the DB key is generated on first launch, kept in expo-secure-store under
// "prime_db_key", and applied with `PRAGMA key` immediately after opening.
// The key is never hardcoded or bundled. Requires a development/production
// build - Expo Go does not support SQLCipher.
import * as SQLite from 'expo-sqlite'
import * as SecureStore from 'expo-secure-store'
import * as Crypto from 'expo-crypto'
import Constants from 'expo-constants'
import { File, Paths } from 'expo-file-system'
import { getCurrentUserId } from './session.js'

const SECURE_STORE_OPTIONS = {
  keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY
}

const DB_NAME = 'prime.db'
const DB_KEY_STORAGE = 'prime_db_key'
const KEY_FINGERPRINT_STORAGE = 'prime_db_key_fingerprint'

// Increment when a new ordered migration step is appended to MIGRATIONS.
const SCHEMA_VERSION = 1

let dbPromise = null

// Errors that the UI can render as actionable recovery instructions.
export class DatabaseError extends Error {
  constructor(code, message, recovery) {
    super(message)
    this.name = 'DatabaseError'
    this.code = code
    this.recovery = recovery
  }
}

async function getOrCreateKey() {
  let key = await SecureStore.getItemAsync(DB_KEY_STORAGE, SECURE_STORE_OPTIONS)
  if (!key) {
    const bytes = await Crypto.getRandomBytesAsync(32)
    key = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
    await SecureStore.setItemAsync(DB_KEY_STORAGE, key, SECURE_STORE_OPTIONS)
  }
  return key
}

async function keyFingerprint(key) {
  const digest = await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, key)
  return digest.slice(0, 16)
}

function assertNotExpoGo() {
  const inExpoGo =
    Constants.executionEnvironment === 'StoreClient' || Constants.appOwnership === 'expo'
  if (inExpoGo) {
    throw new DatabaseError(
      'EXPO_GO_SQLCIPHER',
      'The encrypted database cannot run inside Expo Go.',
      'Open this project in a development or production build (SQLCipher is not compiled into Expo Go).'
    )
  }
}

function databaseFiles() {
  // SQLCipher encrypts the main file, WAL and SHM companions on disk, so all
  // three must be moved/removed together when discarding the database.
  return ['', '-wal', '-shm'].map((suffix) => ({
    suffix,
    file: new File(Paths.document, 'SQLite', `${DB_NAME}${suffix}`)
  }))
}

async function deleteDatabaseFiles() {
  for (const { file } of databaseFiles()) {
    try {
      if (file.exists) await file.delete()
    } catch {
      // already gone or locked; the error below will surface if it matters
    }
  }
}

// Never silently destroy data: move the unusable files aside so recovery is
// possible (and so a later launch does not retry the same broken file).
async function quarantineDatabaseFiles(reason) {
  const stamp = `${Date.now()}-${reason}`
  for (const { suffix, file } of databaseFiles()) {
    try {
      if (!file.exists) continue
      await file.move(
        new File(Paths.document, 'SQLite', `${DB_NAME}.quarantine-${stamp}${suffix}`)
      )
    } catch {
      // Leave the original in place if a companion is locked; the thrown
      // DatabaseError still tells the user what happened.
    }
  }
}

function isEncryptedFileError(error) {
  // SQLCipher raises this when an unkeyed/plaintext file is opened with a
  // key, or when the adopted key does not match a previously-encrypted file.
  const message = String(error?.message ?? error ?? '')
  return /file is not a database|not a database/i.test(message)
}

// PRAGMA key must run before any other statement on the connection.
async function openKeyedDb() {
  const db = await SQLite.openDatabaseAsync(DB_NAME)
  await db.execAsync(`PRAGMA key = '${await getOrCreateKey()}';`)
  return db
}

async function configure(db) {
  await db.execAsync('PRAGMA journal_mode = WAL;')
  await db.execAsync('PRAGMA foreign_keys = ON;')
}

async function initDatabase() {
  assertNotExpoGo()
  // Read the fingerprint BEFORE key creation/rotation so a lost key can be
  // distinguished from a legacy plaintext database.
  const storedFingerprint = await SecureStore.getItemAsync(
    KEY_FINGERPRINT_STORAGE,
    SECURE_STORE_OPTIONS
  )
  const fingerprint = await keyFingerprint(await getOrCreateKey())
  let db = null
  try {
    db = await openKeyedDb()
    await configure(db)
    await runMigrations(db)
    if (storedFingerprint !== fingerprint) {
      await SecureStore.setItemAsync(KEY_FINGERPRINT_STORAGE, fingerprint, SECURE_STORE_OPTIONS)
    }
    return db
  } catch (error) {
    if (db) {
      try {
        await db.closeAsync()
      } catch {
        // connection already unusable
      }
    }
    if (!isEncryptedFileError(error)) throw error

    const lostKey = Boolean(storedFingerprint && storedFingerprint !== fingerprint)
    await quarantineDatabaseFiles(lostKey ? 'lost-key' : 'legacy-plaintext')
    if (lostKey) {
      // The old key no longer unlocks the quarantined file; drop it so a retry
      // can create a fresh encrypted database with a new key.
      await SecureStore.deleteItemAsync(DB_KEY_STORAGE, SECURE_STORE_OPTIONS)
      await SecureStore.deleteItemAsync(KEY_FINGERPRINT_STORAGE, SECURE_STORE_OPTIONS)
      throw new DatabaseError(
        'DB_KEY_LOST',
        'Your local database key no longer matches the stored data.',
        'The old files were renamed with a .quarantine- suffix and were not deleted. Tap Retry to start with a fresh encrypted database, or restore from a backup.'
      )
    }
    throw new DatabaseError(
      'DB_LEGACY_PLAINTEXT',
      'An old unencrypted database was found and could not be opened.',
      'The old files were renamed with a .quarantine- suffix and were not deleted. Tap Retry to rebuild an encrypted database; recover any needed records from a backup.'
    )
  }
}

async function runMigrations(db) {
  const row = await db.getFirstAsync('PRAGMA user_version;')
  let version = Number(row?.user_version ?? 0)
  for (const step of MIGRATIONS) {
    if (step.version > SCHEMA_VERSION || step.version <= version) continue
    await db.withTransactionAsync(async () => {
      for (const statement of step.statements) {
        await db.execAsync(statement)
      }
      // PRAGMA user_version cannot be parameterised; versions are code-defined.
      await db.execAsync(`PRAGMA user_version = ${step.version};`)
    })
    version = step.version
  }
}

export async function getDb() {
  if (!dbPromise) {
    dbPromise = initDatabase().catch((error) => {
      dbPromise = null
      throw error
    })
  }
  return dbPromise
}

// Ordered schema steps. Existing CREATE TABLE statements are version 1; append
// future ALTER/CREATE steps as version 2, 3, ... and bump SCHEMA_VERSION.
const MIGRATIONS = [
  {
    version: 1,
    statements: [
      `
      CREATE TABLE IF NOT EXISTS user_settings (
        id                TEXT PRIMARY KEY,
        user_id           TEXT NOT NULL UNIQUE,
        timezone          TEXT NOT NULL DEFAULT 'Africa/Lagos',
        base_currency     TEXT NOT NULL DEFAULT 'NGN',
        daily_budget      REAL,
        ai_consent        INTEGER NOT NULL DEFAULT 0, -- legacy column, unused by mobile
        theme             TEXT NOT NULL DEFAULT 'system',
        last_sync_ts      TEXT,
        created_at        TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at        TEXT NOT NULL DEFAULT (datetime('now'))
      );
      `,
      `
      CREATE TABLE IF NOT EXISTS tasks (
        id          TEXT PRIMARY KEY,
        user_id     TEXT NOT NULL,
        title       TEXT NOT NULL,
        description TEXT,
        priority    TEXT NOT NULL DEFAULT 'MEDIUM',
        status      TEXT NOT NULL DEFAULT 'PENDING',
        due_date    TEXT,
        version     INTEGER NOT NULL DEFAULT 1,
        source      TEXT NOT NULL DEFAULT 'MANUAL',
        deleted_at  TEXT,
        synced_at   TEXT,
        created_at  TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_tasks_user ON tasks(user_id);
      CREATE INDEX IF NOT EXISTS idx_tasks_deleted ON tasks(user_id, deleted_at);
      `,
      `
      CREATE TABLE IF NOT EXISTS expenses (
        id              TEXT PRIMARY KEY,
        user_id         TEXT NOT NULL,
        amount          REAL NOT NULL,
        currency        TEXT NOT NULL DEFAULT 'NGN',
        amount_base     REAL NOT NULL,
        exchange_rate   REAL,
        rate_is_est     INTEGER NOT NULL DEFAULT 0,
        type            TEXT NOT NULL,
        category        TEXT NOT NULL,
        note            TEXT,
        date            TEXT NOT NULL DEFAULT (datetime('now')),
        version         INTEGER NOT NULL DEFAULT 1,
        source          TEXT NOT NULL DEFAULT 'MANUAL',
        deleted_at      TEXT,
        synced_at       TEXT,
        created_at      TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_expenses_user ON expenses(user_id);
      CREATE INDEX IF NOT EXISTS idx_expenses_date ON expenses(user_id, date);
      CREATE INDEX IF NOT EXISTS idx_expenses_del ON expenses(user_id, deleted_at);
      `,
      `
      CREATE TABLE IF NOT EXISTS assets (
        id              TEXT PRIMARY KEY,
        user_id         TEXT NOT NULL,
        name            TEXT NOT NULL,
        category        TEXT NOT NULL,
        value           REAL NOT NULL,
        currency        TEXT NOT NULL DEFAULT 'NGN',
        value_base      REAL NOT NULL,
        exchange_rate   REAL,
        rate_is_est     INTEGER NOT NULL DEFAULT 0,
        note            TEXT,
        acquired_at     TEXT,
        version         INTEGER NOT NULL DEFAULT 1,
        source          TEXT NOT NULL DEFAULT 'MANUAL',
        deleted_at      TEXT,
        synced_at       TEXT,
        created_at      TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_assets_user ON assets(user_id);
      CREATE INDEX IF NOT EXISTS idx_assets_del ON assets(user_id, deleted_at);
      `,
      `
      CREATE TABLE IF NOT EXISTS reports (
        id              TEXT PRIMARY KEY,
        user_id         TEXT NOT NULL,
        date            TEXT NOT NULL,
        base_currency   TEXT NOT NULL,
        total_income    REAL NOT NULL,
        total_expense   REAL NOT NULL,
        net_balance     REAL NOT NULL,
        pdf_path        TEXT,
        created_at      TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(user_id, date)
      );
      CREATE INDEX IF NOT EXISTS idx_reports_user ON reports(user_id);
      `,
      `
      CREATE TABLE IF NOT EXISTS sync_queue (
        id               TEXT PRIMARY KEY,
        user_id          TEXT NOT NULL,
        idempotency_key  TEXT NOT NULL UNIQUE,
        operation        TEXT NOT NULL,
        table_name       TEXT NOT NULL,
        record_id        TEXT NOT NULL,
        payload          TEXT NOT NULL,
        client_version   INTEGER NOT NULL,
        synced           INTEGER NOT NULL DEFAULT 0,
        retries          INTEGER NOT NULL DEFAULT 0,
        dead_lettered    INTEGER NOT NULL DEFAULT 0,
        last_error       TEXT,
        created_at       TEXT NOT NULL DEFAULT (datetime('now')),
        synced_at        TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_sync_pending
        ON sync_queue(user_id, synced, dead_lettered);
      `,
      `
      CREATE TABLE IF NOT EXISTS tombstones (
        id          TEXT PRIMARY KEY,
        user_id     TEXT NOT NULL,
        table_name  TEXT NOT NULL,
        record_id   TEXT NOT NULL,
        deleted_at  TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(user_id, table_name, record_id)
      );
      CREATE INDEX IF NOT EXISTS idx_tombstones_user
        ON tombstones(user_id, deleted_at);
      `,
      `
      CREATE TABLE IF NOT EXISTS exchange_rate_snapshots (
        id            TEXT PRIMARY KEY,
        from_currency TEXT NOT NULL,
        to_currency   TEXT NOT NULL,
        rate          REAL NOT NULL,
        source        TEXT NOT NULL,
        fetched_at    TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(from_currency, to_currency)
      );
      `
    ]
  }
]

export async function clearDatabase() {
  const db = await getDb()
  // Capture generated PDFs before the rows are removed so logout deletes the
  // files as well as the records (M9).
  const pdfRows = await db.getAllAsync('SELECT pdf_path FROM reports WHERE pdf_path IS NOT NULL')
  await db.withTransactionAsync(async () => {
    await db.execAsync('DELETE FROM sync_queue;')
    await db.execAsync('DELETE FROM tombstones;')
    await db.execAsync('DELETE FROM tasks;')
    await db.execAsync('DELETE FROM expenses;')
    await db.execAsync('DELETE FROM assets;')
    await db.execAsync('DELETE FROM reports;')
    await db.execAsync('DELETE FROM exchange_rate_snapshots;')
    await db.execAsync(
      "UPDATE user_settings SET last_sync_ts = NULL, updated_at = datetime('now');"
    )
  })
  for (const row of pdfRows) {
    try {
      const file = new File(row.pdf_path)
      if (file.exists) await file.delete()
    } catch {
      // Missing/already-shared PDFs must not block sign-out.
    }
  }
}

export async function getLastSyncTimestamp() {
  const db = await getDb()
  const userId = await getCurrentUserId()
  const rows = await db.getAllAsync(
    'SELECT last_sync_ts FROM user_settings WHERE user_id = ? LIMIT 1',
    userId
  )
  return rows[0]?.last_sync_ts ?? null
}

export async function setLastSyncTimestamp(ts) {
  const db = await getDb()
  const userId = await getCurrentUserId()
  await db.runAsync(
    `INSERT INTO user_settings (id, user_id, timezone, base_currency, daily_budget, last_sync_ts)
     VALUES ('local-settings', ?, 'Africa/Lagos', 'NGN', 50000, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       last_sync_ts = excluded.last_sync_ts,
       updated_at = datetime('now')`,
    userId,
    ts
  )
}
