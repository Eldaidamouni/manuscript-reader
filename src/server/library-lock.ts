import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import Database from 'better-sqlite3'

export class LibraryInUseError extends Error {
  constructor(readonly dataDirectory: string) {
    super(`Another Reader is already using the library in ${dataDirectory}. Quit it, then open Reader again.`)
    this.name = 'LibraryInUseError'
  }
}

/**
 * Two Readers writing one library could damage it. The lock is an exclusive SQLite transaction on a file of its own,
 * so the system releases it when the process ends in any way, a crash included.
 */
export function lockLibrary(dataDirectory: string) {
  mkdirSync(dataDirectory, { recursive: true, mode: 0o700 })
  const lock = new Database(join(dataDirectory, 'reader.lock'), { timeout: 0 })
  try {
    lock.pragma('locking_mode = EXCLUSIVE')
    lock.exec('BEGIN EXCLUSIVE')
  } catch (error) {
    lock.close()
    if ((error as { code?: string }).code === 'SQLITE_BUSY') throw new LibraryInUseError(dataDirectory)
    throw error
  }
  return { release: () => lock.close() }
}
