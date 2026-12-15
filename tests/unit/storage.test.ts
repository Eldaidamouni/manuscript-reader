import Database from 'better-sqlite3'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'

import { paperSchema, noteSchema } from '../../src/shared/library'
import { outlineNodeSchema, projectSchema } from '../../src/shared/projects'
import { readerStorageSchema } from '../../src/shared/storage'
import { getConfiguredProvider } from '../../src/server/adapters/llm'
import { createApp } from '../../src/server/app'
import { openDatabase } from '../../src/server/database'
import { createStorageService } from '../../src/server/storage-api'

type TestApp = ReturnType<typeof createApp>
const origin = 'http://127.0.0.1'

async function withLibraries(run: (create: (name: string) => ReturnType<typeof openDatabase>, directory: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'reader-m6-'))
  const opened: ReturnType<typeof openDatabase>[] = []
  const create = (name: string) => {
    const database = openDatabase(join(root, name))
    opened.push(database)
    return database
  }
  try { await run(create, root) } finally {
    for (const database of opened) database.close()
    await rm(root, { recursive: true, force: true })
  }
}

function jsonRequest(app: TestApp, method: 'GET' | 'POST' | 'PUT' | 'PATCH', path: string, body?: unknown) {
  return app.request(origin + path, {
    method,
    headers: { 'Content-Type': 'application/json', Origin: origin },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

async function upload(app: TestApp, path: string, data: Buffer<ArrayBuffer>, name: string) {
  const form = new FormData()
  form.set('file', new File([data], name))
  return app.request(origin + path, { method: 'POST', headers: { Origin: origin }, body: form })
}

async function archive(app: TestApp) {
  const response = await jsonRequest(app, 'GET', '/api/storage/archive')
  expect(response.status).toBe(200)
  expect(response.headers.get('Content-Disposition')).toContain('reader-library.reader.gz')
  return Buffer.from(await response.arrayBuffer())
}

describe('M6 storage', () => {
  it('uses a consistent archive to restore PDF bytes, tags, linked notes, FTS and draft history', () => withLibraries(async (create) => {
    const source = create('source')
    const target = create('target')
    const options = { getProvider: () => getConfiguredProvider({ LLM_PROVIDER: 'fake' }) }
    const original = createApp(source.db, source.dataDirectory, options)
    const restored = createApp(target.db, target.dataDirectory, options)
    const bytes = await readFile(new URL('../fixtures/cardiology.pdf', import.meta.url))
    const imported = await upload(original, '/api/papers/import', bytes, 'cardiology.pdf')
    const paper = paperSchema.parse(await imported.json())
    const paperPath = '/api/papers/' + paper.id
    const highlightResponse = await jsonRequest(original, 'POST', paperPath + '/highlights', {
      pageNumber: 1, color: 'yellow', quote: 'stable coronary artery disease', kind: 'text',
      rects: [{ left: 0.1, top: 0.1, right: 0.2, bottom: 0.2 }],
    })
    const highlight = await highlightResponse.json() as { id: string }
    const noteResponse = await jsonRequest(original, 'POST', paperPath + '/notes', {
      highlightId: highlight.id, noteType: 'claim', bodyMd: 'Archivable zephyrclaim.', tags: ['Archive tag'],
    })
    const note = noteSchema.parse(await noteResponse.json())
    expect(note.tags).toEqual(['Archive tag'])
    const asked = await jsonRequest(original, 'POST', paperPath + '/ask', { question: 'What does this study report?', scope: 'paper' })
    expect(await asked.text()).toContain('event: answer')

    const project = projectSchema.parse(await (await jsonRequest(original, 'POST', '/api/projects', { name: 'Portable project' })).json())
    const projectRoute = '/api/projects/' + project.id
    await jsonRequest(original, 'PUT', projectRoute + '/papers', { paperIds: [paper.id] })
    const section = outlineNodeSchema.parse(await (await jsonRequest(original, 'POST', projectRoute + '/outline', { title: 'Results' })).json())
    const node = outlineNodeSchema.parse(await (await jsonRequest(original, 'POST', projectRoute + '/outline', {
      title: 'Primary outcome', parentId: section.id,
    })).json())
    const nodeRoute = projectRoute + '/outline/' + node.id
    await jsonRequest(original, 'PUT', nodeRoute + '/notes', { noteIds: [note.id] })
    await jsonRequest(original, 'PATCH', nodeRoute, { draftMd: 'First draft' })
    await jsonRequest(original, 'PATCH', nodeRoute, { draftMd: 'Second draft' })

    const packed = await archive(original)
    const response = await upload(restored, '/api/storage/restore', packed, 'reader-library.reader.gz')
    const snapshot = await response.json()
    expect(snapshot).not.toHaveProperty('error')
    expect(response.status).toBe(200)
    expect(readerStorageSchema.parse(snapshot).restoreAvailable).toBe(false)
    for (const path of [paperPath, paperPath + '/highlights', paperPath + '/notes', paperPath + '/ask', '/api/ai/settings', projectRoute, nodeRoute + '/versions']) {
      expect(await (await jsonRequest(restored, 'GET', path)).json()).toEqual(await (await jsonRequest(original, 'GET', path)).json())
    }
    const downloaded = await jsonRequest(restored, 'GET', paperPath + '/pdf')
    expect(Buffer.from(await downloaded.arrayBuffer())).toEqual(bytes)
    expect(await (await jsonRequest(restored, 'GET', '/api/papers?q=zephyrclaim')).json()).toEqual([paper])
    expect(target.db.$client.pragma('foreign_key_check')).toEqual([])
  }))

  it('never replaces an existing library, even if its only data is a standalone note', () => withLibraries(async (create) => {
    const source = create('source')
    const target = create('target')
    const empty = createApp(source.db, source.dataDirectory)
    const populated = createApp(target.db, target.dataDirectory)
    const added = await jsonRequest(populated, 'POST', '/api/notes', { noteType: 'free', bodyMd: 'Keep this standalone note.' })
    expect(added.status).toBe(201)
    const expected = await added.json()
    const status = await jsonRequest(populated, 'GET', '/api/storage')
    expect(readerStorageSchema.parse(await status.json()).restoreAvailable).toBe(false)

    const denied = await upload(populated, '/api/storage/restore', await archive(empty), 'reader-library.reader.gz')
    expect(denied.status).toBe(409)
    expect(await (await jsonRequest(populated, 'GET', '/api/notes')).json()).toEqual([expected])
  }))

  it('rejects corrupted bytes and a consistently hashed but incompatible SQLite schema before applying any data', () => withLibraries(async (create, directory) => {
    const source = create('source')
    const target = create('target')
    const sourceApp = createApp(source.db, source.dataDirectory)
    const targetApp = createApp(target.db, target.dataDirectory)
    await jsonRequest(sourceApp, 'POST', '/api/notes', { noteType: 'free', bodyMd: 'Payload to keep out.' })

    const raw = gunzipSync(await archive(sourceApp))
    const damaged = Buffer.from(raw)
    damaged[damaged.length - 1] ^= 1
    const corrupt = await upload(targetApp, '/api/storage/restore', gzipSync(damaged), 'corrupt.reader.gz')
    expect(corrupt.status).toBe(422)
    expect(await corrupt.json()).toMatchObject({ error: expect.stringContaining('SHA-256') })

    const headerSize = Buffer.byteLength('READER-ARCHIVE\u0001') + 4
    const oldLength = raw.readUInt32BE(headerSize - 4)
    const imported = join(directory, 'foreign.sqlite')
    await writeFile(imported, raw.subarray(headerSize + oldLength))
    const unrecognized = new Database(imported)
    try { unrecognized.exec('CREATE TABLE incompatible_metadata (id TEXT)') } finally { unrecognized.close() }

    const foreignDatabase = await readFile(imported)
    const oldManifest = JSON.parse(raw.subarray(headerSize, headerSize + oldLength).toString('utf8')) as {
      version: number; database: { bytes: number; sha256: string }; pdfs: unknown[];
    }
    const manifest = Buffer.from(JSON.stringify({
      ...oldManifest,
      database: { bytes: foreignDatabase.length, sha256: createHash('sha256').update(foreignDatabase).digest('hex') },
    }))
    const header = Buffer.from(raw.subarray(0, headerSize))
    header.writeUInt32BE(manifest.length, headerSize - 4)
    const incompatible = await upload(targetApp, '/api/storage/restore', gzipSync(Buffer.concat([header, manifest, foreignDatabase])), 'foreign.reader.gz')
    expect(incompatible.status).toBe(422)
    expect(await incompatible.json()).toMatchObject({ error: expect.stringContaining('incompatible') })
    expect(await (await jsonRequest(targetApp, 'GET', '/api/notes')).json()).toEqual([])
    expect(readerStorageSchema.parse(await (await jsonRequest(targetApp, 'GET', '/api/storage')).json()).restoreAvailable).toBe(true)
  }))

  it('creates one daily startup backup, retains fourteen snapshots and does not touch unrelated files', () => withLibraries(async (create) => {
    const library = create('library')
    const storage = createStorageService(library.db.$client, library.dataDirectory)
    const app = createApp(library.db, library.dataDirectory, { storage })
    storage.start()
    await storage.stop()
    storage.start()
    await storage.stop()
    expect((await storage.status()).backups).toHaveLength(1)
    const directory = join(library.dataDirectory, 'backups')
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'personal.sqlite'), 'Unrelated file')
    for (let index = 0; index < 15; index += 1) await storage.backup()
    const api = await jsonRequest(app, 'POST', '/api/storage/backup')
    expect(api.status).toBe(200)
    const result = readerStorageSchema.parse(await api.json())
    expect(result.warning).toBeNull()
    expect(result.backups).toHaveLength(14)
    expect(await readdir(directory)).toContain('personal.sqlite')
    expect((await stat(join(directory, result.backups[0].name))).mode & 0o777).toBe(0o600)
    const copy = new Database(join(directory, result.backups[0].name), { readonly: true, fileMustExist: true })
    try { expect(copy.pragma('integrity_check')).toEqual([{ integrity_check: 'ok' }]) } finally { copy.close() }
  }))

  it('saves a restorable archive to a second folder each week, keeps four, and never includes the API key', () => withLibraries(async (create, root) => {
    const library = create('library')
    const folder = join(root, 'synced folder')
    const storage = createStorageService(library.db.$client, library.dataDirectory, folder)
    const app = createApp(library.db, library.dataDirectory, { storage })
    await storage.saveArchive(true)
    expect((await storage.status()).archives).toEqual({ directory: folder, entries: [], source: 'environment' })

    const bytes = await readFile(new URL('../fixtures/cardiology.pdf', import.meta.url))
    const paper = paperSchema.parse(await (await upload(app, '/api/papers/import', bytes, 'cardiology.pdf')).json())
    const key = 'sk-ant-fixture-never-archived'
    await writeFile(join(library.dataDirectory, 'ai-credentials.json'), JSON.stringify({ apiKey: key, model: 'fixture' }))
    await storage.saveArchive(true)
    const saved = readerStorageSchema.parse(await (await jsonRequest(app, 'GET', '/api/storage')).json())
    expect(saved.warning).toBeNull()
    expect(saved.archives?.entries).toHaveLength(1)
    const [entry] = saved.archives?.entries ?? []
    const path = join(folder, entry.name)
    const data = await readFile(path)
    expect(gunzipSync(data).includes(key)).toBe(false)
    expect((await stat(path)).mode & 0o777).toBe(0o600)

    // Not due again until a week has passed.
    const { mtimeMs } = await stat(path)
    await storage.saveArchive(true)
    expect((await stat(path)).mtimeMs).toBe(mtimeMs)
    const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000)
    await utimes(path, eightDaysAgo, eightDaysAgo)
    for (const day of ['01', '02', '03', '04', '05']) {
      const older = join(folder, `reader-library-2020-01-${day}.reader.gz`)
      await writeFile(older, 'older')
      await utimes(older, eightDaysAgo, eightDaysAgo)
    }
    await writeFile(join(folder, 'holiday.jpg'), 'Unrelated file')
    await storage.saveArchive(true)
    expect((await stat(path)).mtimeMs).toBeGreaterThan(eightDaysAgo.getTime() + 1000)
    expect((await readdir(folder)).sort()).toEqual(['holiday.jpg', 'reader-library-2020-01-03.reader.gz',
      'reader-library-2020-01-04.reader.gz', 'reader-library-2020-01-05.reader.gz', entry.name].sort())

    const target = create('target')
    const restored = createApp(target.db, target.dataDirectory)
    expect((await upload(restored, '/api/storage/restore', await readFile(path), entry.name)).status).toBe(200)
    expect(await (await jsonRequest(restored, 'GET', '/api/papers')).json()).toEqual([paper])
  }))

  it('keeps the archive folder chosen in Settings, checks it, and leaves one from .env alone', () => withLibraries(async (create, root) => {
    const library = create('library')
    const storage = createStorageService(library.db.$client, library.dataDirectory, null)
    const app = createApp(library.db, library.dataDirectory, { storage })
    const choose = (directory: unknown) => jsonRequest(app, 'PUT', '/api/storage/archive-folder', { directory })
    expect((await storage.status()).archives).toBeNull()

    for (const wrong of ['relative/folder', join(library.dataDirectory, 'archives'), library.dataDirectory, '']) {
      const refused = await choose(wrong)
      expect(refused.status, wrong).toBe(400)
      expect(await refused.json()).toMatchObject({ error: expect.stringMatching(/folder/) })
    }
    const folder = join(root, 'Synced', 'Reader Archives')
    const chosen = await choose(folder)
    expect(chosen.status).toBe(200)
    expect(readerStorageSchema.parse(await chosen.json()).archives).toEqual({ directory: folder, entries: [], source: 'saved' })
    expect((await stat(folder)).isDirectory()).toBe(true)

    // It is kept for the next start, and the archive goes there.
    const restarted = createStorageService(library.db.$client, library.dataDirectory, null)
    const bytes = await readFile(new URL('../fixtures/cardiology.pdf', import.meta.url))
    await upload(app, '/api/papers/import', bytes, 'cardiology.pdf')
    await restarted.saveArchive()
    expect((await restarted.status()).archives).toMatchObject({ directory: folder, source: 'saved', entries: [expect.anything()] })
    expect((await stat(join(library.dataDirectory, 'archive-folder.json'))).mode & 0o777).toBe(0o600)

    const off = await choose(null)
    expect(readerStorageSchema.parse(await off.json()).archives).toBeNull()
    expect(await readdir(folder)).toHaveLength(1)

    const fromEnvironment = createStorageService(library.db.$client, library.dataDirectory, join(root, 'from env'))
    const configured = createApp(library.db, library.dataDirectory, { storage: fromEnvironment })
    const kept = await jsonRequest(configured, 'PUT', '/api/storage/archive-folder', { directory: folder })
    expect(kept.status).toBe(409)
    expect((await fromEnvironment.status()).archives).toMatchObject({ directory: join(root, 'from env'), source: 'environment' })
  }))

  it('does not let a Reader behind the shared sign-in choose a folder on the server', () => withLibraries(async (create, root) => {
    const library = create('library')
    const previous = process.env.READER_GATEWAY_SECRET
    process.env.READER_GATEWAY_SECRET = 'gateway-secret-for-test'
    try {
      const app = createApp(library.db, library.dataDirectory)
      expect((await jsonRequest(app, 'PUT', '/api/storage/archive-folder', { directory: join(root, 'anywhere') })).status).toBe(403)
    } finally {
      if (previous === undefined) delete process.env.READER_GATEWAY_SECRET
      else process.env.READER_GATEWAY_SECRET = previous
    }
  }))

  it('warns when the archive folder is unavailable and leaves no partial file', () => withLibraries(async (create, root) => {
    const library = create('library')
    const blocked = join(root, 'not-a-folder')
    await writeFile(blocked, 'This is a file')
    const storage = createStorageService(library.db.$client, library.dataDirectory, blocked)
    const app = createApp(library.db, library.dataDirectory, { storage })
    await jsonRequest(app, 'POST', '/api/notes', { noteType: 'free', bodyMd: 'Something to keep.' })
    const result = readerStorageSchema.parse(await (await jsonRequest(app, 'POST', '/api/storage/archive')).json())
    expect(result.warning).toMatch(/could not save the weekly library archive/)
    expect((await readdir(library.dataDirectory)).filter((name) => name.startsWith('.reader-archive'))).toEqual([])
  }))
})
