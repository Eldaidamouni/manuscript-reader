import Database from 'better-sqlite3'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { ulid } from 'ulid'
import { describe, expect, it, vi } from 'vitest'

import {
  manuscriptSchema,
  manuscriptVersionSchema,
  manuscriptVersionSummarySchema,
  outlineNodeSchema,
  projectExportSchema,
  projectSchema,
} from '../../src/shared/projects'
import type { LlmProvider } from '../../src/server/adapters/llm'
import type { ProjectPandoc } from '../../src/server/adapters/pandoc/draft'
import { createApp } from '../../src/server/app'
import { openDatabase, type ReaderAppDatabase, type ReaderDatabase } from '../../src/server/database'
import { saveNote } from '../../src/server/library-store'
import { saveManuscript } from '../../src/server/manuscript-store'
import { papers } from '../../src/server/schema'
import { createLibraryArchive, restoreLibraryArchive } from '../../src/server/storage-archive'

type TestApp = ReturnType<typeof createApp>
const origin = 'http://127.0.0.1'

async function withDatabase(run: (database: ReturnType<typeof openDatabase>, root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'reader-m53-'))
  const database = openDatabase(join(root, 'library'))
  try {
    await run(database, root)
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

function addPaper(db: ReaderDatabase, citekey: string, abstract = 'A public abstract.') {
  const id = ulid()
  const now = new Date()
  db.insert(papers).values({
    id, title: 'Paper ' + citekey, authors: ['Senior, A'], year: 2020, abstract, citekey,
    aiPolicy: 'cloud_ok', readStatus: 'reading', hasTextLayer: true, pageCount: 1, createdAt: now, updatedAt: now,
  }).run()
  return id
}

async function createProject(app: TestApp, name = 'Atrial markers') {
  const project = projectSchema.parse(await (await request(app, 'POST', '/api/projects', { name })).json())
  return { project, route: '/api/projects/' + project.id }
}

async function node(app: TestApp, route: string, title: string, parentId?: string, draftMd?: string) {
  const created = outlineNodeSchema.parse(await (await request(app, 'POST', route + '/outline', { title, ...(parentId && { parentId }) })).json())
  if (draftMd !== undefined) await request(app, 'PATCH', route + '/outline/' + created.id, { draftMd })
  return created
}

/** An outline as the old Write tab made it: sections, points with drafts, a point without one, and a draft line starting with "#". */
async function oldOutline(app: TestApp, route: string) {
  const introduction = await node(app, route, 'Introduction', undefined, 'The section\'s own opening [@jones2020].')
  const background = await node(app, route, 'Background', introduction.id, 'Earlier text.')
  await request(app, 'PATCH', route + '/outline/' + background.id, { draftMd: 'Risk rises with age [@jones2020].' })
  await node(app, route, 'Methods')
  const results = await node(app, route, 'Results')
  await node(app, route, 'Primary outcome', results.id, '# Not a heading\nMore text.')
  await node(app, route, 'Secondary outcome', results.id)
  return { introduction, background, results }
}

const folded = [
  '## Introduction',
  'The section\'s own opening [@jones2020].',
  'Risk rises with age [@jones2020].',
  '## Methods',
  '## Results',
  '\\# Not a heading\nMore text.',
].join('\n\n') + '\n'

const outlineCopy = [
  '## Introduction',
  'The section\'s own opening [@jones2020].',
  '### Background',
  'Risk rises with age [@jones2020].',
  '## Methods',
  '## Results',
  '### Primary outcome',
  '\\# Not a heading\nMore text.',
  '### Secondary outcome',
].join('\n\n') + '\n'

function tableRows(db: ReaderAppDatabase) {
  const sqlite = db.$client
  return {
    nodes: sqlite.prepare('SELECT * FROM outline_nodes ORDER BY id').all(),
    notes: sqlite.prepare('SELECT * FROM outline_notes ORDER BY id').all(),
    versions: sqlite.prepare('SELECT * FROM draft_versions ORDER BY id').all(),
    projects: sqlite.prepare('SELECT id, name, target_journal, csl_style, created_at, updated_at, deleted_at FROM projects ORDER BY id').all(),
  }
}

describe('M53 fold of the old outline', () => {
  it('folds the outline once into one text, keeps every old row, and keeps the outline with its point titles in History', () => withDatabase(async ({ db, dataDirectory }) => {
    const app = createApp(db, dataDirectory)
    const { route } = await createProject(app)
    const paperId = addPaper(db, 'jones2020')
    await request(app, 'PUT', route + '/papers', { paperIds: [paperId] })
    const note = saveNote(db, paperId, { noteType: 'paper', bodyMd: 'Risk rises with age in older adults.' })
    const { background } = await oldOutline(app, route)
    expect((await request(app, 'PUT', route + '/outline/' + background.id + '/notes', { noteIds: [note?.id] })).status).toBe(200)
    const before = tableRows(db)
    expect(before.versions.length).toBeGreaterThan(0)
    // The owner's note-to-point link is a real row, so the equality checks below cover it.
    expect(before.notes).toEqual([expect.objectContaining({ node_id: background.id, note_id: note?.id })])

    const first = manuscriptSchema.parse(await (await request(app, 'GET', route + '/manuscript')).json())
    expect(first.markdown).toBe(folded)
    expect(first.version).toBe(1)
    expect(tableRows(db)).toEqual(before)

    const history = manuscriptVersionSummarySchema.array().parse(await (await request(app, 'GET', route + '/manuscript/versions')).json())
    expect(history).toEqual([expect.objectContaining({ reason: 'migrated', version: 0 })])
    const copy = manuscriptVersionSchema.parse(await (await request(app, 'GET', route + '/manuscript/versions/' + history[0].id)).json())
    expect(copy.markdown).toBe(outlineCopy)

    // A second read changes nothing.
    const second = manuscriptSchema.parse(await (await request(app, 'GET', route + '/manuscript')).json())
    expect(second).toEqual(first)
    expect(await (await request(app, 'GET', route + '/manuscript/versions')).json()).toHaveLength(1)
    expect(tableRows(db)).toEqual(before)
  }))

  it('gives a project without an outline the four headings and no history', () => withDatabase(async ({ db, dataDirectory }) => {
    const app = createApp(db, dataDirectory)
    const { route } = await createProject(app)
    const manuscript = manuscriptSchema.parse(await (await request(app, 'GET', route + '/manuscript')).json())
    expect(manuscript.markdown).toBe('## Introduction\n\n## Methods\n\n## Results\n\n## Discussion\n')
    expect(await (await request(app, 'GET', route + '/manuscript/versions')).json()).toEqual([])
  }))

  it('refuses every outline change once the project is folded, and leaves unfolded projects alone', () => withDatabase(async ({ db, dataDirectory }) => {
    const app = createApp(db, dataDirectory)
    const { route } = await createProject(app)
    const { route: other } = await createProject(app, 'Unfolded')
    const paperId = addPaper(db, 'jones2020')
    await request(app, 'PUT', route + '/papers', { paperIds: [paperId] })
    const note = saveNote(db, paperId, { noteType: 'paper', bodyMd: 'A note with enough words.' })
    const { background } = await oldOutline(app, route)
    await request(app, 'GET', route + '/manuscript')

    const point = route + '/outline/' + background.id
    for (const [method, path, body] of [
      ['POST', route + '/outline', { title: 'New point' }],
      ['PATCH', point, { draftMd: 'Changed.' }],
      ['DELETE', point, undefined],
      ['PUT', point + '/notes', { noteIds: [note?.id] }],
      ['POST', point + '/draft', {}],
      ['POST', route + '/suggest-placement', undefined],
    ] as const) {
      const response = await request(app, method, path, body)
      expect(response.status, method + ' ' + path).toBe(410)
      expect(await response.json()).toMatchObject({ error: expect.stringContaining('one manuscript') })
    }
    // Reading the old outline and its versions still works.
    expect((await request(app, 'GET', point + '/versions')).status).toBe(200)
    expect((await request(app, 'POST', other + '/outline', { title: 'Still allowed' })).status).toBe(201)
  }))

  it('refuses to save a draft that finishes after the project was folded, so the paid paragraph is not lost in the old outline', () => withDatabase(async ({ db, dataDirectory }) => {
    let fold = async () => {}
    const stream = vi.fn<LlmProvider['stream']>(async function* () {
      // The owner exports while Claude is still writing: the export folds the project.
      await fold()
      yield { type: 'text', text: 'A late paragraph about risk [@jones2020].' }
      yield { type: 'usage', inputTokens: 13, outputTokens: 8 }
    })
    const app = createApp(db, dataDirectory, { getProvider: () => ({ name: 'fake', model: 'fixture', baseUrl: null, stream }) })
    const { route } = await createProject(app)
    const paperId = addPaper(db, 'jones2020')
    await request(app, 'PUT', route + '/papers', { paperIds: [paperId] })
    const note = saveNote(db, paperId, { noteType: 'paper', bodyMd: 'Risk rises with age in older adults.' })
    const { background } = await oldOutline(app, route)
    const point = route + '/outline/' + background.id
    expect((await request(app, 'PUT', point + '/notes', { noteIds: [note?.id] })).status).toBe(200)
    fold = async () => { expect((await request(app, 'GET', route + '/manuscript')).status).toBe(200) }
    const before = tableRows(db)

    const response = await request(app, 'POST', point + '/draft', { confirmReplace: true })
    expect(stream).toHaveBeenCalledOnce()
    expect(response.status).toBe(410)
    expect(await response.json()).toMatchObject({ error: expect.stringContaining('one manuscript') })
    expect(tableRows(db)).toEqual(before)
  }))
})

describe('M53 saving the manuscript', () => {
  it('saves with the expected version, refuses a stale save, and returns the checks', () => withDatabase(async ({ db, dataDirectory }) => {
    const app = createApp(db, dataDirectory)
    const { route } = await createProject(app)
    const opened = manuscriptSchema.parse(await (await request(app, 'GET', route + '/manuscript')).json())

    const text = '## Introduction\n\nRisk rose with age.\n\n## Methods\n\nWe enrolled 5,000 adults.\n'
    const saved = manuscriptSchema.parse(await (await request(app, 'PUT', route + '/manuscript', { markdown: text, expectedVersion: opened.version })).json())
    expect(saved).toMatchObject({ markdown: text, version: opened.version + 1 })
    expect(saved.issues).toEqual([expect.objectContaining({ code: 'missing-citation', text: 'Risk rose with age.', dismissed: false })])
    expect(text.slice(saved.issues[0].start, saved.issues[0].end)).toBe('Risk rose with age.')

    const stale = await request(app, 'PUT', route + '/manuscript', { markdown: 'Overwritten.', expectedVersion: opened.version })
    expect(stale.status).toBe(409)
    expect(manuscriptSchema.parse(await (await request(app, 'GET', route + '/manuscript')).json())).toMatchObject({ markdown: text, version: saved.version })

    // Saving the same text again changes nothing.
    const same = manuscriptSchema.parse(await (await request(app, 'PUT', route + '/manuscript', { markdown: text, expectedVersion: saved.version })).json())
    expect(same.version).toBe(saved.version)
  }))

  it('keeps a copy before Keep, Replace or upload, and one every 10 minutes of typing', () => withDatabase(async ({ db, dataDirectory }) => {
    const app = createApp(db, dataDirectory)
    const { project, route } = await createProject(app)
    const start = manuscriptSchema.parse(await (await request(app, 'GET', route + '/manuscript')).json())
    const minute = 60_000
    const at = (minutes: number) => new Date(Date.UTC(2026, 11, 15, 9) + minutes * minute)
    let version = start.version
    const save = (markdown: string, minutes: number, snapshot?: 'before-keep' | 'before-replace') => {
      const result = saveManuscript(db, project.id, { markdown, expectedVersion: version, ...(snapshot && { snapshot }) }, at(minutes))
      version = result!.version
    }
    save('One.', 0)
    save('Two.', 4)
    save('Three.', 9)
    save('Four.', 11)
    save('Five.', 12, 'before-keep')
    // Two copies in the same millisecond keep the order they were made in.
    save('Six.', 12, 'before-replace')
    const history = manuscriptVersionSummarySchema.array().parse(await (await request(app, 'GET', route + '/manuscript/versions')).json())
    expect(history.map(({ reason }) => reason)).toEqual(['before-replace', 'before-keep', 'autosave', 'autosave'])
    const texts = await Promise.all(history.map(async ({ id }) =>
      manuscriptVersionSchema.parse(await (await request(app, 'GET', route + '/manuscript/versions/' + id)).json()).markdown))
    expect(texts).toEqual(['Five.', 'Four.', 'Three.', start.markdown])
  }))

  it('restores an earlier copy after keeping the current text', () => withDatabase(async ({ db, dataDirectory }) => {
    const app = createApp(db, dataDirectory)
    const { route } = await createProject(app)
    addPaper(db, 'jones2020')
    await oldOutline(app, route)
    const current = manuscriptSchema.parse(await (await request(app, 'GET', route + '/manuscript')).json())
    const [migrated] = manuscriptVersionSummarySchema.array().parse(await (await request(app, 'GET', route + '/manuscript/versions')).json())

    expect((await request(app, 'POST', route + '/manuscript/restore', { versionId: migrated.id, expectedVersion: current.version + 5 })).status).toBe(409)
    const restored = manuscriptSchema.parse(await (await request(app, 'POST', route + '/manuscript/restore', {
      versionId: migrated.id, expectedVersion: current.version,
    })).json())
    expect(restored).toMatchObject({ markdown: outlineCopy, version: current.version + 1 })
    const history = manuscriptVersionSummarySchema.array().parse(await (await request(app, 'GET', route + '/manuscript/versions')).json())
    expect(history[0]).toMatchObject({ reason: 'before-restore', version: current.version })
    const kept = manuscriptVersionSchema.parse(await (await request(app, 'GET', route + '/manuscript/versions/' + history[0].id)).json())
    expect(kept.markdown).toBe(folded)
    expect((await request(app, 'GET', route + '/manuscript/versions/' + ulid())).status).toBe(404)
  }))

  it('remembers "I checked this" and "about my study" by hash only', () => withDatabase(async ({ db, dataDirectory }) => {
    const app = createApp(db, dataDirectory)
    const { project, route } = await createProject(app)
    const opened = manuscriptSchema.parse(await (await request(app, 'GET', route + '/manuscript')).json())
    const text = '## Discussion\n\nRisk rose with age.\n\nWe think risk is higher in women.\n'
    const saved = manuscriptSchema.parse(await (await request(app, 'PUT', route + '/manuscript', { markdown: text, expectedVersion: opened.version })).json())
    const [first, second] = saved.issues

    expect((await request(app, 'PUT', route + '/manuscript/checks/' + first.hash, { kind: 'checked' })).status).toBe(204)
    expect((await request(app, 'PUT', route + '/manuscript/checks/' + second.sentenceHash, { kind: 'own' })).status).toBe(204)
    expect((await request(app, 'PUT', route + '/manuscript/checks/not-a-hash', { kind: 'checked' })).status).toBe(400)
    const checked = manuscriptSchema.parse(await (await request(app, 'GET', route + '/manuscript')).json())
    expect(checked.issues).toEqual([expect.objectContaining({ hash: first.hash, dismissed: true })])

    const stored = db.$client.prepare('SELECT * FROM manuscript_checks_dismissed WHERE project_id = ?').all(project.id)
    expect(JSON.stringify(stored)).not.toContain('Risk')
    expect(stored).toHaveLength(2)

    expect((await request(app, 'DELETE', route + '/manuscript/checks/' + first.hash)).status).toBe(204)
    const undone = manuscriptSchema.parse(await (await request(app, 'GET', route + '/manuscript')).json())
    expect(undone.issues).toEqual([expect.objectContaining({ hash: first.hash, dismissed: false })])
  }))

  it('scopes number checks to the cited paper\'s notes and abstract', () => withDatabase(async ({ db, dataDirectory }) => {
    const app = createApp(db, dataDirectory)
    const { route } = await createProject(app)
    const jones = addPaper(db, 'jones2020', 'Jones reported an HR of 1.45.')
    const smith = addPaper(db, 'smith2021', 'Smith followed adults.')
    saveNote(db, smith, { noteType: 'paper', bodyMd: 'Follow-up was 8 years.' })
    await request(app, 'PUT', route + '/papers', { paperIds: [jones, smith] })
    const opened = manuscriptSchema.parse(await (await request(app, 'GET', route + '/manuscript')).json())
    const text = '## Introduction\n\nThe HR was 1.45 [@jones2020]. Follow-up was 8 years [@smith2021]. The HR was 1.45 [@smith2021].\n'
    const saved = manuscriptSchema.parse(await (await request(app, 'PUT', route + '/manuscript', { markdown: text, expectedVersion: opened.version })).json())
    expect(saved.issues.map(({ code, text: value }) => [code, value])).toEqual([['unsupported-number', '1.45']])
  }))
})

describe('M53 export and backups', () => {
  const fakePandoc: ProjectPandoc = {
    read: async (directory) => {
      const markdown = await readFile(join(directory, 'draft.md'), 'utf8')
      return { citationKeys: new Set([...markdown.matchAll(/@([a-z0-9]+)/gu)].map((match) => match[1])), document: { markdown }, imageCount: 0 }
    },
    formatReferences: async () => new Map(),
    writeWord: async (directory) => { await writeFile(join(directory, 'draft.docx'), 'PK fixture') },
  }

  it('exports the manuscript under the project\'s name and counts only the warnings not yet checked', () => withDatabase(async ({ db, dataDirectory }) => {
    const app = createApp(db, dataDirectory, { getPandoc: () => fakePandoc })
    const { route } = await createProject(app, 'A/B "test" é')
    const paperId = addPaper(db, 'jones2020')
    await request(app, 'PUT', route + '/papers', { paperIds: [paperId] })
    addPaper(db, 'outside2019')
    await oldOutline(app, route)

    const bundle = projectExportSchema.parse(await (await request(app, 'POST', route + '/export')).json())
    expect(bundle.files).toEqual(['draft.md', 'references.bib', 'draft.docx'])
    expect(bundle.warning).toBeNull()
    const markdown = await (await request(app, 'GET', route + `/exports/${bundle.id}/draft.md`)).text()
    expect(markdown).toBe('# A/B "test" é\n\n' + folded)
    // Exporting folded the project.
    expect((await request(app, 'POST', route + '/outline', { title: 'Late point' })).status).toBe(410)

    const word = await request(app, 'GET', route + `/exports/${bundle.id}/draft.docx`)
    const disposition = word.headers.get('content-disposition') ?? ''
    expect(disposition).toContain('attachment; filename="A-B test e.docx"')
    expect(disposition).toContain("filename*=UTF-8''A-B%20%22test%22%20%C3%A9.docx")
    expect(disposition).not.toMatch(/[^\x20-\x7e]/u)
    const bib = await request(app, 'GET', route + `/exports/${bundle.id}/references.bib`)
    expect(bib.headers.get('content-disposition')).toContain('filename="A-B test e.bib"')

    const opened = manuscriptSchema.parse(await (await request(app, 'GET', route + '/manuscript')).json())
    const warned = manuscriptSchema.parse(await (await request(app, 'PUT', route + '/manuscript', {
      markdown: opened.markdown + '\n## Discussion\n\nRisk rose with age. Risk fell with diet [@outside2019].\n', expectedVersion: opened.version,
    })).json())
    expect(warned.issues.map(({ code }) => code)).toEqual(['missing-citation', 'not-in-project'])
    const counted = projectExportSchema.parse(await (await request(app, 'POST', route + '/export')).json())
    expect(counted.warning).toContain('2 check warnings')
    await request(app, 'PUT', route + '/manuscript/checks/' + warned.issues[0].hash, { kind: 'checked' })
    const fewer = projectExportSchema.parse(await (await request(app, 'POST', route + '/export')).json())
    expect(fewer.warning).toContain('1 check warning.')
  }))

  it('keeps the manuscript, its history and its checks through a backup and restore', () => withDatabase(async ({ db, dataDirectory }, root) => {
    const app = createApp(db, dataDirectory)
    const { route } = await createProject(app)
    addPaper(db, 'jones2020')
    await oldOutline(app, route)
    const opened = manuscriptSchema.parse(await (await request(app, 'GET', route + '/manuscript')).json())
    const saved = manuscriptSchema.parse(await (await request(app, 'PUT', route + '/manuscript', {
      markdown: opened.markdown + '\n## Discussion\n\nRisk rose.\n', expectedVersion: opened.version, snapshot: 'before-keep',
    })).json())
    await request(app, 'PUT', route + '/manuscript/checks/' + saved.issues[0].hash, { kind: 'checked' })

    const archive = await createLibraryArchive(db.$client, dataDirectory)
    const target = openDatabase(join(root, 'restored'))
    try {
      await restoreLibraryArchive(target.db.$client, target.dataDirectory, new File([await readFile(archive.path)], 'library.gz'))
      const restored = createApp(target.db, target.dataDirectory)
      for (const path of ['/manuscript', '/manuscript/versions']) {
        expect(await (await request(restored, 'GET', route + path)).json()).toEqual(await (await request(app, 'GET', route + path)).json())
      }
      expect(manuscriptSchema.parse(await (await request(restored, 'GET', route + '/manuscript')).json()).issues[0].dismissed).toBe(true)
    } finally {
      await archive.cleanup()
      target.close()
    }
  }))

  it('folds a backup made before M53 the first time its manuscript is opened', () => withDatabase(async (_database, root) => {
    const folder = join(root, 'old-migrations')
    await cp('drizzle', folder, { recursive: true })
    const journalPath = join(folder, 'meta/_journal.json')
    const journal = JSON.parse(await readFile(journalPath, 'utf8')) as { entries: { idx: number; tag: string }[] }
    journal.entries = journal.entries.filter(({ tag }) => tag < '0020')
    await writeFile(journalPath, JSON.stringify(journal))
    const oldDirectory = join(root, 'old')
    await mkdir(oldDirectory)
    const old = new Database(join(oldDirectory, 'library.sqlite'))
    migrate(drizzle(old), { migrationsFolder: folder })
    expect(old.prepare('SELECT name FROM pragma_table_info(\'projects\')').all()).not.toContainEqual({ name: 'manuscript_md' })
    const projectId = ulid()
    const sectionId = ulid()
    old.prepare('INSERT INTO projects (id, name, csl_style, created_at, updated_at) VALUES (?, ?, ?, 1, 1)').run(projectId, 'Old project', 'ama')
    old.prepare('INSERT INTO outline_nodes (id, project_id, parent_id, title, position, draft_md, edited, version, created_at, updated_at) VALUES (?, ?, NULL, ?, 0, ?, 0, 3, 1, 1)')
      .run(sectionId, projectId, 'Introduction', 'An old paragraph.')
    old.prepare('INSERT INTO draft_versions (id, node_id, version, draft_md, created_at, updated_at) VALUES (?, ?, 2, ?, 1, 1)')
      .run(ulid(), sectionId, 'An older paragraph.')
    const archive = await createLibraryArchive(old, oldDirectory)
    const target = openDatabase(join(root, 'new'))
    try {
      await restoreLibraryArchive(target.db.$client, target.dataDirectory, new File([await readFile(archive.path)], 'old.gz'))
      const app = createApp(target.db, target.dataDirectory)
      const manuscript = manuscriptSchema.parse(await (await request(app, 'GET', '/api/projects/' + projectId + '/manuscript')).json())
      expect(manuscript.markdown).toBe('## Introduction\n\nAn old paragraph.\n')
      expect(target.db.$client.prepare('SELECT draft_md FROM draft_versions').all()).toEqual([{ draft_md: 'An older paragraph.' }])
    } finally {
      await archive.cleanup()
      old.close()
      target.close()
    }
  }))
})

describe('M53 fold headings', () => {
  it('keeps a section title that looks like a citation or a link as plain text', async () => {
    const { foldedText } = await import('../../src/server/manuscript-store')
    const row = { id: ulid(), projectId: ulid(), parentId: null, title: 'Aims @smith2020 [draft] \\ notes', position: 0, draftMd: '', draftInstructions: null, edited: false, version: 0, createdAt: new Date(), updatedAt: new Date() }
    expect(foldedText([row]).manuscript).toBe('## Aims \\@smith2020 \\[draft\\] \\\\ notes\n')
  })
})

describe('M54 removing a paper from a project with one page', () => {
  it('keeps the old outline\'s note links once the project is folded, and still drops them while it is not', () => withDatabase(async ({ db, dataDirectory }) => {
    const app = createApp(db, dataDirectory)
    const links = (nodeId: string) => db.$client.prepare('SELECT note_id FROM outline_notes WHERE node_id = ?').all(nodeId)
    async function linked(name: string) {
      const { route } = await createProject(app, name)
      const paperId = addPaper(db, 'jones2020' + name.length)
      await request(app, 'PUT', route + '/papers', { paperIds: [paperId] })
      const note = saveNote(db, paperId, { noteType: 'paper', bodyMd: 'Risk rises with age.' })
      const point = await node(app, route, 'Background')
      expect((await request(app, 'PUT', route + '/outline/' + point.id + '/notes', { noteIds: [note?.id] })).status).toBe(200)
      return { route, point }
    }

    // Folded: the outline is history, read only, so removing the paper leaves its link to the note.
    const folded = await linked('Folded')
    expect((await request(app, 'GET', folded.route + '/manuscript')).status).toBe(200)
    expect((await request(app, 'PUT', folded.route + '/papers', { paperIds: [] })).status).toBe(200)
    expect(links(folded.point.id)).toHaveLength(1)

    // Not folded yet: the outline is still in use, and the link goes with the paper as before.
    const open = await linked('Still an outline')
    expect((await request(app, 'PUT', open.route + '/papers', { paperIds: [] })).status).toBe(200)
    expect(links(open.point.id)).toHaveLength(0)
  }))
})

describe('M56 about my study', () => {
  it('lists the sentences read as about the study with what the author chose, and a choice can be taken back', () => withDatabase(async ({ db, dataDirectory }) => {
    const app = createApp(db, dataDirectory)
    const { route } = await createProject(app)
    const opened = manuscriptSchema.parse(await (await request(app, 'GET', route + '/manuscript')).json())
    const text = '## Discussion\n\nIn our cohort, risk rose.\n\nWe think risk is higher in women.\n'
    const read = (manuscript: { studySentences: { start: number; end: number; about: string; override: string | null }[] }) =>
      manuscript.studySentences.map(({ start, end, about, override }) => [text.slice(start, end), about, override])
    const saved = manuscriptSchema.parse(await (await request(app, 'PUT', route + '/manuscript', { markdown: text, expectedVersion: opened.version })).json())
    expect(read(saved)).toEqual([['In our cohort, risk rose.', 'study', null]])
    const [issue] = saved.issues
    expect(issue).toMatchObject({ code: 'missing-citation', about: 'papers' })

    expect((await request(app, 'PUT', route + '/manuscript/checks/' + issue.sentenceHash, { kind: 'own' })).status).toBe(204)
    const flipped = manuscriptSchema.parse(await (await request(app, 'GET', route + '/manuscript')).json())
    expect(flipped.issues).toEqual([])
    expect(read(flipped)).toEqual([['In our cohort, risk rose.', 'study', null], ['We think risk is higher in women.', 'study', 'own']])

    expect((await request(app, 'DELETE', route + '/manuscript/checks/' + issue.sentenceHash)).status).toBe(204)
    const back = manuscriptSchema.parse(await (await request(app, 'GET', route + '/manuscript')).json())
    expect(back.issues).toEqual([expect.objectContaining({ code: 'missing-citation', about: 'papers', dismissed: false })])
    expect(read(back)).toEqual([['In our cohort, risk rose.', 'study', null]])
  }))
})
