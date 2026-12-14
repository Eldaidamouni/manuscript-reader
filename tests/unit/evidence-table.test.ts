import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SaxesParser } from 'saxes'
import { ulid } from 'ulid'
import { expect, it, vi } from 'vitest'

import { evidenceProgressSchema, evidenceRowSchema } from '../../src/shared/evidence'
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
  run: (tools: { db: ReaderDatabase; call: (method: string, path: string, body?: unknown) => Promise<Response>; rows: (query?: string) => Promise<ReturnType<typeof evidenceRowSchema.parse>[]>; settled: () => Promise<ReturnType<typeof evidenceProgressSchema.parse>> }) => Promise<void>,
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
      rows: async (query = '') => evidenceRowSchema.array().parse(await (await call('GET', '/api/evidence' + query)).json()),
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

it('lists saved values by year, follows a project, and explains which papers Claude cannot read', () => withApp(async ({ db, call, rows }) => {
  const newer = seed(db, { fields: { studyDesign: { text: 'Cohort', status: 'confirmed', pageNumber: 1 }, outcome: { text: ' ', status: 'empty', pageNumber: null } } })
  const older = seed(db, { year: 1999, aiPolicy: 'local_only', authors: ['Ann Zed'] })
  const undated = seed(db, { year: null, aiPolicy: 'no_ai', authors: ['Bo Able'] })
  seed(db, { deletedAt: new Date() })
  const scanned = seed(db, { year: 1998, hasTextLayer: false })
  const listed = await rows()
  expect(listed.map(({ paperId }) => paperId)).toEqual([newer, older, scanned, undated])
  expect(listed[0]).toMatchObject({ cells: { studyDesign: { text: 'Cohort', status: 'confirmed' } }, blocked: null })
  expect(listed[0].cells).not.toHaveProperty('outcome')
  expect(listed[0].costMicros).toBeGreaterThan(80_000)
  expect(listed.slice(1).every(({ blocked }) => blocked)).toBe(true)
  expect((await rows('?sort=oldest')).map(({ paperId }) => paperId)).toEqual([scanned, older, newer, undated])
  expect((await rows('?sort=author'))[0].paperId).toBe(undated)
  const project = await (await call('POST', '/api/projects', { name: 'P', targetJournal: null, cslStyle: 'ama' })).json() as { id: string }
  await call('PUT', `/api/projects/${project.id}/papers`, { paperIds: [older] })
  expect((await rows(`?projectId=${project.id}`)).map(({ paperId }) => paperId)).toEqual([older])
  expect((await call('GET', '/api/evidence?projectId=missing')).status).toBe(404)
}))

it('fills only blank cells in the chosen columns and keeps every existing value', async () => {
  const prompts: string[] = []
  const stream: LlmProvider['stream'] = async function* ({ prompt }) {
    prompts.push(prompt)
    yield { type: 'text', text: JSON.stringify({ fields: { studyDesign: quote('Changed'), sampleSize: quote('31 participants'), exposure: quote('Changed') } }) }
  }
  await withApp(async ({ db, call, rows, settled }) => {
    const suggested = { text: 'My earlier suggestion', status: 'ai_suggested' as const, pageNumber: 1 }
    const id = seed(db, { fields: { studyDesign: suggested, exposure: { text: 'Confirmed', status: 'confirmed', pageNumber: null } } })
    const full = seed(db, { year: 2000, fields: { sampleSize: suggested, studyDesign: suggested, exposure: suggested } })
    const body = { paperIds: [id, full, id], fields: ['studyDesign', 'sampleSize', 'exposure', 'relevance'] }
    expect((await call('POST', '/api/evidence/fill', body)).status).toBe(202)
    expect(await settled()).toMatchObject({ total: 2, done: 2, failures: [], stopped: null })
    expect(prompts).toHaveLength(1)
    expect(prompts[0].split('\n\n')[1]).toMatch(/^Requested fields: \{"sampleSize":"[^"]*"\}$/)
    expect((await rows())[0].cells).toMatchObject({
      studyDesign: { text: 'My earlier suggestion', status: 'ai_suggested' }, sampleSize: { text: '31 participants', status: 'ai_suggested' },
      exposure: { text: 'Confirmed', status: 'confirmed' },
    })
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
  await withApp(async ({ db, call, settled }) => {
    const paperIds = [1, 2, 3, 4].map(() => seed(db))
    const fill = async (ids: string[]) => { await call('POST', '/api/evidence/fill', { paperIds: ids, fields: ['studyDesign'] }); return settled() }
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
  await withApp(async ({ db, call, settled }) => {
    const body = { paperIds: [seed(db), seed(db)], fields: ['studyDesign'] }
    await call('POST', '/api/evidence/fill', body)
    expect((await call('POST', '/api/evidence/fill', body)).status).toBe(409)
    await call('POST', '/api/evidence/fill/stop')
    expect(await settled()).toMatchObject({ done: 0, failures: [], stopped: 'You stopped filling.' })
  }, stream)
})

it('exports every value exactly, always marks unconfirmed ones, and can leave them out', () => withApp(async ({ db, call }) => {
  const risky = '=HYPERLINK("http://x") & <b>1-3</b> | *HR* 0.37 (95% CI, 0.18–0.74)\nm² \u0007ok'
  const clean = risky.replace('\u0007', '')
  const evidence = [{ quote: 'First "quote" & more', pageNumber: 2 }, { quote: 'Second', pageNumber: 3 }]
  seed(db, {
    title: 'Risk & <benefit>', journal: 'Heart', doi: '10.1/x', authors: ['A. One', 'B. Two', 'C. Three'],
    fields: {
      effect: { text: risky, status: 'ai_suggested', pageNumber: 2, evidence, warning: 'Not found: 0.37.' },
      studyDesign: { text: '1-3', status: 'confirmed', pageNumber: 4 },
    },
  })
  seed(db, { title: 'Empty paper', authors: [], year: null })
  const exported = async (path: string) => unpack(new Uint8Array(await (await call('GET', '/api/evidence/export/' + path)).arrayBuffer()))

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

  for (const [path, name] of [['xlsx', 'xl/worksheets/sheet1.xml'], ['docx', 'word/document.xml']]) {
    const xml = (await exported(`${path}?fields=effect,studyDesign&confirmed=1`)).get(name) ?? ''
    expect(xml).toContain('1-3')
    expect(xml).not.toContain('0.37')
    expect(xml).not.toContain('Not confirmed')
  }
  expect((await call('GET', '/api/evidence/export/csv')).status).toBe(404)
  expect((await call('GET', '/api/evidence/export/xlsx?fields=unknown')).status).toBe(400)
}))
