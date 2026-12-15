import { randomBytes } from 'node:crypto'
import { copyFile, mkdtemp, readFile, rm } from 'node:fs/promises'
import { request as rawRequest, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { openAccounts, type Accounts } from '../../src/gateway/accounts'
import { createReaders, type Readers } from '../../src/gateway/readers'
import { newToken } from '../../src/gateway/secrets'
import { createGateway } from '../../src/gateway/server'
import { createApp } from '../../src/server/app'
import { openDatabase } from '../../src/server/database'

let directory: string
let accounts: Accounts
let readers: Readers
let server: Server
let origin = ''
type Member = { id: string; cookie: string }
let ann: Member
let bo: Member
const hostSettings = { NCBI_EMAIL: 'host@example.test', LLM_PROVIDER: 'fake', ZOTERO_LOCAL_API: 'on', READER_ARCHIVE_DIR: '/nowhere' }

const call = (person: Member | null, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => fetch(origin + path, {
  method, redirect: 'manual',
  headers: {
    ...(person ? { cookie: person.cookie } : {}), ...(method === 'GET' ? {} : { origin }),
    ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers,
  },
  body: body === undefined ? undefined : JSON.stringify(body),
})
const form = (path: string, fields: Record<string, string>, headers: Record<string, string> = {}) =>
  fetch(origin + path, { method: 'POST', redirect: 'manual', headers: { origin, ...headers }, body: new URLSearchParams(fields) })
async function join_(email: string, name: string, owner = false): Promise<Member> {
  const answer = await form(`/join/${accounts.invite(email, owner)}`, { name, password: newToken() })
  expect(answer.status).toBe(303)
  const set = answer.headers.get('set-cookie') ?? ''
  expect(set).toMatch(/HttpOnly/)
  expect(set).toMatch(/SameSite=Lax/)
  const cookie = set.split(';')[0]
  return { cookie, id: (await (await call({ id: '', cookie }, 'GET', '/api/account')).json() as { id: string }).id }
}
const library = (person: Member) => join(directory, 'people', person.id, 'library')
function dump(person: Member) {
  const db = new Database(join(library(person), 'library.sqlite'), { readonly: true })
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '%fts%' ORDER BY name").pluck().all() as string[]
  const all = JSON.stringify(tables.map((name) => [name, db.prepare(`SELECT * FROM "${name}"`).all()]))
  db.close()
  return all
}

beforeAll(async () => {
  Object.assign(process.env, hostSettings)
  directory = await mkdtemp(join(tmpdir(), 'reader-gateway-'))
  accounts = openAccounts(directory)
  readers = createReaders({ directory, masterKey: randomBytes(32) })
  server = createGateway({ accounts, readers, origin: () => origin || 'http://127.0.0.1' })
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  const address = server.address()
  if (typeof address !== 'object' || !address) throw new Error('No address')
  origin = `http://127.0.0.1:${address.port}`
  ann = await join_('ann@example.test', 'Ann', true)
  bo = await join_('bo@example.test', 'Bo <script>')
}, 60_000)
afterAll(async () => {
  for (const name of Object.keys(hostSettings)) delete process.env[name]
  server.close()
  await readers.close()
  server.closeAllConnections()
  accounts.close()
  await rm(directory, { recursive: true, force: true })
})

async function allRoutes() {
  const scratch = await mkdtemp(join(tmpdir(), 'reader-routes-'))
  const database = openDatabase(scratch)
  const routes = createApp(database.db, scratch).routes.filter(({ path, method }) => path.startsWith('/api/') && !path.includes('*') && method !== 'ALL')
  database.close()
  await rm(scratch, { recursive: true, force: true })
  return [...new Map(routes.map(({ method, path }) => [`${method} ${path}`, { method, path }])).values()]
}

it('answers nothing without a session, on every route', async () => {
  const routes = await allRoutes()
  expect(routes.length).toBeGreaterThan(70)
  for (const { method, path } of routes) {
    for (const cookie of ['', `reader-session=${newToken()}`]) {
      const answer = await call(null, method, path.replace(/:\w+(\{[^}]*\})?/g, '01J00000000000000000000000'), undefined, cookie ? { cookie } : {})
      expect([method, path, answer.status]).toEqual([method, path, 401])
    }
  }
  const home = await call(null, 'GET', '/')
  expect([home.status, home.headers.get('location')]).toEqual([302, '/sign-in'])
}, 60_000)

it('keeps every record apart, whatever ids and methods another person sends', async () => {
  const create = async (path: string, body: unknown) => (await (await call(ann, 'POST', path, body)).json() as { id: string }).id
  const paper = await create('/api/references', { title: 'Private cohort', authors: ['Ann'], journal: null, year: 2024, doi: null, pmid: null, pmcid: null, abstract: null })
  const project = await create('/api/projects', { name: 'Private project', targetJournal: null, cslStyle: 'ama' })
  const note = await create(`/api/papers/${paper}/notes`, { bodyMd: 'Private note', noteType: 'paper' })
  expect(paper && project && note).toBeTruthy()
  expect(await (await call(bo, 'GET', '/api/papers')).json()).toEqual([])
  expect(await (await call(bo, 'GET', '/api/notes/all')).json()).toEqual([])
  expect(await (await call(bo, 'GET', '/api/projects')).json()).toEqual([])

  const before = dump(ann)
  let tried = 0
  for (const { method, path } of await allRoutes()) {
    if (!path.includes(':')) continue
    for (const id of [paper, project, note]) {
      const answer = await call(bo, method, path.replace(/:\w+(\{[^}]*\})?/g, id), method === 'GET' || method === 'DELETE' ? undefined : {})
      expect((await answer.text()).includes('Private')).toBe(false)
      tried += 1
    }
  }
  expect(tried).toBeGreaterThan(100)
  expect(dump(ann)).toBe(before)
  expect((await call(ann, 'GET', `/api/papers/${paper}`)).status).toBe(200)
  expect((await call(bo, 'GET', `/api/papers/${paper}`)).status).toBe(404)
}, 120_000)

it('chooses the Reader from the session only, and a Reader answers only the gateway', async () => {
  const { port, secret, done } = await readers.use(ann.id)
  done()
  expect((await fetch(`http://127.0.0.1:${port}/api/papers`)).status).toBe(403)
  expect((await fetch(`http://127.0.0.1:${port}/api/papers`, { headers: { 'x-reader-gateway': newToken() } })).status).toBe(403)
  const forged = { 'x-reader-gateway': secret, 'x-forwarded-for': '1.2.3.4', 'x-reader-person': ann.id, host: new URL(origin).host }
  expect(await (await call(bo, 'GET', '/api/papers', undefined, forged)).json()).toEqual([])
  expect(await (await call(bo, 'GET', `/api/papers?person=${ann.id}`)).json()).toEqual([])
})

it('refuses another address, another site, and unusual paths', async () => {
  for (const headers of [{ origin: 'https://evil.example' }, { origin: 'null' }]) {
    expect((await call(ann, 'POST', '/api/projects', { name: 'Forged', targetJournal: null, cslStyle: 'ama' }, headers)).status).toBe(403)
    expect((await form('/people/invite', { email: 'x@example.test' }, { cookie: ann.cookie, ...headers })).status).toBe(403)
  }
  const raw = (path: string, headers: Record<string, string>) => new Promise<number | undefined>((resolve, reject) => {
    const { hostname, port } = new URL(origin)
    rawRequest({ hostname, port, path, headers: { host: new URL(origin).host, ...headers } }, (answer) => { answer.resume(); resolve(answer.statusCode) }).once('error', reject).end()
  })
  expect(await raw('/', { host: 'evil.example', cookie: ann.cookie })).toBe(421)
  expect(await raw('http://evil.example/api/papers', { cookie: ann.cookie })).toBe(400)
  expect(await raw('//evil.example/api/papers', {})).not.toBe(200)
  expect(await raw('/sign-in/../api/papers', {})).toBe(401)
})

it('gives nobody the settings of the host, and encrypts each Claude key for one person', async () => {
  expect(await (await call(bo, 'GET', '/api/contact')).json()).toEqual({ email: null, source: null })
  const settings = async (person: Member) => await (await call(person, 'GET', '/api/ai/settings')).json() as { connection: { source: string | null; keyHint: string | null } }
  expect((await settings(bo)).connection.source).toBeNull()
  expect(await (await call(bo, 'GET', '/api/storage')).json()).toMatchObject({ archives: null })

  const key = `sk-ant-${newToken()}`
  expect((await call(ann, 'PUT', '/api/ai/connection', { apiKey: key, model: 'claude-opus-5-5' })).status).toBe(200)
  expect((await settings(ann)).connection).toMatchObject({ source: 'saved', keyHint: key.slice(-4) })
  expect((await settings(bo)).connection).toMatchObject({ source: null, keyHint: null })
  const file = 'ai-credentials.json'
  expect((await readFile(join(library(ann), file), 'utf8')).includes(key)).toBe(false)
  // Even a copied file is useless to another person's Reader.
  await copyFile(join(library(ann), file), join(library(bo), file))
  expect((await settings(bo)).connection.source).toBeNull()
  await call(ann, 'PUT', '/api/contact', { email: 'ann@example.test' })
  expect(await (await call(bo, 'GET', '/api/contact')).json()).toEqual({ email: null, source: null })

  // An NCBI key is kept for one person, encrypted. A model on the server's localhost belongs to the host.
  const ncbiKey = 'abcdef0123456789abcdef0123456789abcd'
  expect((await call(ann, 'PUT', '/api/contact/ncbi-key', { apiKey: ncbiKey })).status).toBe(200)
  expect(await (await call(ann, 'GET', '/api/contact/services')).json()).toMatchObject({ ncbiKey: { source: 'saved' } })
  expect(await (await call(bo, 'GET', '/api/contact/services')).json()).toMatchObject({ ncbiKey: { source: null } })
  expect((await readFile(join(library(ann), 'ncbi-api-key.json'), 'utf8')).includes(ncbiKey)).toBe(false)
  expect((await call(ann, 'PUT', '/api/ai/local-model', { baseUrl: 'http://127.0.0.1:11434/v1', model: 'llama3.2' })).status).toBe(403)
  expect((await call(ann, 'POST', '/api/ai/local-model/test', { baseUrl: 'http://127.0.0.1:11434/v1' })).status).toBe(403)
})

it('lets only the owner manage people, escapes names, and stops the Reader of an account that is turned off', async () => {
  expect((await call(bo, 'GET', '/people')).status).toBe(403)
  expect((await form(`/people/${ann.id}/disable`, {}, { cookie: bo.cookie })).status).toBe(403)
  expect((await form('/people/invite', { email: 'x@example.test' }, { cookie: bo.cookie })).status).toBe(403)
  expect((await form(`/people/${ann.id}/disable`, {}, { cookie: ann.cookie })).status).toBe(400)
  const list = await (await call(ann, 'GET', '/people')).text()
  expect(list).toContain('Bo &lt;script&gt;')
  expect(list).not.toContain('<script>')
  const invited = await form('/people/invite', { email: 'cy@example.test' }, { cookie: ann.cookie })
  expect(await invited.text()).toMatch(/\/join\/[\w-]{43}/)

  await call(bo, 'GET', '/api/papers')
  expect(readers.running()).toContain(bo.id)
  expect((await form(`/people/${bo.id}/disable`, {}, { cookie: ann.cookie })).status).toBe(303)
  expect(readers.running()).not.toContain(bo.id)
  expect((await call(bo, 'GET', '/api/papers')).status).toBe(401)
}, 30_000)

it('limits guessing and signs out for good', async () => {
  const statuses = []
  for (let attempt = 0; attempt < 6; attempt += 1) statuses.push((await form('/sign-in', { email: 'ann@example.test', password: newToken() })).status)
  expect(statuses).toEqual([401, 401, 401, 401, 401, 429])
  expect((await form('/sign-out', {}, { cookie: ann.cookie })).status).toBe(204)
  expect((await call(ann, 'GET', '/api/papers')).status).toBe(401)
}, 30_000)
