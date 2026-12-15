import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { ulid } from 'ulid'
import { describe, expect, it, vi } from 'vitest'

import { aiSettingsSchema } from '../../src/shared/ai'
import { paperSchema, type AiPolicy } from '../../src/shared/library'
import { literatureSearchSchema, literatureSummarySchema, type LiteratureSearch, type PubMedRecord } from '../../src/shared/literature'
import type { LlmProvider } from '../../src/server/adapters/llm'
import type { PubMedProvider } from '../../src/server/adapters/pubmed'
import { createApp } from '../../src/server/app'
import { openDatabase, type ReaderDatabase } from '../../src/server/database'
import { saveHighlight } from '../../src/server/library-store'
import { pages, papers, searches } from '../../src/server/schema'

type TestApp = ReturnType<typeof createApp>
const origin = 'http://127.0.0.1'
const privateSelection = 'A private excerpt from the original document.'
const firstPmid = '38682102'
const secondPmid = '40988777'
const firstDoi = '10.3389/fcvm.2024.1342379'
const availableRecord: PubMedRecord = {
  pmid: firstPmid, doi: firstDoi, pmcid: 'PMC11048043',
  title: 'Official PubMed fixture title', authors: ['Jiaman Hu', 'Jianing Chi'],
  journal: 'Frontiers in Cardiovascular Medicine', year: 2024, abstract: 'A public abstract describing this cohort.',
}
const noAbstract: PubMedRecord = {
  pmid: secondPmid, doi: null, pmcid: null, title: 'Title without abstract', authors: [],
  journal: null, year: null, abstract: null,
}

async function withDatabase(run: (database: ReturnType<typeof openDatabase>) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), 'reader-m3-'))
  const database = openDatabase(directory)
  try {
    await run(database)
  } finally {
    database.close()
    await rm(directory, { recursive: true, force: true })
  }
}

function request(app: TestApp, method: 'GET' | 'POST', path: string, value?: unknown) {
  return app.request(origin + path, {
    method,
    headers: { 'Content-Type': 'application/json', Origin: origin },
    body: value === undefined ? undefined : JSON.stringify(value),
  })
}

function seedSource(db: ReaderDatabase, aiPolicy: AiPolicy) {
  const paperId = ulid()
  const now = new Date()
  db.insert(papers).values({
    id: paperId, title: 'Private source title', authors: [], aiPolicy, pmid: '123456',
    readStatus: 'reading', hasTextLayer: true, pageCount: 1, createdAt: now, updatedAt: now,
  }).run()
  db.insert(pages).values({
    id: ulid(), paperId, pageNumber: 1, text: privateSelection, createdAt: now, updatedAt: now,
  }).run()
  const highlight = saveHighlight(db, paperId, {
    kind: 'text', style: 'highlight', pageNumber: 1, color: 'yellow', quote: privateSelection,
    rects: [{ left: 0.1, top: 0.1, right: 0.2, bottom: 0.2 }],
  })
  return { paperId, highlightId: highlight.id }
}

function pubMed() {
  const search = vi.fn<PubMedProvider['search']>(async () => [availableRecord, noAbstract])
  const similar = vi.fn<PubMedProvider['similar']>(async () => [availableRecord])
  const byPmid = vi.fn<PubMedProvider['byPmid']>(async () => availableRecord)
  const count = vi.fn<PubMedProvider['count']>(async () => 340)
  const page = vi.fn<PubMedProvider['page']>(async () => ({ total: 2, next: 2, records: [availableRecord, noAbstract] }))
  return { search, similar, byPmid, count, page }
}

function llm(baseUrl: URL | null = null) {
  const stream = vi.fn<LlmProvider['stream']>(async function* ({ prompt }) {
    yield {
      type: 'text',
      text: prompt.includes('PUBMED_QUERY')
        ? 'orthostatic hypotension[Title/Abstract]'
        : 'A cohort was described [PMID:38682102]. A missing abstract supports this [PMID:40988777]. An unknown citation [PMID:999999].',
    }
    yield { type: 'usage', inputTokens: 18, outputTokens: 8 }
  })
  return { name: baseUrl ? 'stub-remote' : 'fake', model: 'fixture', baseUrl, stream }
}

describe('M3 literature API', () => {
  it('separates proposal, accepted PubMed query, and abstract evidence, then persists results and warnings', () => withDatabase(async ({ db, dataDirectory }) => {
    const source = seedSource(db, 'local_only')
    const ncbi = pubMed()
    const provider = llm()
    const app = createApp(db, dataDirectory, { getPubMed: () => ncbi, getProvider: () => provider })
    const input = { question: 'What related cohort studies exist?', context: { ...source, selectedText: privateSelection } }
    const proposed = await request(app, 'POST', '/api/literature/propose', input)
    expect(await proposed.json()).toEqual({ query: 'orthostatic hypotension[Title/Abstract]' })
    expect(provider.stream.mock.calls[0][0].prompt).toContain(privateSelection)
    expect(ncbi.page).not.toHaveBeenCalled()

    const edited = 'hypotension AND cohort'
    const response = await request(app, 'POST', '/api/literature/searches', { ...input, query: edited })
    expect(response.status).toBe(201)
    expect(ncbi.page.mock.calls[0].slice(0, 2)).toEqual([edited, 0])
    const search = literatureSearchSchema.parse(await response.json())
    expect(search).toMatchObject({ context: { ...source, selectedText: privateSelection, pageNumber: 1 } })
    expect(search.results.map(({ pmid, rank }) => [pmid, rank])).toEqual([[firstPmid, 1], [secondPmid, 2]])

    const summarized = await request(app, 'POST', '/api/literature/searches/' + search.id + '/summarize')
    expect(summarized.status).toBe(200)
    const summary = literatureSummarySchema.parse(await summarized.json())
    expect(summary).toEqual({ text: 'A cohort was described [PMID:38682102].', omitted: 2, covered: 2 })
    const prompt = provider.stream.mock.calls[1][0].prompt
    expect(provider.stream.mock.calls[1][0].system).toMatch(/null results.*lost after adjustment.*disagree/)
    expect(prompt).toContain(availableRecord.abstract)
    expect(prompt).not.toContain(privateSelection)
    expect(prompt).not.toContain(secondPmid)
    const saved = await request(app, 'GET', '/api/literature/searches?highlightId=' + source.highlightId)
    expect(await saved.json()).toEqual([{ ...search, summary }])
    const settings = aiSettingsSchema.parse(await (await request(app, 'GET', '/api/ai/settings')).json())
    expect(settings).toMatchObject({ usedTokens: 52, estimated: false })
  }))

  it('never calls an AI provider for prohibited source policies, even when a manual search exists', () => withDatabase(async ({ db, dataDirectory }) => {
    const blocked = seedSource(db, 'no_ai')
    const localOnly = seedSource(db, 'local_only')
    const provider = llm(new URL('https://localhost.example.invalid'))
    const getProvider = vi.fn(() => provider)
    const app = createApp(db, dataDirectory, { getPubMed: pubMed, getProvider })
    const question = { question: 'What is the clinical question?' }
    expect((await request(app, 'POST', '/api/literature/propose', { ...question, context: blocked })).status).toBe(403)
    expect(getProvider).not.toHaveBeenCalled()
    expect((await request(app, 'POST', '/api/literature/propose', { ...question, context: localOnly })).status).toBe(403)

    const result = await request(app, 'POST', '/api/literature/searches', {
      ...question, context: blocked, query: 'reviewed manual query',
    })
    const search = literatureSearchSchema.parse(await result.json())
    expect((await request(app, 'POST', '/api/literature/searches/' + search.id + '/summarize')).status).toBe(403)
    expect(provider.stream).not.toHaveBeenCalled()
  }))

  it('queues and attaches an open-access PDF once, keeping the persisted PubMed metadata and related-paper context', () => withDatabase(async ({ db, dataDirectory }) => {
    const ncbi = pubMed()
    const bytes = await readFile(new URL('../fixtures/cardiology.pdf', import.meta.url))
    const findPdf = vi.fn(async () => bytes)
    const app = createApp(db, dataDirectory, { getPubMed: () => ncbi, getUnpaywall: () => ({ findPdf, locate: async () => null }) })
    const result = await request(app, 'POST', '/api/literature/searches', { question: 'Any results?', query: 'cohort' })
    const search = literatureSearchSchema.parse(await result.json())
    const path = '/api/literature/searches/' + search.id + '/results/' + firstPmid + '/queue'
    const queued = await Promise.all([request(app, 'POST', path), request(app, 'POST', path)])
    const [paper, duplicate] = await Promise.all(queued.map(async (response) => paperSchema.parse(await response.json())))
    expect(paper).toEqual(duplicate)
    expect(paper).toMatchObject({
      pmid: firstPmid, doi: firstDoi, readStatus: 'queued', title: availableRecord.title,
      hasTextLayer: true, pageCount: 11,
    })
    expect(paper.fileSha256).toMatch(/^[a-f0-9]{64}$/)
    expect(findPdf).toHaveBeenCalledTimes(1)

    const history = await request(app, 'GET', '/api/literature/searches')
    expect(await history.json()).toMatchObject([{ results: [{ addedPaperId: paper.id }, { addedPaperId: null }] }])
    const related = await request(app, 'POST', '/api/papers/' + paper.id + '/similar')
    expect(literatureSearchSchema.parse(await related.json())).toMatchObject({ source: 'similar', context: { paperId: paper.id } })
    expect(ncbi.similar.mock.calls[0][0]).toBe(firstPmid)
  }))

  it('keeps a metadata-only record after OA failure and attaches a later imported PDF by DOI', () => withDatabase(async ({ db, dataDirectory }) => {
    const app = createApp(db, dataDirectory, { getPubMed: pubMed, getUnpaywall: () => ({ findPdf: async () => null, locate: async () => null }) })
    const created = await request(app, 'POST', '/api/literature/searches', { question: 'Any results?', query: 'cohort' })
    const search = literatureSearchSchema.parse(await created.json())
    const response = await request(app, 'POST', '/api/literature/searches/' + search.id + '/results/' + firstPmid + '/queue')
    const queued = paperSchema.parse(await response.json())
    expect(queued).toMatchObject({ fileSha256: null, readStatus: 'queued' })

    const bytes = await readFile(new URL('../fixtures/cardiology.pdf', import.meta.url))
    const form = new FormData()
    form.set('file', new File([bytes], 'manual.pdf', { type: 'application/pdf' }))
    const imported = await app.request(origin + '/api/papers/import', { method: 'POST', body: form })
    expect(imported.status).toBe(200)
    const attached = paperSchema.parse(await imported.json())
    expect(attached).toMatchObject({ id: queued.id, pmid: firstPmid, hasTextLayer: true })
    expect(await (await request(app, 'GET', '/api/papers')).json()).toEqual([attached])
  }))
})

function study(position: number): PubMedRecord {
  return {
    pmid: String(7000 + position), title: 'Study ' + position, authors: [], journal: null, year: 2000 + (position % 25),
    abstract: 'Abstract ' + position + '.', doi: null, pmcid: null,
  }
}

/** PubMed with `total` articles in best-match order, answered 20 at a time. */
function pagedPubMed(total: number) {
  const ncbi = pubMed()
  ncbi.page.mockImplementation(async (_term, start) => {
    const end = Math.min(total, start + 20)
    return { total, next: end, records: Array.from({ length: Math.max(0, end - start) }, (_, index) => study(start + index + 1)) }
  })
  return ncbi
}

async function more(app: TestApp, id: string) {
  const response = await request(app, 'POST', '/api/literature/searches/' + id + '/more')
  return { status: response.status, body: await response.json() as unknown }
}

describe('M40 more PubMed results', () => {
  it('saves the total with a new search and loads the next 20 in PubMed order until there are no more', () => withDatabase(async ({ db, dataDirectory }) => {
    const ncbi = pagedPubMed(45)
    const app = createApp(db, dataDirectory, { getPubMed: () => ncbi })
    const created = await request(app, 'POST', '/api/literature/searches', { question: 'troponin', query: 'troponin' })
    const search = literatureSearchSchema.parse(await created.json())
    expect(search).toMatchObject({ matched: 45, considered: 20 })
    expect(search.results).toHaveLength(20)

    const second = await more(app, search.id)
    expect(second.status).toBe(200)
    const loaded = literatureSearchSchema.parse(second.body)
    expect(ncbi.page.mock.calls[1].slice(0, 2)).toEqual(['troponin', 20])
    expect(loaded).toMatchObject({ id: search.id, matched: 45, considered: 40 })
    expect(loaded.results.map(({ rank }) => rank)).toEqual(Array.from({ length: 40 }, (_, index) => index + 1))
    expect(loaded.results.map(({ pmid }) => pmid)).toEqual(Array.from({ length: 40 }, (_, index) => study(index + 1).pmid))

    const third = literatureSearchSchema.parse((await more(app, search.id)).body)
    expect(third).toMatchObject({ considered: 45 })
    expect(third.results).toHaveLength(45)
    const end = await more(app, search.id)
    expect(end).toEqual({ status: 409, body: { error: 'PubMed has no more articles for this search.' } })
    expect(ncbi.page).toHaveBeenCalledTimes(3)

    // Reopening the search shows every loaded article and the total.
    const history = literatureSearchSchema.array().parse(await (await request(app, 'GET', '/api/literature/searches')).json())
    expect(history[0]).toMatchObject({ matched: 45, considered: 45 })
    expect(history[0].results).toHaveLength(45)
  }))

  it('skips articles already shown and still moves on, and refreshes the total', () => withDatabase(async ({ db, dataDirectory }) => {
    const ncbi = pagedPubMed(100)
    const app = createApp(db, dataDirectory, { getPubMed: () => ncbi })
    const search = literatureSearchSchema.parse(await (await request(app, 'POST', '/api/literature/searches', { question: 'troponin', query: 'troponin' })).json())
    // Two new articles moved to the top, so this page repeats two that are shown; one PMID came back without a record.
    ncbi.page.mockImplementationOnce(async () => ({
      total: 102, next: 40, records: [study(19), study(20), ...Array.from({ length: 17 }, (_, index) => study(21 + index))],
    }))
    const loaded = literatureSearchSchema.parse((await more(app, search.id)).body)
    expect(loaded).toMatchObject({ matched: 102, considered: 40 })
    expect(loaded.results).toHaveLength(37)
    expect(new Set(loaded.results.map(({ pmid }) => pmid)).size).toBe(37)
    expect(loaded.results.at(-1)).toMatchObject({ pmid: study(37).pmid, rank: 37 })

    // A page made only of repeats still moves the position on, so the next load asks for new ones.
    ncbi.page.mockImplementationOnce(async () => ({ total: 102, next: 60, records: [study(1), study(2)] }))
    expect(literatureSearchSchema.parse((await more(app, search.id)).body)).toMatchObject({ considered: 60 })
    await more(app, search.id)
    expect(ncbi.page.mock.calls.at(-1)?.slice(0, 2)).toEqual(['troponin', 60])
  }))

  it('stops at 100 articles a search', () => withDatabase(async ({ db, dataDirectory }) => {
    const ncbi = pagedPubMed(5000)
    const app = createApp(db, dataDirectory, { getPubMed: () => ncbi })
    const search = literatureSearchSchema.parse(await (await request(app, 'POST', '/api/literature/searches', { question: 'troponin', query: 'troponin' })).json())
    let last: LiteratureSearch = search
    for (let load = 0; load < 4; load += 1) last = literatureSearchSchema.parse((await more(app, search.id)).body)
    expect(last.results).toHaveLength(100)
    expect(last.results.at(-1)?.rank).toBe(100)
    expect(await more(app, search.id)).toEqual({ status: 409, body: { error: 'Reader shows the first 100 articles of a search.' } })
    expect(ncbi.page).toHaveBeenCalledTimes(5)
  }))

  it('refuses similar-article searches and unknown searches', () => withDatabase(async ({ db, dataDirectory }) => {
    const ncbi = pagedPubMed(45)
    const app = createApp(db, dataDirectory, { getPubMed: () => ncbi })
    const paper = seedSource(db, 'cloud_ok')
    const similar = literatureSearchSchema.parse(await (await request(app, 'POST', '/api/papers/' + paper.paperId + '/similar')).json())
    expect(await more(app, similar.id)).toEqual({ status: 409, body: { error: 'Only PubMed searches can load more articles.' } })
    expect((await request(app, 'POST', '/api/literature/searches/' + ulid() + '/more')).status).toBe(404)
    expect(ncbi.page).not.toHaveBeenCalled()
  }))

  it('continues a search saved before the total was kept, and keeps what an older summary read', () => withDatabase(async ({ db, dataDirectory }) => {
    const ncbi = pagedPubMed(45)
    const app = createApp(db, dataDirectory, { getPubMed: () => ncbi })
    const search = literatureSearchSchema.parse(await (await request(app, 'POST', '/api/literature/searches', { question: 'troponin', query: 'troponin' })).json())
    // As saved by Reader 0.1.1: no total, no position, and a summary without its coverage.
    db.update(searches).set({ matched: null, considered: null, summary: { text: 'Old [PMID:7001].', omitted: 0 } }).where(eq(searches.id, search.id)).run()

    const loaded = literatureSearchSchema.parse((await more(app, search.id)).body)
    expect(ncbi.page.mock.calls[1].slice(0, 2)).toEqual(['troponin', 20])
    expect(loaded).toMatchObject({ matched: 45, considered: 40, summary: { text: 'Old [PMID:7001].', omitted: 0, covered: 20 } })
    expect(loaded.results).toHaveLength(40)
  }))
})
