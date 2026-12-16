import { closeSync, mkdirSync, openSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3'
import { readMigrationFiles } from 'drizzle-orm/migrator'

export const migrationsFolder = fileURLToPath(new URL('../../drizzle/', import.meta.url))

/** Drizzle's table of applied migrations, written exactly as Drizzle writes it, so that backups compare equal. */
const migrationsTable = 'CREATE TABLE IF NOT EXISTS "__drizzle_migrations" (\n\t\t\t\tid SERIAL PRIMARY KEY,\n\t\t\t\thash text NOT NULL,\n\t\t\t\tcreated_at numeric\n\t\t\t)'

/**
 * Apply each migration in the journal that the library has not recorded, in journal order, and record it as Drizzle
 * does. Drizzle's own migrator applies only migrations newer than the newest one recorded: a library that ran a later
 * migration from another branch first would never get an earlier one merged after it, and a migration that a merge
 * gave a new time would run again and fail. Here a migration counts as applied when its time or its file's hash is
 * recorded. Recorded migrations that are not in the journal, from another branch or a newer Reader, are left alone.
 */
export function migrateDatabase(db: BetterSQLite3Database & { $client: Database.Database }, folder = migrationsFolder) {
  const sqlite = db.$client
  sqlite.exec(migrationsTable)
  const rows = sqlite.prepare('SELECT hash, created_at FROM __drizzle_migrations').all() as { hash: string; created_at: unknown }[]
  const hashes = new Set(rows.map(({ hash }) => hash))
  const times = new Set(rows.map(({ created_at }) => Number(created_at)))
  const { entries } = JSON.parse(readFileSync(join(folder, 'meta/_journal.json'), 'utf8')) as { entries: { tag: string }[] }
  const pending = readMigrationFiles({ migrationsFolder: folder })
    .map((migration, index) => ({ ...migration, tag: entries[index].tag }))
    .filter(({ hash, folderMillis }) => !hashes.has(hash) && !times.has(folderMillis))
  if (!pending.length) return
  const record = sqlite.prepare('INSERT INTO __drizzle_migrations ("hash", "created_at") VALUES (?, ?)')
  sqlite.transaction(() => {
    for (const migration of pending) {
      for (const statement of migration.sql) sqlite.exec(statement)
      record.run(migration.hash, migration.folderMillis)
    }
  })()
  const newest = Math.max(...times)
  const skipped = pending.filter(({ folderMillis }) => folderMillis < newest)
  if (skipped.length) console.warn(`Reader added database changes that an earlier start had skipped: ${skipped.map(({ tag }) => tag).join(', ')}.`)
}

export function readerDataDirectory() {
  return process.env.READER_DATA_DIR ?? join(homedir(), 'ReaderData')
}

export function openDatabase(dataDirectory = readerDataDirectory()) {
  mkdirSync(dataDirectory, { recursive: true, mode: 0o700 })
  const path = join(dataDirectory, 'library.sqlite')
  closeSync(openSync(path, 'a', 0o600))
  const sqlite = new Database(path)
  const db = drizzle(sqlite)

  try {
    sqlite.pragma('journal_mode = WAL')
    sqlite.pragma('foreign_keys = ON')
    migrateDatabase(db)
    return { db, dataDirectory, close: () => sqlite.close() }
  } catch (error) {
    sqlite.close()
    throw error
  }
}

export type ReaderDatabase = BetterSQLite3Database

export type ReaderAppDatabase = ReturnType<typeof openDatabase>['db']
