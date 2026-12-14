import { closeSync, mkdirSync, openSync } from 'node:fs'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { ulid } from 'ulid'
import { z } from 'zod'

import { checkPassword, hashPassword, newToken, tokenHash } from './secrets'

const day = 24 * 60 * 60 * 1000
const linkLife = 7 * day
const sessionLife = 30 * day
const sessionIdle = 14 * day

export const emailSchema = z.string().trim().toLowerCase().max(254).regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/)
export const nameSchema = z.string().trim().min(1).max(100)
export const passwordSchema = z.string().min(12).max(200)

export interface Person { id: string; email: string; name: string; owner: boolean; disabled: boolean; createdAt: number; seenAt: number | null }
export interface Link { id: string; email: string; personId: string | null; owner: boolean; expiresAt: number }
type PersonRow = { id: string; email: string; name: string; owner: number; disabled_at: number | null; created_at: number; seen_at: number | null; password: string }
type LinkRow = { hash: string; email: string; person_id: string | null; owner: number; expires_at: number }

export class AccountError extends Error {}

const asPerson = (row: PersonRow): Person => ({
  id: row.id, email: row.email, name: row.name, owner: !!row.owner, disabled: row.disabled_at !== null, createdAt: row.created_at, seenAt: row.seen_at,
})
const asLink = (row: LinkRow): Link => ({ id: row.hash, email: row.email, personId: row.person_id, owner: !!row.owner, expiresAt: row.expires_at })

/** People, invitations, and sessions. This database is separate from every library. */
export function openAccounts(directory: string, now: () => number = Date.now) {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const path = join(directory, 'accounts.sqlite')
  closeSync(openSync(path, 'a', 0o600))
  const db = new Database(path)
  db.pragma('journal_mode = WAL')
  db.pragma('foreign_keys = ON')
  db.exec(`
    CREATE TABLE IF NOT EXISTS people (
      id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, name TEXT NOT NULL, owner INTEGER NOT NULL, password TEXT NOT NULL,
      disabled_at INTEGER, created_at INTEGER NOT NULL, seen_at INTEGER
    ) STRICT;
    CREATE TABLE IF NOT EXISTS links (
      hash TEXT PRIMARY KEY, email TEXT NOT NULL, person_id TEXT REFERENCES people(id) ON DELETE CASCADE, owner INTEGER NOT NULL, expires_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS sessions (
      hash TEXT PRIMARY KEY, person_id TEXT NOT NULL REFERENCES people(id) ON DELETE CASCADE, created_at INTEGER NOT NULL, used_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS sessions_person ON sessions(person_id);
  `)

  const personById = (id: string) => db.prepare<[string], PersonRow>('SELECT * FROM people WHERE id = ?').get(id)
  const personByEmail = (email: string) => db.prepare<[string], PersonRow>('SELECT * FROM people WHERE email = ?').get(email)
  const endSessions = (personId: string, except = '') => db.prepare('DELETE FROM sessions WHERE person_id = ? AND hash <> ?').run(personId, except)
  const findLink = (token: string) => db.prepare<[string, number], LinkRow>('SELECT * FROM links WHERE hash = ? AND expires_at > ?').get(tokenHash(token), now())

  function createLink(email: string, personId: string | null, owner: boolean) {
    const token = newToken()
    db.transaction(() => {
      // A newer link replaces an earlier one for the same address.
      db.prepare('DELETE FROM links WHERE email = ? OR expires_at <= ?').run(email, now())
      db.prepare('INSERT INTO links VALUES (?, ?, ?, ?, ?)').run(tokenHash(token), email, personId, Number(owner), now() + linkLife)
    })()
    return token
  }
  function startSession(personId: string) {
    const token = newToken()
    db.prepare('DELETE FROM sessions WHERE created_at <= ? OR used_at <= ?').run(now() - sessionLife, now() - sessionIdle)
    db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?)').run(tokenHash(token), personId, now(), now())
    db.prepare('UPDATE people SET seen_at = ? WHERE id = ?').run(now(), personId)
    return token
  }

  return {
    people: () => db.prepare<[], PersonRow>('SELECT * FROM people ORDER BY created_at').all().map(asPerson),
    invitations: () => db.prepare<[number], LinkRow>('SELECT * FROM links WHERE person_id IS NULL AND expires_at > ? ORDER BY expires_at').all(now()).map(asLink),

    invite(address: string, owner = false) {
      const email = emailSchema.safeParse(address)
      if (!email.success) throw new AccountError('Enter a valid email address.')
      if (personByEmail(email.data)) throw new AccountError('This person already has an account.')
      return createLink(email.data, null, owner)
    },
    cancelInvitation: (id: string) => { db.prepare('DELETE FROM links WHERE hash = ? AND person_id IS NULL').run(id) },
    resetLink(personId: string) {
      const person = personById(personId)
      if (!person) throw new AccountError('This person no longer exists.')
      return createLink(person.email, person.id, !!person.owner)
    },
    link: (token: string) => { const row = findLink(token); return row ? asLink(row) : null },

    /** Use an invitation or a reset link. It works once, even when it is opened twice at the same moment. */
    async useLink(token: string, input: { name?: string; password: string }) {
      const password = passwordSchema.safeParse(input.password)
      if (!password.success) throw new AccountError('Use a password of at least 12 characters.')
      const opened = findLink(token)
      if (!opened) throw new AccountError('This link has expired or was already used. Ask for a new one.')
      const name = opened.person_id ? null : nameSchema.safeParse(input.name)
      if (name && !name.success) throw new AccountError('Enter your name.')
      const hash = await hashPassword(password.data)
      return db.transaction(() => {
        const used = db.prepare('DELETE FROM links WHERE hash = ? AND expires_at > ?').run(opened.hash, now())
        if (!used.changes) throw new AccountError('This link has expired or was already used. Ask for a new one.')
        const id = opened.person_id ?? ulid()
        if (opened.person_id) {
          db.prepare('UPDATE people SET password = ? WHERE id = ?').run(hash, id)
          endSessions(id)
        } else {
          db.prepare('INSERT INTO people VALUES (?, ?, ?, ?, ?, NULL, ?, NULL)').run(id, opened.email, name?.data, opened.owner, hash, now())
        }
        if (personById(id)?.disabled_at != null) throw new AccountError('This account is turned off.')
        return startSession(id)
      }).immediate()
    },
    async signIn(address: string, password: string) {
      const person = personByEmail(address.trim().toLowerCase())
      const right = await checkPassword(password.slice(0, 200), person?.password ?? null)
      // Read it again, because checking a password takes a moment.
      return right && person && personById(person.id)?.disabled_at === null ? startSession(person.id) : null
    },
    async changePassword(token: string, personId: string, current: string, next: string) {
      const password = passwordSchema.safeParse(next)
      if (!password.success) throw new AccountError('Use a password of at least 12 characters.')
      if (!await checkPassword(current.slice(0, 200), personById(personId)?.password ?? null)) throw new AccountError('The current password is not right.')
      const hash = await hashPassword(password.data)
      db.prepare('UPDATE people SET password = ? WHERE id = ?').run(hash, personId)
      endSessions(personId, tokenHash(token))
    },
    session(token: string | undefined): Person | null {
      if (!token) return null
      const row = db.prepare<[string, number, number], PersonRow & { used_at: number }>(`
        SELECT people.*, sessions.used_at FROM sessions JOIN people ON people.id = sessions.person_id
        WHERE sessions.hash = ? AND sessions.created_at > ? AND sessions.used_at > ? AND people.disabled_at IS NULL
      `).get(tokenHash(token), now() - sessionLife, now() - sessionIdle)
      if (!row) return null
      if (now() - row.used_at > 60 * 60 * 1000) db.prepare('UPDATE sessions SET used_at = ? WHERE hash = ?').run(now(), tokenHash(token))
      return asPerson(row)
    },
    signOut: (token: string) => { db.prepare('DELETE FROM sessions WHERE hash = ?').run(tokenHash(token)) },
    setDisabled(personId: string, disabled: boolean) {
      db.transaction(() => {
        db.prepare('UPDATE people SET disabled_at = ? WHERE id = ?').run(disabled ? now() : null, personId)
        if (disabled) {
          endSessions(personId)
          db.prepare('DELETE FROM links WHERE person_id = ?').run(personId)
        }
      })()
    },
    close: () => { db.close() },
  }
}
export type Accounts = ReturnType<typeof openAccounts>

/** Slow down guessing. Each address waits longer after five failures, for at most 15 minutes. */
export function createThrottle(now: () => number = Date.now) {
  const failures = new Map<string, { count: number; until: number }>()
  return {
    waitSeconds: (key: string) => Math.max(0, Math.ceil(((failures.get(key)?.until ?? 0) - now()) / 1000)),
    failed(key: string) {
      if (failures.size > 10_000) failures.clear()
      const known = failures.get(key)
      const count = (known && now() - known.until < day ? known.count : 0) + 1
      failures.set(key, { count, until: now() + (count < 5 ? 0 : Math.min(15 * 60_000, 30_000 * 2 ** (count - 5))) })
    },
    succeeded: (key: string) => { failures.delete(key) },
  }
}
