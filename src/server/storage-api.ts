import type Database from 'better-sqlite3'
import type { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { execFile } from 'node:child_process'
import { createReadStream } from 'node:fs'
import { chmod, copyFile, lstat, mkdir, mkdtemp, readdir, rename, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { promisify } from 'node:util'
import { ulid } from 'ulid'

import type { ReaderStorage } from '../shared/storage'
import { pandocCommand } from './adapters/pandoc'
import { ReaderError } from './reader-error'
import { createLibraryArchive, maxArchiveUpload, restoreLibraryArchive } from './storage-archive'
import { restoreAvailable } from './storage-sqlite'

const execute = promisify(execFile)
const backupName = /^library-\d{4}-\d{2}-\d{2}-[0-9A-HJKMNP-TV-Z]{26}\.sqlite$/
const backupRetention = 14
const archiveName = /^reader-library-\d{4}-\d{2}-\d{2}\.reader\.gz$/
const archiveRetention = 4
const archiveInterval = 7 * 24 * 60 * 60 * 1000
const checkInterval = 60 * 60 * 1000

function localDay(now: Date) {
  return [now.getFullYear(), now.getMonth() + 1, now.getDate()].map((part) => String(part).padStart(2, '0')).join('-')
}

async function checkPandoc(): Promise<ReaderStorage['pandoc']> {
  try {
    const { stdout } = await execute(pandocCommand(), ['--version'], { timeout: 5000, maxBuffer: 32_000, encoding: 'utf8' })
    const version = /^pandoc\s+([\d.]+[^\s]*)/i.exec(stdout)?.[1]
    return version ? { available: true, version } : { available: false, version: null }
  } catch {
    return { available: false, version: null }
  }
}

export function createStorageService(
  sqlite: Database.Database, directory: string, archiveDirectory = process.env.READER_ARCHIVE_DIR?.trim() || null,
) {
  const dataDirectory = resolve(directory)
  let archiveWarning: string | null = null
  let pendingArchive: Promise<void> | undefined
  const backupDirectory = join(dataDirectory, 'backups')
  let backupWarning: string | null = null
  let pendingBackup: Promise<void> | undefined
  let pandocStatus: ReturnType<typeof checkPandoc> | undefined
  let timer: NodeJS.Timeout | undefined

  async function backups() {
    const info = await lstat(backupDirectory).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null
      throw error
    })
    if (!info) return []
    if (!info.isDirectory()) throw new Error('Reader backup location is not a directory.')
    const records: ReaderStorage['backups'] = []
    for (const entry of await readdir(backupDirectory, { withFileTypes: true })) {
      if (!entry.isFile() || !backupName.test(entry.name)) continue
      const file = await lstat(join(backupDirectory, entry.name))
      if (file.isFile()) records.push({ name: entry.name, createdAt: file.mtime.toISOString(), bytes: file.size })
    }
    return records.sort((left, right) => right.createdAt.localeCompare(left.createdAt) || right.name.localeCompare(left.name))
  }

  function backup(skipIfToday = false) {
    if (pendingBackup) return pendingBackup
    pendingBackup = (async () => {
      const day = localDay(new Date())
      try {
        const entries = await backups()
        if (!skipIfToday || !entries.some(({ name }) => name.startsWith('library-' + day + '-'))) {
          await mkdir(backupDirectory, { recursive: true, mode: 0o700 })
          if (!(await lstat(backupDirectory)).isDirectory()) throw new Error('Reader backup location is not a directory.')
          const destination = join(backupDirectory, 'library-' + day + '-' + ulid() + '.sqlite')
          const temp = await mkdtemp(join(backupDirectory, '.reader-backup-'))
          try {
            const snapshot = join(temp, 'snapshot.sqlite')
            await sqlite.backup(snapshot)
            await chmod(snapshot, 0o600)
            await rename(snapshot, destination)
          } finally {
            await rm(temp, { recursive: true, force: true })
          }
        }
        const excess = (await backups()).slice(backupRetention)
        for (const entry of excess) await rm(join(backupDirectory, entry.name), { force: true })
        backupWarning = null
      } catch {
        backupWarning = 'Reader could not finish the SQLite backup or backup rotation.'
      }
    })().finally(() => { pendingBackup = undefined })
    return pendingBackup
  }

  async function archives() {
    if (!archiveDirectory) return []
    const names = await readdir(archiveDirectory).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return []
      throw error
    })
    const records: ReaderStorage['backups'] = []
    for (const name of names.filter((entry) => archiveName.test(entry))) {
      const file = await lstat(join(archiveDirectory, name))
      if (file.isFile()) records.push({ name, createdAt: file.mtime.toISOString(), bytes: file.size })
    }
    return records.sort((left, right) => right.name.localeCompare(left.name))
  }

  /** Save a complete archive, including PDFs, to the second folder. The API key is never part of an archive. */
  function saveArchive(onlyWhenDue = false) {
    if (!archiveDirectory) return Promise.resolve()
    pendingArchive ??= (async () => {
      try {
        const [latest] = await archives()
        if (onlyWhenDue && latest && Date.now() - Date.parse(latest.createdAt) < archiveInterval) return
        if (!sqlite.prepare('SELECT 1 FROM papers LIMIT 1').get() && !sqlite.prepare('SELECT 1 FROM notes LIMIT 1').get()) return
        await mkdir(archiveDirectory, { recursive: true, mode: 0o700 })
        const archive = await createLibraryArchive(sqlite, dataDirectory)
        const name = 'reader-library-' + localDay(new Date()) + '.reader.gz'
        const partial = join(archiveDirectory, '.' + name + '.' + ulid())
        try {
          // A sync service sees only the finished file.
          await copyFile(archive.path, partial)
          await chmod(partial, 0o600)
          await rename(partial, join(archiveDirectory, name))
        } finally {
          await rm(partial, { force: true })
          await archive.cleanup()
        }
        for (const entry of (await archives()).slice(archiveRetention)) await rm(join(archiveDirectory, entry.name), { force: true })
        archiveWarning = null
      } catch (error) {
        archiveWarning = 'Reader could not save the weekly library archive.' + (error instanceof ReaderError ? ' ' + error.message : ' Check that its folder is available.')
      }
    })().finally(() => { pendingArchive = undefined })
    return pendingArchive
  }

  function start() {
    if (timer) return
    pandocStatus ??= checkPandoc()
    const check = () => {
      void backup(true)
      void saveArchive(true)
    }
    check()
    timer = setInterval(check, checkInterval).unref()
  }

  async function stop() {
    clearInterval(timer)
    timer = undefined
    await Promise.all([pendingBackup, pendingArchive])
  }

  async function status(): Promise<ReaderStorage> {
    const warning: string[] = backupWarning ? [backupWarning] : []
    const entries = await backups().catch(() => {
      warning.push('Reader could not read the backup directory.')
      return []
    })
    if (archiveWarning) warning.push(archiveWarning)
    const saved = await archives().catch(() => {
      warning.push('Reader could not read the archive folder.')
      return []
    })
    return {
      dataDirectory,
      archives: archiveDirectory ? { directory: archiveDirectory, entries: saved } : null,
      backups: entries,
      restoreAvailable: restoreAvailable(sqlite, dataDirectory),
      pandoc: await (pandocStatus ??= checkPandoc()),
      warning: warning.join(' ') || null,
    }
  }

  return {
    start,
    stop,
    status,
    backup,
    saveArchive,
    archive: (signal?: AbortSignal) => createLibraryArchive(sqlite, dataDirectory, signal),
    restore: (file: File) => restoreLibraryArchive(sqlite, dataDirectory, file),
  }
}

export type ReaderStorageService = ReturnType<typeof createStorageService>
export type StorageOptions = { storage?: ReaderStorageService }

export function registerStorageRoutes(app: Hono, storage: ReaderStorageService) {
  app.get('/api/storage', async (context) => context.json(await storage.status()))

  app.post('/api/storage/backup', async (context) => {
    await storage.backup()
    return context.json(await storage.status())
  })

  app.post('/api/storage/archive', async (context) => {
    await storage.saveArchive()
    return context.json(await storage.status())
  })

  app.get('/api/storage/archive', async (context) => {
    let archive
    try {
      archive = await storage.archive(context.req.raw.signal)
    } catch (error) {
      if (error instanceof ReaderError) throw error
      throw new ReaderError(422, 'Could not create a complete archive. Check Reader’s data directory and PDF files.')
    }
    const file = createReadStream(archive.path)
    file.once('close', () => { void archive.cleanup().catch(() => undefined) })
    return context.body(Readable.toWeb(file) as unknown as ReadableStream<Uint8Array>, 200, {
      'Content-Type': 'application/gzip',
      'Content-Disposition': 'attachment; filename="reader-library.reader.gz"',
      'Content-Length': String(archive.bytes),
      'Cache-Control': 'no-store',
    })
  })

  app.post('/api/storage/restore', bodyLimit({ maxSize: maxArchiveUpload + 1024 * 1024 }), async (context) => {
    const form = await context.req.formData().catch(() => null)
    const file = form?.get('file')
    if (!(file instanceof File) || !file.size) return context.json({ error: 'Choose a Reader archive to restore.' }, 400)
    await storage.restore(file)
    return context.json(await storage.status())
  })
}
