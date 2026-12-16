import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { ulid } from 'ulid'
import { describe, expect, it } from 'vitest'

import { manuscriptSchema, projectDetailsSchema, projectSchema } from '../../src/shared/projects'
import { createApp } from '../../src/server/app'
import { openDatabase, type ReaderDatabase } from '../../src/server/database'
import { draftVersions, outlineNodes, papers } from '../../src/server/schema'

type TestApp = ReturnType<typeof createApp>
const origin = 'http://127.0.0.1'

async function withDatabase(run: (database: ReturnType<typeof openDatabase>) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'reader-m55-'))
  const database = openDatabase(join(root, 'library'))
  try {
    await run(database)
  } finally {
    database.close()
    await rm(root, { recursive: true, force: true })
  }
}

function request(app: TestApp, method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', path: string, value?: unknown) {
  return app.request(origin + path, {
    method,
    headers: { 'Content-Type': 'application/json', Origin: origin },
    body: value === undefined ? undefined : JSON.stringify(value),
  })
}

/** A paper as the owner's library has most of them: no citation key yet. */
function addPaper(db: ReaderDatabase, title: string, family = 'Senior', citekey: string | null = null) {
  const id = ulid()
  const now = new Date()
  db.insert(papers).values({
    id, title, authors: [family + ', A'], year: 2020, abstract: null, citekey,
    aiPolicy: 'cloud_ok', readStatus: 'reading', hasTextLayer: true, pageCount: 1, createdAt: now, updatedAt: now,
  }).run()
  return id
}

async function setUp(app: TestApp, db: ReaderDatabase) {
  const project = projectSchema.parse(await (await request(app, 'POST', '/api/projects', { name: 'Atrial markers' })).json())
  const route = '/api/projects/' + project.id
  const cited = addPaper(db, 'Troponin and risk', 'Estrella')
  const other = addPaper(db, 'Other markers', 'Other')
  expect((await request(app, 'PUT', route + '/papers', { paperIds: [cited, other] })).status).toBe(200)
  return { route, cited, other }
}

async function citekeys(app: TestApp, route: string, paperIds: string[]) {
  return request(app, 'POST', route + '/citekeys', { paperIds })
}

async function save(app: TestApp, route: string, markdown: string) {
  const current = manuscriptSchema.parse(await (await request(app, 'GET', route + '/manuscript')).json())
  const response = await request(app, 'PUT', route + '/manuscript', { markdown, expectedVersion: current.version })
  expect(response.status).toBe(200)
  return manuscriptSchema.parse(await response.json())
}

describe('M55 citation keys for the Cite picker', () => {
  it('gives a project paper its key once and never changes it', () => withDatabase(async ({ db, dataDirectory }) => {
    const app = createApp(db, dataDirectory)
    const { route, cited } = await setUp(app, db)
    const first = await citekeys(app, route, [cited])
    expect(first.status).toBe(200)
    const body = await first.json() as { citekeys: { paperId: string; citekey: string }[] }
    expect(body.citekeys).toEqual([{ paperId: cited, citekey: 'estrella2020troponin' }])
    expect(await (await citekeys(app, route, [cited])).json()).toEqual(body)
    expect(db.select({ key: papers.citekey }).from(papers).where(eq(papers.id, cited)).get()?.key).toBe('estrella2020troponin')
  }))

  it('refuses a paper that is not in the project, and changes nothing', () => withDatabase(async ({ db, dataDirectory }) => {
    const app = createApp(db, dataDirectory)
    const { route } = await setUp(app, db)
    const outside = addPaper(db, 'Outside paper', 'Outside')
    const response = await citekeys(app, route, [outside])
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: 'Only papers in this project can be cited.' })
    expect(db.select({ key: papers.citekey }).from(papers).where(eq(papers.id, outside)).get()?.key).toBeNull()
  }))

  it('a citation inserted with the picker raises no check about the project', () => withDatabase(async ({ db, dataDirectory }) => {
    const app = createApp(db, dataDirectory)
    const { route, cited } = await setUp(app, db)
    const [{ citekey }] = ((await (await citekeys(app, route, [cited])).json()) as { citekeys: { citekey: string }[] }).citekeys
    const saved = await save(app, route, `## Introduction\n\nTroponin C predicted risk [@${citekey}].\n`)
    expect(saved.issues.filter(({ code }) => code === 'not-in-project')).toEqual([])
  }))
})

describe('M55 asking before a cited paper goes', () => {
  it('removing a cited paper from the project asks first with the count, and removes it once confirmed', () => withDatabase(async ({ db, dataDirectory }) => {
    const app = createApp(db, dataDirectory)
    const { route, cited, other } = await setUp(app, db)
    const [{ citekey }] = ((await (await citekeys(app, route, [cited])).json()) as { citekeys: { citekey: string }[] }).citekeys
    await save(app, route, `## Introduction\n\nOne [@${citekey}]. Two [@${citekey}; @other]. Three @${citekey}.\n`)

    const asked = await request(app, 'PUT', route + '/papers', { paperIds: [other] })
    expect(asked.status).toBe(409)
    expect(await asked.json()).toEqual({
      error: 'This paper is cited in Write. Removing it leaves its citations without a number.',
      cited: [{ paperId: cited, citedCount: 3 }],
    })
    const unchanged = projectDetailsSchema.parse(await (await request(app, 'GET', route)).json())
    expect(unchanged.papers.map(({ id }) => id).sort()).toEqual([cited, other].sort())

    // Removing a paper that is not cited, and adding one, ask nothing.
    expect((await request(app, 'PUT', route + '/papers', { paperIds: [cited] })).status).toBe(200)
    expect((await request(app, 'PUT', route + '/papers', { paperIds: [cited, other] })).status).toBe(200)

    const removed = await request(app, 'PUT', route + '/papers', { paperIds: [other], confirm: true })
    expect(removed.status).toBe(200)
    expect(projectDetailsSchema.parse(await removed.json()).papers.map(({ id }) => id)).toEqual([other])
  }))

  it('counts citations in a project whose old outline was never opened, without folding it', () => withDatabase(async ({ db, dataDirectory }) => {
    const app = createApp(db, dataDirectory)
    const { route, cited, other } = await setUp(app, db)
    db.update(papers).set({ citekey: 'estrella2020troponin' }).where(eq(papers.id, cited)).run()
    const section = await (await request(app, 'POST', route + '/outline', { title: 'Introduction' })).json() as { id: string }
    expect((await request(app, 'PATCH', route + '/outline/' + section.id, { draftMd: 'Risk [@estrella2020troponin].' })).status).toBe(200)

    const asked = await request(app, 'PUT', route + '/papers', { paperIds: [other] })
    expect(asked.status).toBe(409)
    expect(await asked.json()).toMatchObject({ cited: [{ paperId: cited, citedCount: 1 }] })
    // Still not folded: the outline takes changes.
    expect((await request(app, 'POST', route + '/outline', { title: 'Methods' })).status).toBe(201)
  }))

  it('deleting a cited paper permanently asks first, and its key is never given to another paper', () => withDatabase(async ({ db, dataDirectory }) => {
    const app = createApp(db, dataDirectory)
    const { route, cited } = await setUp(app, db)
    const [{ citekey }] = ((await (await citekeys(app, route, [cited])).json()) as { citekeys: { citekey: string }[] }).citekeys
    await save(app, route, `## Introduction\n\nOne [@${citekey}]. Two [@${citekey}].\n`)
    expect((await request(app, 'DELETE', '/api/papers/' + cited)).status).toBe(204)

    const asked = await request(app, 'DELETE', '/api/deleted/papers/' + cited)
    expect(asked.status).toBe(409)
    expect(await asked.json()).toEqual({
      error: 'This paper is cited 2 times in Write. Deleting it permanently leaves those citations without a number.',
      citedCount: 2,
    })
    expect(db.select({ id: papers.id }).from(papers).where(eq(papers.id, cited)).get()).toBeDefined()

    expect((await request(app, 'DELETE', '/api/deleted/papers/' + cited + '?confirm=true')).status).toBe(204)
    expect(db.select({ id: papers.id }).from(papers).where(eq(papers.id, cited)).get()).toBeUndefined()

    // A later paper with the same author, year and first title word does not take the cited key.
    const twin = addPaper(db, 'Troponin again', 'Estrella')
    const projectPapers = projectDetailsSchema.parse(await (await request(app, 'GET', route)).json()).papers.map(({ id }) => id)
    expect((await request(app, 'PUT', route + '/papers', { paperIds: [...projectPapers, twin] })).status).toBe(200)
    const given = ((await (await citekeys(app, route, [twin])).json()) as { citekeys: { citekey: string }[] }).citekeys[0].citekey
    expect(given).not.toBe(citekey)
    expect(given).toBe(citekey + '-2')
  }))

  it('a key still cited in a History copy or an old draft version is never given to another paper', () => withDatabase(async ({ db, dataDirectory }) => {
    const app = createApp(db, dataDirectory)
    const { route, cited, other } = await setUp(app, db)
    const [{ citekey }] = ((await (await citekeys(app, route, [cited])).json()) as { citekeys: { citekey: string }[] }).citekeys
    expect(citekey).toBe('estrella2020troponin')
    await save(app, route, `## Results\n\nRisk rose [@${citekey}].\n`)
    // The page loses the citation; History keeps the citing text as a copy.
    const current = manuscriptSchema.parse(await (await request(app, 'GET', route + '/manuscript')).json())
    const dropped = await request(app, 'PUT', route + '/manuscript', { markdown: '## Results\n\nRisk rose.\n', expectedVersion: current.version, snapshot: 'before-replace' })
    expect(dropped.status).toBe(200)

    // Nothing asks now: the current text no longer cites it.
    expect((await request(app, 'PUT', route + '/papers', { paperIds: [other] })).status).toBe(200)
    expect((await request(app, 'DELETE', '/api/papers/' + cited)).status).toBe(204)
    expect((await request(app, 'DELETE', '/api/deleted/papers/' + cited)).status).toBe(204)

    const twin = addPaper(db, 'Troponin again', 'Estrella')
    expect((await request(app, 'PUT', route + '/papers', { paperIds: [other, twin] })).status).toBe(200)
    const given = ((await (await citekeys(app, route, [twin])).json()) as { citekeys: { citekey: string }[] }).citekeys[0].citekey
    expect(given).toBe(citekey + '-2')

    // Restoring the old copy brings back a citation that points at no paper, not at the new one.
    const versions = await (await request(app, 'GET', route + '/manuscript/versions')).json() as { id: string; reason: string }[]
    const copy = versions.find(({ reason }) => reason === 'before-replace')
    const before = manuscriptSchema.parse(await (await request(app, 'GET', route + '/manuscript')).json())
    expect((await request(app, 'POST', route + '/manuscript/restore', { versionId: copy?.id, expectedVersion: before.version })).status).toBe(200)
    const restored = manuscriptSchema.parse(await (await request(app, 'GET', route + '/manuscript')).json())
    expect(restored.markdown).toContain(`Risk rose [@${citekey}].`)
    expect(db.select({ id: papers.id }).from(papers).where(eq(papers.citekey, citekey)).all()).toEqual([])

    // The same for a key that only an old outline draft version still cites.
    const nodeId = ulid()
    const now = new Date()
    const projectId = route.split('/').at(-1) as string
    db.insert(outlineNodes).values({ id: nodeId, projectId, title: 'Methods', position: 0, draftMd: '', createdAt: now, updatedAt: now }).run()
    db.insert(draftVersions).values({ id: ulid(), nodeId, version: 1, draftMd: 'Kept [@senior2020kept].', createdAt: now, updatedAt: now }).run()
    const later = addPaper(db, 'Kept markers', 'Senior')
    expect((await request(app, 'PUT', route + '/papers', { paperIds: [other, twin, later] })).status).toBe(200)
    const laterKey = ((await (await citekeys(app, route, [later])).json()) as { citekeys: { citekey: string }[] }).citekeys[0].citekey
    expect(laterKey).toBe('senior2020kept-2')
  }))

  it('a paper that is not cited is deleted permanently without asking', () => withDatabase(async ({ db, dataDirectory }) => {
    const app = createApp(db, dataDirectory)
    const { other } = await setUp(app, db)
    expect((await request(app, 'DELETE', '/api/papers/' + other)).status).toBe(204)
    expect((await request(app, 'DELETE', '/api/deleted/papers/' + other)).status).toBe(204)
  }))
})
