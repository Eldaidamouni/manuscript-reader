import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { SaxesParser } from 'saxes'
import { ulid } from 'ulid'
import { expect, it, vi } from 'vitest'

import { readView, rowsToFill, saveView } from '../../src/client/evidenceView'
import { defaultEvidenceKeys, evidenceCoverageSchema, evidenceProgressSchema, evidenceRowSchema } from '../../src/shared/evidence'
import type { AiPolicy } from '../../src/shared/library'
import type { SummaryFields } from '../../src/shared/projects'
import type { LlmProvider } from '../../src/server/adapters/llm'
import { setLimits } from '../../src/server/ai-store'
import { createApp } from '../../src/server/app'
import { openDatabase, type ReaderDatabase } from '../../src/server/database'
import { studyLabel } from '../../src/shared/passages'
import { pages, papers, paperSummaries } from '../../src/server/schema'

const origin = 'http://127.0.0.1'
const sentence = 'This was a cohort study of 31 participants.'
const quote = (text: string) => ({ value: text, evidence: [{ quote: sentence, pageNumber: 1 }] })

type Seed = Partial<typeof papers.$inferInsert> & { fields?: SummaryFields; aiPolicy?: AiPolicy }

function seed(db: ReaderDatabase, { fields, ...values }: Seed = {}) {
  const id = ulid()
  const times = { createdAt: new Date(), updatedAt: new Date() }
  db.insert(papers).values({
    id, title: 'A cohort study', authors: ['Jiaman Hu'], year: 2024, readStatus: 'queued', aiPolicy: 'cloud_ok', hasTextLayer: true,
    pageCount: 1, fileSha256: id, ...times, ...values,
  }).run()
  db.insert(pages).values({ id: ulid(), paperId: id, pageNumber: 1, text: sentence, ...times }).run()
  if (fields) db.insert(paperSummaries).values({ id: ulid(), paperId: id, fields, ...times }).run()
  return id
}

async function withApp(
  run: (tools: {
    db: ReaderDatabase; call: (method: string, path: string, body?: unknown) => Promise<Response>
    rows: (query: string) => Promise<ReturnType<typeof evidenceRowSchema.parse>[]>
    settled: () => Promise<ReturnType<typeof evidenceProgressSchema.parse>>
    project: (paperIds: string[], name?: string) => Promise<string>
  }) => Promise<void>,
  stream: LlmProvider['stream'] = async function* () { throw new Error('Unexpected request.') },
) {
  const directory = await mkdtemp(join(tmpdir(), 'reader-m10-'))
  const { db, close } = openDatabase(directory)
  const provider: LlmProvider = { name: 'anthropic', model: 'claude-opus-5-5', baseUrl: new URL('https://api.anthropic.com'), stream }
  const app = createApp(db, directory, { getProvider: () => provider })
  const call = async (method: string, path: string, body?: unknown) => app.request(origin + path, {
    method, headers: { 'Content-Type': 'application/json', Origin: origin }, body: body === undefined ? undefined : JSON.stringify(body),
  })
  const progress = async () => evidenceProgressSchema.parse(await (await call('GET', '/api/evidence/fill')).json())
  try {
    await run({
      db, call,
      rows: async (query) => evidenceRowSchema.array().parse(await (await call('GET', '/api/evidence' + query)).json()),
      project: async (paperIds, name = 'P') => {
        const { id } = await (await call('POST', '/api/projects', { name, targetJournal: null, cslStyle: 'ama' })).json() as { id: string }
        expect((await call('PUT', `/api/projects/${id}/papers`, { paperIds })).ok).toBe(true)
        return id
      },
      settled: () => vi.waitFor(async () => {
        const state = await progress()
        expect(state.running).toBe(false)
        return state
      }),
    })
  } finally {
    close()
    await rm(directory, { recursive: true, force: true })
  }
}

/** Open an exported file with the system's own unzip, and fail on malformed XML. */
function unpack(bytes: Uint8Array) {
  const directory = mkdtempSync(join(tmpdir(), 'reader-office-'))
  try {
    const file = join(directory, 'file.zip')
    writeFileSync(file, bytes)
    execFileSync('/usr/bin/unzip', ['-tqq', file])
    const names = execFileSync('/usr/bin/unzip', ['-Z1', file], { encoding: 'utf8' }).trim().split('\n')
    return new Map(names.map((name) => {
      const xml = execFileSync('/usr/bin/unzip', ['-p', file, name.replace(/[[\]]/g, '\\$&')], { encoding: 'utf8' })
      new SaxesParser({ xmlns: true }).write(xml).close()
      return [name, xml]
    }))
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

const unescape = (text: string) => text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&')
const readSheet = (xml = '') => [...xml.matchAll(/<row [^>]*>(.*?)<\/row>/gs)].map(([, row]) =>
  [...row.matchAll(/<c [^>]*?(?:\/>|>(.*?)<\/c>)/gs)].map(([, cell = '']) => unescape(cell.replace(/<[^>]+>/g, ''))))
const readTable = (xml = '') => [...xml.matchAll(/<w:tr>(.*?)<\/w:tr>/gs)].map(([, row]) =>
  [...row.matchAll(/<w:tc>(.*?)<\/w:tc>/gs)].map(([, cell]) => unescape(cell.replace(/<w:br\/>/g, '\n').replace(/<\/w:p>/g, '\n').replace(/<[^>]+>/g, '')).trim()))

it('names studies the way a table does', () => {
  const label = (authors: string[], year: number | null = 2024) => studyLabel({ authors, year, title: 'Title' })
  expect(label(['Jiaman Hu'])).toBe('Hu 2024')
  expect(label(['Hu, Jiaman', 'Chi, Jianing'])).toBe('Hu and Chi 2024')
  expect(label(['G. Silbernagel', 'B. Schottker', 'S. Appelbaum'], 2013)).toBe('Silbernagel et al. 2013')
  expect(label(['SPRINT Research Group'], null)).toBe('SPRINT Research Group')
  expect(label([])).toBe('Title')
})

it('lists a project\'s saved values by year, and explains which papers Claude cannot read', () => withApp(async ({ db, rows, project }) => {
  const newer = seed(db, { fields: { studyDesign: { text: 'Cohort', status: 'confirmed', pageNumber: 1 }, outcome: { text: ' ', status: 'empty', pageNumber: null } } })
  const older = seed(db, { year: 1999, aiPolicy: 'local_only', authors: ['Ann Zed'] })
  const undated = seed(db, { year: null, aiPolicy: 'no_ai', authors: ['Bo Able'] })
  const deleted = seed(db)
  const scanned = seed(db, { year: 1998, hasTextLayer: false })
  const outside = seed(db, { year: 2001 })
  const id = await project([newer, older, undated, deleted, scanned])
  db.update(papers).set({ deletedAt: new Date() }).where(eq(papers.id, deleted)).run()
  const listed = await rows(`?projectId=${id}`)
  expect(listed.map(({ paperId }) => paperId)).toEqual([newer, older, scanned, undated])
  expect(listed.map(({ paperId }) => paperId)).not.toContain(outside)
  expect(listed[0]).toMatchObject({ cells: { studyDesign: { text: 'Cohort', status: 'confirmed' } }, blocked: null })
  expect(listed[0].cells).not.toHaveProperty('outcome')
  expect(listed[0].costMicros).toBeGreaterThan(80_000)
  expect(listed.slice(1).every(({ blocked }) => blocked)).toBe(true)
  expect((await rows(`?projectId=${id}&sort=oldest`)).map(({ paperId }) => paperId)).toEqual([scanned, older, newer, undated])
  expect((await rows(`?projectId=${id}&sort=author`))[0].paperId).toBe(undated)
  await project([outside], 'Other')
  expect((await rows(`?projectId=${id}`)).map(({ paperId }) => paperId)).not.toContain(outside)
}))

it('has no table of the whole library: a project is needed, and must exist', () => withApp(async ({ db, call, project }) => {
  const id = await project([seed(db)])
  for (const path of ['/api/evidence', '/api/evidence?sort=newest', '/api/evidence/export/xlsx?fields=studyDesign', '/api/evidence/export/docx']) {
    const response = await call('GET', path)
    expect(response.status, path).toBe(400)
    expect(await response.json(), path).toEqual({ error: 'Choose a project.' })
  }
  for (const path of ['/api/evidence?projectId=missing', `/api/evidence?projectId=${ulid()}`, `/api/evidence/export/xlsx?projectId=${ulid()}`]) {
    expect((await call('GET', path)).status, path).toBe(404)
  }
  await call('DELETE', `/api/projects/${id}`)
  expect((await call('GET', `/api/evidence?projectId=${id}`)).status).toBe(404)
}))

it('fills only papers of the project it names, one fill at a time, and says which project it is for', async () => {
  const prompts: string[] = []
  const stream: LlmProvider['stream'] = async function* ({ prompt }) {
    prompts.push(prompt)
    yield { type: 'text', text: JSON.stringify({ fields: { studyDesign: quote('Cohort') } }) }
  }
  await withApp(async ({ db, call, settled, project }) => {
    const inside = seed(db)
    const outside = seed(db)
    const id = await project([inside])
    const fill = (body: unknown) => call('POST', '/api/evidence/fill', body)
    expect((await fill({ paperIds: [inside] })).status).toBe(400)
    expect((await fill({ projectId: ulid(), paperIds: [inside] })).status).toBe(404)
    const refused = await fill({ projectId: id, paperIds: [inside, outside] })
    expect(refused.status).toBe(400)
    expect(await refused.json()).toEqual({ error: 'Choose papers from this project.' })
    expect(await settled()).toMatchObject({ total: 0, projectId: null })
    expect(prompts).toHaveLength(0)

    expect((await fill({ projectId: id, paperIds: [inside] })).status).toBe(202)
    expect(await settled()).toMatchObject({ total: 1, done: 1, failures: [], projectId: id })
    expect(prompts).toHaveLength(1)
  }, stream)
})

it('counts what Claude has read in a project, and what it could read', () => withApp(async ({ db, call, project }) => {
  const suggested = { text: 'Cohort', status: 'ai_suggested' as const, pageNumber: 1, evidence: [{ quote: sentence, pageNumber: 1 }] }
  const read = seed(db, { fields: { studyDesign: suggested } })
  const notReported = seed(db, { fields: { competingRisks: { text: 'Not reported', status: 'ai_suggested', pageNumber: null, evidence: [] } } })
  const confirmedAfterReading = seed(db, { fields: { studyDesign: { ...suggested, status: 'confirmed' } } })
  const typedByHand = seed(db, { fields: { relevance: { text: 'Mine', status: 'confirmed', pageNumber: null } } })
  const unread = seed(db)
  const scanned = seed(db, { hasTextLayer: false })
  const abstractOnly = seed(db, { fileSha256: null, pageCount: 0, hasTextLayer: false, abstract: 'Background. A cohort of 31 adults.' })
  const freeLink = seed(db, { fileSha256: null, pageCount: 0, hasTextLayer: false, openAccess: { free: true, url: 'https://example.org/a.pdf', pdf: true } })
  const inPmc = seed(db, { fileSha256: null, pageCount: 0, hasTextLayer: false, pmcid: 'PMC123' })
  const nothing = seed(db, { fileSha256: null, pageCount: 0, hasTextLayer: false, openAccess: { free: false, url: null, pdf: false } })
  const gone = seed(db)
  seed(db, { fields: { studyDesign: suggested } })
  const id = await project([read, notReported, confirmedAfterReading, typedByHand, unread, scanned, abstractOnly, freeLink, inPmc, nothing, gone])
  db.update(papers).set({ deletedAt: new Date() }).where(eq(papers.id, gone)).run()
  for (const paperId of [abstractOnly, freeLink, inPmc, nothing]) db.delete(pages).where(eq(pages.paperId, paperId)).run()

  const response = await call('GET', `/api/projects/${id}/evidence/coverage`)
  expect(response.status).toBe(200)
  const coverage = evidenceCoverageSchema.parse(await response.json())
  expect(coverage).toEqual({
    total: 10, read: 3, withText: 5, scanned: 1, withoutPdf: 4, withAbstract: 1, freeCopy: 2,
    toRead: expect.arrayContaining([typedByHand, unread, abstractOnly]),
    quotes: { values: 0, paperIds: [], costMicros: 0 },
  })
  // A paper without a PDF is read from its abstract.
  expect(coverage.toRead).toHaveLength(3)
  expect((await call('GET', `/api/projects/${ulid()}/evidence/coverage`)).status).toBe(404)
}))

it('prices a paper without a PDF from its abstract', () => withApp(async ({ db, rows, project }) => {
  const withAbstract = seed(db, { fileSha256: null, pageCount: 0, hasTextLayer: false, abstract: 'x'.repeat(21_000) })
  const without = seed(db, { fileSha256: null, pageCount: 0, hasTextLayer: false, abstract: 'x' })
  for (const paperId of [withAbstract, without]) db.delete(pages).where(eq(pages.paperId, paperId)).run()
  const id = await project([withAbstract, without])
  const cost = new Map((await rows(`?projectId=${id}`)).map(({ paperId, costMicros }) => [paperId, costMicros ?? 0]))
  // 21,000 characters are about 10,000 tokens of input.
  expect((cost.get(withAbstract) ?? 0) - (cost.get(without) ?? 0)).toBeGreaterThanOrEqual(39_000)
}))

it('remembers the columns and order of each project, starting from the old shared choice', () => {
  const saved = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => { saved.set(key, value) },
  })
  try {
    saved.set('reader-evidence-view', JSON.stringify({ columns: ['outcome', 'effect'], sort: 'oldest' }))
    expect(readView('A')).toEqual({ columns: ['outcome', 'effect'], sort: 'oldest' })
    saveView('A', { columns: ['studyDesign'], sort: 'author' })
    expect(readView('A')).toEqual({ columns: ['studyDesign'], sort: 'author' })
    expect(readView('B')).toEqual({ columns: ['outcome', 'effect'], sort: 'oldest' })
    saved.clear()
    expect(readView('C')).toEqual({ columns: defaultEvidenceKeys, sort: 'newest' })
  } finally {
    vi.unstubAllGlobals()
  }
})

it('offers to read an unread paper only when it has a blank cell Claude may fill in the columns shown', () => withApp(async ({ db, call, rows, project }) => {
  const mine = (text: string) => ({ text, status: 'confirmed' as const, pageNumber: null })
  const typed = Object.fromEntries(defaultEvidenceKeys.map((key) => [key, mine('Typed by hand')])) as SummaryFields
  const handFilled = seed(db, { year: 2024, fields: typed })
  const blank = seed(db, { year: 2023 })
  const kept = seed(db, { year: 2022, aiPolicy: 'local_only' })
  const id = await project([handFilled, blank, kept])
  const { toRead } = evidenceCoverageSchema.parse(await (await call('GET', `/api/projects/${id}/evidence/coverage`)).json())
  // Claude has read none of them, so the coverage line counts all three as unread.
  expect(toRead).toEqual(expect.arrayContaining([handFilled, blank, kept]))
  const unread = (await rows(`?projectId=${id}`)).filter(({ paperId }) => toRead.includes(paperId))
  const ids = (list: { paperId: string }[]) => list.map(({ paperId }) => paperId)

  const shown = rowsToFill(unread, defaultEvidenceKeys)
  expect(ids(shown.readable)).toEqual([blank])
  expect(ids(shown.skipped)).toEqual([kept])
  expect(shown.fields).toEqual(defaultEvidenceKeys)
  // A blank column that Claude may fill brings the hand-filled paper back.
  expect(ids(rowsToFill(unread, [...defaultEvidenceKeys, 'limitations']).readable)).toEqual([handFilled, blank])
  // Relevance is the reader's own judgment: showing only it offers nothing to read.
  expect(rowsToFill(unread, ['relevance'])).toEqual({ fields: [], readable: [], skipped: [] })
}))

it('reads each paper for every value that is not checked or removed, and replaces Claude\'s earlier unchecked values', async () => {
  const prompts: string[] = []
  const stream: LlmProvider['stream'] = async function* ({ prompt }) {
    prompts.push(prompt)
    yield { type: 'text', text: JSON.stringify({ fields: { studyDesign: quote('Changed'), sampleSize: quote('31 participants'), exposure: quote('Changed') } }) }
  }
  await withApp(async ({ db, call, rows, settled, project }) => {
    const suggested = { text: 'My earlier suggestion', status: 'ai_suggested' as const, pageNumber: 1 }
    const id = seed(db, { fields: { studyDesign: suggested, exposure: { text: 'Confirmed', status: 'confirmed', pageNumber: null } } })
    const full = seed(db, { year: 2000, fields: { sampleSize: suggested, studyDesign: suggested, exposure: { ...suggested, status: 'dismissed' } } })
    const projectId = await project([id, full])
    const body = { projectId, paperIds: [id, full, id] }
    expect((await call('POST', '/api/evidence/fill', body)).status).toBe(202)
    expect(await settled()).toMatchObject({ total: 2, done: 2, failures: [], stopped: null })
    expect(prompts).toHaveLength(2)
    const asked = prompts.map((prompt) => Object.keys(JSON.parse(prompt.split('\n\n')[1].replace(/^Requested fields: /, '')) as object))
    expect(asked[0]).toContain('studyDesign')
    expect(asked[0]).not.toContain('exposure')
    expect(asked[1]).not.toContain('exposure')
    expect(asked.every((keys) => keys.includes('aim') && !keys.includes('relevance'))).toBe(true)
    const [first, second] = await rows(`?projectId=${projectId}`)
    expect(first.cells).toMatchObject({
      studyDesign: { text: 'Changed', status: 'ai_suggested' }, sampleSize: { text: '31 participants', status: 'ai_suggested' },
      exposure: { text: 'Confirmed', status: 'confirmed' },
    })
    expect(second.cells).toMatchObject({ studyDesign: { text: 'Changed' }, sampleSize: { text: '31 participants' } })
    expect(second.cells).not.toHaveProperty('exposure')
    expect(second.removed).toEqual(['exposure'])
  }, stream)
})

it('reports a failed paper and continues, but stops when failures repeat or the limit is reached', async () => {
  let failing = new Set<number>()
  let requests = 0
  const stream: LlmProvider['stream'] = async function* () {
    requests += 1
    if (failing.has(requests)) throw new Error('Connection lost.')
    yield { type: 'text', text: JSON.stringify({ fields: { studyDesign: quote('Cohort') } }) }
  }
  await withApp(async ({ db, call, settled, project }) => {
    const paperIds = [1, 2, 3, 4].map(() => seed(db))
    const projectId = await project(paperIds)
    const fill = async (ids: string[]) => { await call('POST', '/api/evidence/fill', { projectId, paperIds: ids }); return settled() }
    failing = new Set([1])
    const first = await fill(paperIds.slice(0, 2))
    expect(first).toMatchObject({ done: 2, stopped: null, failures: [{ paperId: paperIds[0] }] })
    failing = new Set([3, 4])
    expect(await fill([paperIds[0], paperIds[2], paperIds[3]])).toMatchObject({ done: 1, total: 3, stopped: expect.any(String) })
    expect(requests).toBe(4)
    setLimits(db, { monthlyCap: 1 })
    expect(await fill([paperIds[0], paperIds[2]])).toMatchObject({ done: 0, stopped: expect.any(String), failures: [{ paperId: paperIds[0] }] })
    expect(requests).toBe(4)
  }, stream)
})

it('can be stopped, and refuses to start twice', async () => {
  const stream: LlmProvider['stream'] = async function* ({ signal }) {
    await new Promise((_, reject) => signal?.addEventListener('abort', () => reject(new Error('Canceled.'))))
    yield { type: 'text', text: '' }
  }
  await withApp(async ({ db, call, settled, project }) => {
    const paperIds = [seed(db), seed(db)]
    const body = { projectId: await project(paperIds), paperIds }
    await call('POST', '/api/evidence/fill', body)
    expect((await call('POST', '/api/evidence/fill', body)).status).toBe(409)
    // Any other project waits too.
    const other = seed(db)
    expect((await call('POST', '/api/evidence/fill', { projectId: await project([other], 'Other'), paperIds: [other] })).status).toBe(409)
    await call('POST', '/api/evidence/fill/stop')
    expect(await settled()).toMatchObject({ done: 0, failures: [], stopped: 'You stopped filling.' })
  }, stream)
})

it('exports a project\'s values exactly, always marks unconfirmed ones, and can leave them out', () => withApp(async ({ db, call, project }) => {
  const risky = '=HYPERLINK("http://x") & <b>1-3</b> | *HR* 0.37 (95% CI, 0.18–0.74)\nm² \u0007ok'
  const clean = risky.replace('\u0007', '')
  const evidence = [{ quote: 'First "quote" & more', pageNumber: 2 }, { quote: 'Second', pageNumber: 3 }]
  const first = seed(db, {
    title: 'Risk & <benefit>', journal: 'Heart', doi: '10.1/x', authors: ['A. One', 'B. Two', 'C. Three'],
    fields: {
      effect: { text: risky, status: 'ai_suggested', pageNumber: 2, evidence, warning: 'Not found: 0.37.' },
      studyDesign: { text: '1-3', status: 'confirmed', pageNumber: 4 },
    },
  })
  const empty = seed(db, { title: 'Empty paper', authors: [], year: null })
  seed(db, { title: 'Not in the project', fields: { studyDesign: { text: 'Elsewhere', status: 'confirmed', pageNumber: 1 } } })
  const id = await project([first, empty], 'Lp(a) & stroke')
  const exported = async (path: string) => unpack(new Uint8Array(await (await call('GET', `/api/evidence/export/${path}&projectId=${id}`)).arrayBuffer()))

  const book = await exported('xlsx?fields=effect,studyDesign')
  expect(readSheet(book.get('xl/worksheets/sheet1.xml'))).toEqual([
    ['Study', 'Title', 'Journal', 'Year', 'DOI', 'Design', 'Main result'],
    ['One et al. 2024', 'Risk & <benefit>', 'Heart', '2024', '10.1/x', '1-3', `[Not confirmed] ${clean}`],
    ['Empty paper', 'Empty paper', '', '', '', '', ''],
  ])
  expect(book.get('xl/worksheets/sheet1.xml')).not.toContain('<f>')
  expect(readSheet(book.get('xl/worksheets/sheet2.xml')).slice(1)).toEqual([
    ['One et al. 2024', 'Risk & <benefit>', 'Design', 'Confirmed', '4', '', ''],
    ['One et al. 2024', 'Risk & <benefit>', 'Main result', 'Not confirmed', '2', 'First "quote" & more', 'Not found: 0.37.'],
    ['One et al. 2024', 'Risk & <benefit>', 'Main result', 'Not confirmed', '3', 'Second', 'Not found: 0.37.'],
  ])

  const word = (await exported('docx?fields=effect,studyDesign')).get('word/document.xml')
  expect(readTable(word?.replace('<w:trPr><w:tblHeader/></w:trPr>', ''))).toEqual([
    ['Study', 'Design', 'Main result'],
    ['One et al. 2024\nRisk & <benefit>. Heart', '1-3', `[Not confirmed] ${clean}`],
    ['Empty paper', '', ''],
  ])
  expect(word).toContain('marks a value that Claude suggested')
  expect(word).toContain('Evidence table: Lp(a) &amp; stroke')
  expect(word).not.toContain('Elsewhere')

  for (const [path, name] of [['xlsx', 'xl/worksheets/sheet1.xml'], ['docx', 'word/document.xml']]) {
    const xml = (await exported(`${path}?fields=effect,studyDesign&confirmed=1`)).get(name) ?? ''
    expect(xml).toContain('1-3')
    expect(xml).not.toContain('0.37')
    expect(xml).not.toContain('Not confirmed')
  }
  expect((await call('GET', `/api/evidence/export/csv?projectId=${id}`)).status).toBe(404)
  expect((await call('GET', `/api/evidence/export/xlsx?fields=unknown&projectId=${id}`)).status).toBe(400)
}))
