import Database from 'better-sqlite3'
import { lstatSync, mkdirSync, readdirSync, renameSync, rmdirSync } from 'node:fs'
import { join } from 'node:path'
import { drizzle } from 'drizzle-orm/better-sqlite3'

import { migrateDatabase, migrationsFolder } from './database'
import { ReaderError } from './reader-error'

type Sqlite = Database.Database

function tableNames(sqlite: Sqlite) {
  const tables = sqlite.pragma('table_list') as { schema: string; name: string; type: string }[]
  return tables.filter(({ schema, name, type }) =>
    schema === 'main' && type === 'table' && name !== '__drizzle_migrations' && !name.startsWith('sqlite_'),
  ).map(({ name }) => name)
}

function identifier(value: string) {
  return '"' + value.replaceAll('"', '""') + '"'
}

function dataDirectoryEmpty(directory: string) {
  try {
    const info = lstatSync(directory, { throwIfNoEntry: false })
    return !info || (info.isDirectory() && readdirSync(directory).length === 0)
  } catch {
    return false
  }
}

export function restoreAvailable(sqlite: Sqlite, dataDirectory: string) {
  return dataDirectoryEmpty(join(dataDirectory, 'pdfs')) &&
    dataDirectoryEmpty(join(dataDirectory, 'exports')) &&
    tableNames(sqlite).every((table) => sqlite.prepare('SELECT 1 FROM ' + identifier(table) + ' LIMIT 1').get() === undefined)
}

export function assertRestoreAvailable(sqlite: Sqlite, dataDirectory: string) {
  if (!restoreAvailable(sqlite, dataDirectory)) {
    throw new ReaderError(409, 'Restore requires an empty Reader data directory. Use a separate empty data directory to preserve the current library.')
  }
}

export function databasePdfHashes(sqlite: Sqlite) {
  return sqlite.prepare<[], { hash: string }>(
    'SELECT DISTINCT file_sha256 AS hash FROM papers WHERE file_sha256 IS NOT NULL ORDER BY file_sha256',
  ).all().map(({ hash }) => {
    if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error('Invalid PDF hash in Reader database.')
    return hash
  })
}

function schemaSignature(sqlite: Sqlite) {
  return sqlite.prepare(
    'SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY type, name',
  ).all()
}

/** The recorded migrations by time, so that a library that applied a skipped migration late matches one that did not. */
function migrationSignature(sqlite: Sqlite) {
  return sqlite.prepare('SELECT hash, created_at FROM __drizzle_migrations ORDER BY created_at, hash').all()
}

/** Bring a staged copy from an earlier Reader version up to the live schema. The archive itself is unchanged. */
export function upgradeSnapshot(sqlite: Sqlite, path: string, folder = migrationsFolder) {
  const source = new Database(path, { fileMustExist: true })
  try {
    const live = new Set(migrationSignature(sqlite).map((row) => JSON.stringify(row)))
    const archived = migrationSignature(source).map((row) => JSON.stringify(row))
    if (archived.length && archived.length < live.size && archived.every((row) => live.has(row))) {
      migrateDatabase(drizzle(source), folder)
    }
  } finally {
    source.close()
  }
}

export function validateSnapshot(sqlite: Sqlite, path: string, archiveHashes: string[]) {
  const source = new Database(path, { readonly: true, fileMustExist: true })
  try {
    if (JSON.stringify(schemaSignature(sqlite)) !== JSON.stringify(schemaSignature(source)) ||
        JSON.stringify(migrationSignature(sqlite)) !== JSON.stringify(migrationSignature(source))) {
      throw new ReaderError(422, 'This backup was made with an incompatible Reader database schema.')
    }
    const integrity = source.pragma('integrity_check')
    if (JSON.stringify(integrity) !== '[{"integrity_check":"ok"}]' ||
        (source.pragma('foreign_key_check') as unknown[]).length > 0) {
      throw new ReaderError(422, 'The archive’s SQLite database failed its integrity checks.')
    }
    if (JSON.stringify(databasePdfHashes(source)) !== JSON.stringify([...archiveHashes].sort())) {
      throw new ReaderError(422, 'The archive’s PDF manifest does not match its library database.')
    }
  } finally {
    source.close()
  }
}

function snapshotCopyOrder(sqlite: Sqlite) {
  const remaining = tableNames(sqlite).map((name) => ({
    name,
    references: sqlite.pragma('main.foreign_key_list(' + identifier(name) + ')') as {
      table: string; from: string;
    }[],
  }))
  const ordered: (typeof remaining)[number][] = []
  while (remaining.length) {
    const next = remaining.findIndex(({ name, references }) => references.every(({ table }) =>
      table === name || ordered.some((copied) => copied.name === table),
    ))
    if (next === -1) throw new Error('Reader database has a circular table dependency.')
    ordered.push(remaining.splice(next, 1)[0])
  }
  return ordered
}

export function restoreSnapshot(sqlite: Sqlite, snapshot: string, stagedPdfs: string, dataDirectory: string, pdfCount: number) {
  const livePdfs = join(dataDirectory, 'pdfs')
  // Copy referenced tables first so immediate checks and FTS triggers see their parents.
  const tableOrder = snapshotCopyOrder(sqlite)
  let movedPdfs = false
  let removedEmptyDirectory = false

  sqlite.prepare('ATTACH DATABASE ? AS archive').run(snapshot)
  try {
    sqlite.transaction(() => {
      assertRestoreAvailable(sqlite, dataDirectory)
      if (pdfCount) {
        if (lstatSync(livePdfs, { throwIfNoEntry: false })) {
          rmdirSync(livePdfs)
          removedEmptyDirectory = true
        }
        renameSync(stagedPdfs, livePdfs)
        movedPdfs = true
      }
      for (const table of tableOrder) {
        const name = identifier(table.name)
        const selfReferences = table.references.filter((reference) => reference.table === table.name)
        const order = selfReferences.length
          ? ' ORDER BY ' + selfReferences.map((reference) => identifier(reference.from) + ' IS NOT NULL').join(', ') + ', rowid'
          : ''
        sqlite.exec('INSERT INTO main.' + name + ' SELECT * FROM archive.' + name + order)
      }
      if ((sqlite.pragma('main.foreign_key_check') as unknown[]).length > 0) {
        throw new ReaderError(422, 'The archive contains inconsistent library relationships.')
      }
    }).immediate()
  } catch (error) {
    if (movedPdfs) renameSync(livePdfs, stagedPdfs)
    if (removedEmptyDirectory) mkdirSync(livePdfs, { mode: 0o700 })
    throw error
  } finally {
    sqlite.exec('DETACH DATABASE archive')
  }
}
