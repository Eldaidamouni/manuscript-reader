import { closeSync, mkdirSync, openSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'

export const migrationsFolder = fileURLToPath(new URL('../../drizzle/', import.meta.url))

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
    migrate(db, { migrationsFolder })
    return { db, dataDirectory, close: () => sqlite.close() }
  } catch (error) {
    sqlite.close()
    throw error
  }
}

export type ReaderDatabase = BetterSQLite3Database

export type ReaderAppDatabase = ReturnType<typeof openDatabase>['db']
