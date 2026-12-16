import { execFileSync } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { eq } from 'drizzle-orm'
import { ulid } from 'ulid'
import { expect, it, vi } from 'vitest'

import { rowsToFill } from '../../src/client/evidenceView'
import { evidenceCoverageSchema, evidenceRowSchema } from '../../src/shared/evidence'
import { paperSummarySchema, type SummaryFields } from '../../src/shared/projects'
import type { LlmProvider } from '../../src/server/adapters/llm'
import { createApp } from '../../src/server/app'
import { migrationsFolder, openDatabase, type ReaderAppDatabase, type ReaderDatabase } from '../../src/server/database'
import { saveNote } from '../../src/server/library-store'
import { loadProject } from '../../src/server/project-store'
import { pages, papers, paperSummaries } from '../../src/server/schema'
import { recheckSummaries } from '../../src/server/summary-api'
import * as summaryStore from '../../src/server/summary-store'

const { readConfirmedSummary, readPaperSummary } = summaryStore
const origin = 'http://127.0.0.1'
const sentence = 'This was a cohort study of 31 participants.'
const suggested = (text: string, extra: object = {}) =>
  ({ text, status: 'ai_suggested' as const, pageNumber: 1, evidence: [{ quote: sentence, pageNumber: 1 }], ...extra })
const checked = (text: string) => ({ text, status: 'confirmed' as const, pageNumber: 1 })

function seed(db: ReaderDatabase, { fields, title = 'A cohort study', deleted = false }: { fields?: SummaryFields; title?: string; deleted?: boolean } = {}) {
  const id = ulid()
  const times = { createdAt: new Date(), updatedAt: new Date() }
  db.insert(papers).values({
    id, title, authors: ['Jiaman Hu'], year: 2024, readStatus: 'queued', aiPolicy: 'cloud_ok', hasTextLayer: true,
    pageCount: 1, fileSha256: id, ...(deleted ? { deletedAt: new Date() } : {}), ...times,
  }).run()
  db.insert(pages).values({ id: ulid(), paperId: id, pageNumber: 1, text: sentence, ...times }).run()
  if (fields) db.insert(paperSummaries).values({ id: ulid(), paperId: id, fields, ...times }).run()
  return id
}

/** The stored JSON text, exactly as SQLite holds it. */
const rawFields = (db: ReaderAppDatabase, paperId: string) =>
  (db.$client.prepare('SELECT fields FROM paper_summaries WHERE paper_id = ?').get(paperId) as { fields: string } | undefined)?.fields

/** Every worksheet of an exported workbook, unzipped (the file is compressed, so its bytes cannot be searched). */
async function workbookText(response: Response) {
  const directory = await mkdtemp(join(tmpdir(), 'reader-m46-xlsx-'))
  try {
    const file = join(directory, 'file.xlsx')
    await writeFile(file, Buffer.from(await response.arrayBuffer()))
    return execFileSync('/usr/bin/unzip', ['-p', file, 'xl/worksheets/*.xml'], { encoding: 'utf8' })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

async function withApp(
  run: (tools: {
    db: ReaderAppDatabase; call: (method: string, path: string, body?: unknown) => Promise<Response>
    project: (paperIds: string[], name?: string) => Promise<string>
  }) => Promise<void>,
  stream: LlmProvider['stream'] = async function* () { throw new Error('Unexpected request.') },
) {
  const directory = await mkdtemp(join(tmpdir(), 'reader-m46-'))
  const { db, close } = openDatabase(directory)
  const provider: LlmProvider = { name: 'anthropic', model: 'claude-opus-5-5', baseUrl: new URL('https://api.anthropic.com'), stream }
  const app = createApp(db, directory, { getProvider: () => provider })
  const call = async (method: string, path: string, body?: unknown) => app.request(origin + path, {
    method, headers: { 'Content-Type': 'application/json', Origin: origin }, body: body === undefined ? undefined : JSON.stringify(body),
  })
  try {
    await run({
      db, call,
      project: async (paperIds, name = 'P') => {
        const { id } = await (await call('POST', '/api/projects', { name, targetJournal: null, cslStyle: 'ama' })).json() as { id: string }
        expect((await call('PUT', `/api/projects/${id}/papers`, { paperIds })).ok).toBe(true)
        return id
      },
    })
  } finally {
    close()
    await rm(directory, { recursive: true, force: true })
  }
}

const put = (field: object) => ({ fields: { studyDesign: field } })

it('removes a suggested value without confirming it, and keeps its text, quotes and warning', () => withApp(async ({ db, call }) => {
  const id = seed(db, { fields: { studyDesign: suggested('Cohort study', { warning: 'Check before confirming.' }) } })
  const response = await call('PUT', `/api/papers/${id}/summary`, put({ text: 'Cohort study', status: 'dismissed', pageNumber: 1 }))
  expect(response.status).toBe(200)
  const { studyDesign } = readPaperSummary(db, id).fields
  expect(studyDesign).toEqual({ ...suggested('Cohort study', { warning: 'Check before confirming.' }), status: 'dismissed' })
  expect(readConfirmedSummary(db, id)).toEqual({})
}))

it('never suggests a removed value again, and does not ask Claude for it', async () => {
  const stream = vi.fn<LlmProvider['stream']>(async function* () {
    yield { type: 'text', text: JSON.stringify({ fields: {
      studyDesign: { value: 'Changed design', evidence: [{ quote: sentence, pageNumber: 1 }] },
      sampleSize: { value: '31 participants', evidence: [{ quote: sentence, pageNumber: 1 }] },
    } }) }
  })
  await withApp(async ({ db, call }) => {
    const id = seed(db, { fields: { studyDesign: suggested('Cohort study'), competingRisks: { text: 'Not reported', status: 'ai_suggested', pageNumber: null, evidence: [] } } })
    expect((await call('PUT', `/api/papers/${id}/summary`, { fields: {
      studyDesign: { text: 'Cohort study', status: 'dismissed', pageNumber: 1 },
      competingRisks: { text: 'Not reported', status: 'dismissed', pageNumber: null },
    } })).status).toBe(200)
    const fields = paperSummarySchema.parse(await (await call('POST', `/api/papers/${id}/summary/suggest`)).json()).fields
    expect(fields.studyDesign).toMatchObject({ text: 'Cohort study', status: 'dismissed' })
    expect(fields.competingRisks).toMatchObject({ text: 'Not reported', status: 'dismissed' })
    expect(fields.sampleSize).toMatchObject({ text: '31 participants', status: 'ai_suggested' })
    const requested = stream.mock.calls[0][0].prompt.split('\n').find((line) => line.startsWith('Requested fields:'))
    expect(requested).not.toContain('studyDesign')
    expect(requested).not.toContain('competingRisks')
    // Saving suggestions directly skips a removed key too, even one without quotes.
    summaryStore.saveSummarySuggestions(db, id, {}, ['studyDesign', 'competingRisks'])
    expect(readPaperSummary(db, id).fields.competingRisks).toMatchObject({ status: 'dismissed' })
  }, stream)
})

it('restores a removed value only as it was: unchanged, and checked if it was checked', () => withApp(async ({ db, call }) => {
  const id = seed(db, { fields: { studyDesign: suggested('Cohort study', { warning: 'Check before confirming.' }), sampleSize: checked('924 people') } })
  const path = `/api/papers/${id}/summary`
  const save = (field: object, key = 'studyDesign') => call('PUT', path, { fields: { [key]: field } })
  expect((await save({ text: 'Cohort study', status: 'dismissed', pageNumber: 1 })).status).toBe(200)
  expect((await save({ text: 'Another design', status: 'ai_suggested', pageNumber: 1 })).status).toBe(400)
  expect((await save({ text: 'Cohort study', status: 'ai_suggested', pageNumber: 2 })).status).toBe(400)
  expect((await save({ text: 'Cohort study', status: 'ai_suggested', pageNumber: 1 })).status).toBe(200)
  expect(readPaperSummary(db, id).fields.studyDesign).toEqual(suggested('Cohort study', { warning: 'Check before confirming.' }))

  // Nothing to remove: a blank field, or one already removed.
  expect((await save({ text: 'x', status: 'dismissed', pageNumber: null }, 'outcome')).status).toBe(400)
  expect(readPaperSummary(db, id).fields.outcome).toBeUndefined()

  // A checked value comes back checked, never as Claude's.
  expect((await save({ text: '924 people', status: 'dismissed', pageNumber: 1 }, 'sampleSize')).status).toBe(200)
  expect(readConfirmedSummary(db, id)).toEqual({})
  expect((await save({ text: '924 people', status: 'dismissed', pageNumber: 1 }, 'sampleSize')).status).toBe(400)
  expect((await save({ text: '924 people', status: 'ai_suggested', pageNumber: 1 }, 'sampleSize')).status).toBe(400)
  expect((await save({ text: '924 people', status: 'confirmed', pageNumber: 1 }, 'sampleSize')).status).toBe(200)
  expect(readPaperSummary(db, id).fields.sampleSize).toEqual(checked('924 people'))

  // A value the reader types over a removed one does not take the removed value's quotes.
  expect((await save({ text: 'Cohort study', status: 'dismissed', pageNumber: 1 })).status).toBe(200)
  expect((await save({ text: 'Case-control study', status: 'confirmed', pageNumber: null })).status).toBe(200)
  expect(readPaperSummary(db, id).fields.studyDesign).toEqual({ text: 'Case-control study', status: 'confirmed', pageNumber: null })

  // Claude cannot be made the author of a value: an invented suggestion is still refused.
  expect((await save({ text: 'Invented', status: 'ai_suggested', pageNumber: 1 }, 'population')).status).toBe(400)
}))

it('removes unchecked values in bulk without touching checked ones or creating rows', () => withApp(async ({ db }) => {
  const confirmedDesign = checked('Retrospective cohort')
  const id = seed(db, { fields: {
    studyDesign: confirmedDesign, sampleSize: suggested('31 participants'), effect: suggested('HR 1.42', { warning: 'Not found anywhere in the paper: 1.42. Check before confirming.' }),
  } })
  const bare = seed(db)
  const before = JSON.parse(rawFields(db, id) ?? '{}') as Record<string, unknown>
  expect(summaryStore.countSuggestions(db, [id, bare])).toEqual({ values: 2, papers: 1 })
  expect(summaryStore.dismissSuggestions(db, [id, bare])).toEqual({ values: 2, papers: 1 })
  const after = JSON.parse(rawFields(db, id) ?? '{}') as Record<string, { status: string }>
  expect(JSON.stringify(after.studyDesign)).toBe(JSON.stringify(before.studyDesign))
  expect(after.sampleSize.status).toBe('dismissed')
  expect(after.effect).toMatchObject({ status: 'dismissed', warning: expect.stringContaining('1.42') })
  expect(rawFields(db, bare)).toBeUndefined()
  expect(summaryStore.countSuggestions(db, [id, bare])).toEqual({ values: 0, papers: 0 })
}))

it('clears a project table: only its own live papers, with the same count the dialog shows', () => withApp(async ({ db, call, project }) => {
  const fields = () => ({ sampleSize: suggested('31 participants'), studyDesign: checked('Cohort') })
  const member = seed(db, { fields: fields() })
  const deleted = seed(db, { fields: fields() })
  const leftOut = seed(db, { fields: fields() })
  const outside = seed(db, { fields: fields() })
  const id = await project([member, deleted, leftOut])
  db.update(papers).set({ deletedAt: new Date() }).where(eq(papers.id, deleted)).run()
  expect((await call('PUT', `/api/projects/${id}/papers/${leftOut}`, { leftOut: true })).status).toBe(200)

  const count = await call('GET', `/api/projects/${id}/evidence/remove`)
  expect(count.status).toBe(200)
  expect(await count.json()).toEqual({ values: 1, papers: 1 })
  expect((await call('POST', `/api/projects/${id}/evidence/remove`, { paperIds: [outside] })).status).toBe(400)
  expect((await call('POST', `/api/projects/${id}/evidence/remove`, { paperIds: [leftOut] })).status).toBe(400)
  const removed = await call('POST', `/api/projects/${id}/evidence/remove`, {})
  expect(await removed.json()).toEqual({ values: 1, papers: 1 })
  expect(readPaperSummary(db, member).fields).toMatchObject({ sampleSize: { status: 'dismissed' }, studyDesign: { status: 'confirmed' } })
  for (const other of [deleted, leftOut, outside]) expect(readPaperSummary(db, other).fields.sampleSize?.status).toBe('ai_suggested')

  // One paper, from its row or its Summary tab.
  const single = await call('DELETE', `/api/papers/${outside}/summary/suggestions`)
  expect(single.status).toBe(200)
  expect(paperSummarySchema.parse(await single.json()).fields.sampleSize?.status).toBe('dismissed')
  expect((await call('GET', `/api/projects/${id}/evidence/remove?paperIds=${member}`)).status).toBe(200)
  expect((await call('GET', `/api/projects/${ulid()}/evidence/remove`)).status).toBe(404)
}))

it('leaves a paper out of the table but keeps it in the project, its notes and drafting', () => withApp(async ({ db, call, project }) => {
  const kept = seed(db, { title: 'Kept paper', fields: { studyDesign: suggested('Kept design') } })
  const left = seed(db, { title: 'Left paper', fields: { studyDesign: suggested('Left design') } })
  const note = saveNote(db, left, { noteType: 'paper', bodyMd: 'A note on the left-out paper' })
  const id = await project([kept, left])
  const rows = async () => evidenceRowSchema.array().parse(await (await call('GET', `/api/evidence?projectId=${id}`)).json()).map(({ title }) => title)

  expect((await call('PUT', `/api/projects/${id}/papers/${left}`, { leftOut: true })).status).toBe(200)
  expect((await call('PUT', `/api/projects/${id}/papers/${ulid()}`, { leftOut: true })).status).toBe(404)
  expect(await rows()).toEqual(['Kept paper'])
  expect(await (await call('GET', `/api/projects/${id}/evidence/left-out`)).json()).toEqual([{ paperId: left, study: 'Hu 2024', title: 'Left paper' }])
  expect((await call('POST', '/api/evidence/fill', { projectId: id, paperIds: [left] })).status).toBe(400)
  const coverage = evidenceCoverageSchema.parse(await (await call('GET', `/api/projects/${id}/evidence/coverage`)).json())
  expect(coverage.total).toBe(1)
  const xml = await workbookText(await call('GET', `/api/evidence/export/xlsx?projectId=${id}&fields=studyDesign`))
  expect(xml).toContain('Kept design')
  expect(xml).not.toContain('Left design')

  const details = loadProject(db, id)
  expect(details?.papers.map(({ title }) => title).sort()).toEqual(['Kept paper', 'Left paper'])
  expect(details?.notes.map(({ id: noteId }) => noteId)).toContain(note?.id)

  // Adding a paper on the Papers tab keeps the choice.
  const added = seed(db, { title: 'Added paper' })
  expect((await call('PUT', `/api/projects/${id}/papers`, { paperIds: [kept, left, added] })).ok).toBe(true)
  expect((await rows()).sort()).toEqual(['Added paper', 'Kept paper'])

  expect((await call('PUT', `/api/projects/${id}/papers/${left}`, { leftOut: false })).status).toBe(200)
  expect((await rows()).sort()).toEqual(['Added paper', 'Kept paper', 'Left paper'])
}))

it('shows a removed value only when asked, and never prints it in notes.md or the export', () => withApp(async ({ db, call, project }) => {
  const id = seed(db, { fields: { studyDesign: { ...suggested('Removed design'), status: 'dismissed' }, sampleSize: suggested('31 participants') } })
  const projectId = await project([id])
  const table = await call('GET', `/api/evidence?projectId=${projectId}`)
  expect(table.status).toBe(200)
  const [row] = evidenceRowSchema.array().parse(await table.json())
  expect(row.cells.studyDesign).toBeUndefined()
  expect(row.removed).toEqual(['studyDesign'])
  expect(row.projectCount).toBe(1)
  const [shown] = evidenceRowSchema.array().parse(await (await call('GET', `/api/evidence?projectId=${projectId}&removed=1`)).json())
  expect(shown.cells.studyDesign).toMatchObject({ text: 'Removed design', status: 'dismissed' })

  // A removed key is not a blank cell: the read button and the fill dialog do not offer to read for it.
  expect(rowsToFill([row], ['studyDesign', 'sampleSize']).readable).toEqual([])

  const notes = await (await call('GET', `/api/papers/${id}/notes.md`)).text()
  expect(notes).toContain('31 participants')
  expect(notes).not.toContain('Removed design')
  // Both sheets: the table and its quotes.
  const sheets = await workbookText(await call('GET', `/api/evidence/export/xlsx?projectId=${projectId}&fields=studyDesign,sampleSize&removed=1`))
  expect(sheets).toContain('31 participants')
  expect(sheets).not.toContain('Removed design')

  // Clearing the table does not make Claude's reading look undone.
  await call('POST', `/api/projects/${projectId}/evidence/remove`, {})
  const coverage = evidenceCoverageSchema.parse(await (await call('GET', `/api/projects/${projectId}/evidence/coverage`)).json())
  expect(coverage).toMatchObject({ read: 1, toRead: [] })
}))

it('starts even when one saved summary cannot be read, and still checks the others', () => withApp(async ({ db }) => {
  const broken = seed(db)
  db.$client.prepare('INSERT INTO paper_summaries (id, paper_id, fields, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
    .run(ulid(), broken, JSON.stringify({ studyDesign: { text: 7, status: 'unknown' } }), 1, 1)
  const good = seed(db, { fields: { effect: suggested('HR 7.77') } })
  const log = vi.spyOn(console, 'warn').mockImplementation(() => {})
  try {
    expect(recheckSummaries(db)).toEqual({ skipped: 1, updated: 1 })
    expect(log.mock.calls.flat().join(' ')).not.toContain('7.77')
  } finally {
    log.mockRestore()
  }
  expect(readPaperSummary(db, good).fields.effect?.warning).toContain('7.77')
  expect(rawFields(db, broken)).toBe(JSON.stringify({ studyDesign: { text: 7, status: 'unknown' } }))
}))

it('adds left_out_at without changing a byte of the saved summaries', async () => {
  const root = await mkdtemp(join(tmpdir(), 'reader-m46-migration-'))
  try {
    const folder = join(root, 'old-migrations')
    await cp(migrationsFolder, folder, { recursive: true })
    const journalPath = join(folder, 'meta/_journal.json')
    const journal = JSON.parse(await readFile(journalPath, 'utf8')) as { entries: { idx: number }[] }
    journal.entries = journal.entries.filter(({ idx }) => idx <= 16)
    await writeFile(journalPath, JSON.stringify(journal))
    const directory = join(root, 'data')
    await mkdir(directory)
    const old = new Database(join(directory, 'library.sqlite'))
    migrate(drizzle(old), { migrationsFolder: folder })
    const paperId = ulid()
    const projectId = ulid()
    // Written exactly as the current version stores them, key order and spacing included.
    const stored = '{"studyDesign":{"text":"Cohort","status":"ai_suggested","pageNumber":1,"evidence":[{"quote":"cohort","pageNumber":1}],"warning":"Check."},"sampleSize":{"text":"924","status":"confirmed","pageNumber":null}}'
    old.prepare('INSERT INTO papers (id,title,authors,read_status,ai_policy,has_text_layer,page_count,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(paperId, 'Old paper', '[]', 'queued', 'cloud_ok', 1, 1, 1, 1)
    old.prepare('INSERT INTO paper_summaries (id,paper_id,fields,created_at,updated_at) VALUES (?,?,?,?,?)').run(ulid(), paperId, stored, 1, 1)
    old.prepare('INSERT INTO projects (id,name,csl_style,created_at,updated_at) VALUES (?,?,?,?,?)').run(projectId, 'Old project', 'ama', 1, 1)
    old.prepare('INSERT INTO project_papers (id,project_id,paper_id,created_at,updated_at) VALUES (?,?,?,?,?)').run(ulid(), projectId, paperId, 1, 1)
    old.close()

    const current = openDatabase(directory)
    try {
      const client = current.db.$client
      expect(client.prepare('SELECT fields FROM paper_summaries').all()).toEqual([{ fields: stored }])
      expect(client.prepare('SELECT left_out_at FROM project_papers').all()).toEqual([{ left_out_at: null }])
      expect(readPaperSummary(current.db, paperId).fields.sampleSize).toEqual({ text: '924', status: 'confirmed', pageNumber: null })
    } finally {
      current.close()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('reads cells cleared from the table again, but never a value removed from one cell (0.2.2)', async () => {
  // Claude answers only Design, so a cleared cell it does not answer stays as it was.
  const stream = vi.fn<LlmProvider['stream']>(async function* () {
    yield { type: 'text', text: JSON.stringify({ fields: { studyDesign: { value: 'Changed design', evidence: [{ quote: sentence, pageNumber: 1 }] } } }) }
  })
  await withApp(async ({ db, call, project }) => {
    const cleared = seed(db, { title: 'Cleared paper', fields: { studyDesign: suggested('Cohort study'), sampleSize: suggested('31 participants') } })
    const single = seed(db, { title: 'Single paper', fields: { studyDesign: suggested('Cohort study'), sampleSize: suggested('31 participants') } })
    const id = await project([cleared, single])
    expect((await call('PUT', `/api/papers/${single}/summary`, put({ text: 'Cohort study', status: 'dismissed', pageNumber: 1 }))).status).toBe(200)
    expect(await (await call('POST', `/api/projects/${id}/evidence/remove`, { paperIds: [cleared] })).json()).toEqual({ values: 2, papers: 1 })

    // Both removals stay removed and can be shown, but only the cleared cells are blank for the next read.
    const rows = async (removed = false) => evidenceRowSchema.array()
      .parse(await (await call('GET', `/api/evidence?projectId=${id}${removed ? '&removed=1' : ''}`)).json())
    const byTitle = (list: Awaited<ReturnType<typeof rows>>, title: string) => list.find((row) => row.title === title)!
    const table = await rows()
    expect(byTitle(table, 'Cleared paper')).toMatchObject({ removed: ['studyDesign', 'sampleSize'], cleared: ['studyDesign', 'sampleSize'] })
    expect(byTitle(table, 'Single paper')).toMatchObject({ removed: ['studyDesign'], cleared: [] })
    for (const list of [table, await rows(true)]) {
      expect(rowsToFill(list, ['studyDesign', 'sampleSize']).readable.map(({ title }) => title)).toEqual(['Cleared paper'])
    }

    // Fill blank cells and Read again both read through here.
    const read = async (paperId: string) => paperSummarySchema.parse(await (await call('POST', `/api/papers/${paperId}/summary/suggest`)).json()).fields
    const fresh = await read(cleared)
    expect(fresh.studyDesign).toEqual({ text: 'Changed design', status: 'ai_suggested', pageNumber: 1, evidence: [{ quote: sentence, pageNumber: 1 }] })
    expect(fresh.sampleSize).toMatchObject({ text: '31 participants', status: 'dismissed', cleared: true })
    expect(stream.mock.calls[0][0].prompt.split('\n').find((line) => line.startsWith('Requested fields:'))).toContain('studyDesign')

    const kept = await read(single)
    expect(kept.studyDesign).toMatchObject({ text: 'Cohort study', status: 'dismissed' })
    expect(kept.studyDesign).not.toHaveProperty('cleared')
    expect(stream.mock.calls[1][0].prompt.split('\n').find((line) => line.startsWith('Requested fields:'))).not.toContain('studyDesign')
  }, stream)
})

it('marks values removed in bulk, and Restore gives back the suggestion exactly as it was', () => withApp(async ({ db, call }) => {
  const id = seed(db, { fields: { studyDesign: suggested('Cohort study', { warning: 'Check before confirming.' }), sampleSize: checked('924 people') } })
  summaryStore.dismissSuggestions(db, [id])
  expect(readPaperSummary(db, id).fields).toEqual({
    studyDesign: { ...suggested('Cohort study', { warning: 'Check before confirming.' }), status: 'dismissed', cleared: true },
    sampleSize: checked('924 people'),
  })
  expect((await call('PUT', `/api/papers/${id}/summary`, put({ text: 'Cohort study', status: 'ai_suggested', pageNumber: 1 }))).status).toBe(200)
  expect(readPaperSummary(db, id).fields.studyDesign).toEqual(suggested('Cohort study', { warning: 'Check before confirming.' }))
  // From the Summary tab, one paper at a time, too.
  const single = await call('DELETE', `/api/papers/${id}/summary/suggestions`)
  expect(paperSummarySchema.parse(await single.json()).fields.studyDesign).toMatchObject({ status: 'dismissed', cleared: true })
}))

it('marks values a table clear removed before 0.2.2, and leaves every other summary byte for byte', async () => {
  const root = await mkdtemp(join(tmpdir(), 'reader-m62-migration-'))
  try {
    const folder = join(root, 'old-migrations')
    await cp(migrationsFolder, folder, { recursive: true })
    const journalPath = join(folder, 'meta/_journal.json')
    const journal = JSON.parse(await readFile(journalPath, 'utf8')) as { entries: { idx: number }[] }
    journal.entries = journal.entries.filter(({ idx }) => idx <= 21)
    await writeFile(journalPath, JSON.stringify(journal))
    const directory = join(root, 'data')
    await mkdir(directory)
    const old = new Database(join(directory, 'library.sqlite'))
    migrate(drizzle(old), { migrationsFolder: folder })
    const removedAll = '{"studyDesign":{"text":"Cohort","status":"dismissed","pageNumber":1,"evidence":[{"quote":"cohort","pageNumber":1}]},"sampleSize":{"text":"924","status":"confirmed","pageNumber":null},"effect":{"text":"HR 2","status":"dismissed","pageNumber":null,"removedFrom":"confirmed"}}'
    // One suggestion removed by hand while another is still unchecked: no clear did this.
    const removedOne = '{"studyDesign":{"text":"Cohort","status":"dismissed","pageNumber":1},"sampleSize":{"text":"924","status":"ai_suggested","pageNumber":1}}'
    const broken = '{"studyDesign":'
    const rows = [removedAll, removedOne, broken].map((fields, index) => {
      const paperId = ulid()
      old.prepare('INSERT INTO papers (id,title,authors,read_status,ai_policy,has_text_layer,page_count,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
        .run(paperId, `Old paper ${index}`, '[]', 'queued', 'cloud_ok', 1, 1, 1, 1)
      old.prepare('INSERT INTO paper_summaries (id,paper_id,fields,created_at,updated_at) VALUES (?,?,?,?,?)').run(ulid(), paperId, fields, 1, 1)
      return paperId
    })
    old.close()

    const current = openDatabase(directory)
    try {
      const raw = (paperId: string) => (current.db.$client.prepare('SELECT fields, updated_at FROM paper_summaries WHERE paper_id = ?').get(paperId))
      expect(readPaperSummary(current.db, rows[0]).fields).toEqual({
        studyDesign: { text: 'Cohort', status: 'dismissed', pageNumber: 1, evidence: [{ quote: 'cohort', pageNumber: 1 }], cleared: true },
        sampleSize: { text: '924', status: 'confirmed', pageNumber: null },
        effect: { text: 'HR 2', status: 'dismissed', pageNumber: null, removedFrom: 'confirmed' },
      })
      expect(raw(rows[0])).toMatchObject({ updated_at: 1 })
      expect(raw(rows[1])).toEqual({ fields: removedOne, updated_at: 1 })
      expect(raw(rows[2])).toEqual({ fields: broken, updated_at: 1 })
    } finally {
      current.close()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
