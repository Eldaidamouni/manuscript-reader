import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'

import { paperSchema } from '../../src/shared/library'
import { articleCountSchema, projectArticlesSchema, projectPdfsSchema, type PubMedRecord } from '../../src/shared/literature'
import { projectDetailsSchema } from '../../src/shared/projects'
import type { LlmProvider } from '../../src/server/adapters/llm'
import type { PmcProvider } from '../../src/server/adapters/pmc'
import type { PubMedProvider } from '../../src/server/adapters/pubmed'
import type { UnpaywallProvider } from '../../src/server/adapters/unpaywall'
import { setLimits } from '../../src/server/ai-store'
import { createApp } from '../../src/server/app'
import { openDatabase } from '../../src/server/database'
import { verifyRanking } from '../../src/server/project-articles'

const record = (pmid: string, changes: Partial<PubMedRecord> = {}): PubMedRecord => ({
  pmid, title: `Study ${pmid}`, authors: ['Ann Author'], journal: 'Heart', year: 2020, abstract: 'We followed 3141 adults. The hazard ratio was 1.45.', doi: `10.1000/${pmid}`, pmcid: null, ...changes,
})
const pool = ['11', '12', '13', '14'].map((pmid) => record(pmid))
const reply = (articles: object[]) => JSON.stringify({ articles })

it('keeps only fetched articles, once, in order, and only reasons the abstract supports', () => {
  const { records, reasons } = verifyRanking(reply([
    { pmid: '13', reason: 'It followed 3,141 adults.' }, { pmid: '99', reason: 'Invented.' }, { pmid: '13', reason: 'Again.' },
    { pmid: 11, reason: 'It reports a hazard ratio of 2.10.' }, { pmid: '12' }, { pmid: '14', reason: 'Over the limit.' },
  ]), pool, 3)
  expect(records.map(({ pmid }) => pmid)).toEqual(['13', '11', '12'])
  expect([...reasons]).toEqual([['13', 'It followed 3,141 adults.']])
  expect(verifyRanking(reply([{ pmid: '12', reason: 'Same exposure.' }]), pool, 3).records).toHaveLength(1)
  const wrapped = 'Here is the list:\n```json\n' + reply([{ pmid: '14', reason: 'Good.' }]) + '\n```\nTell me if you want more.'
  expect(verifyRanking(wrapped, pool, 3).records.map(({ pmid }) => pmid)).toEqual(['14'])
  expect(() => verifyRanking('No list today.', pool, 3)).toThrow(/usable list/)
})

async function withProject(
  run: (tools: ReturnType<typeof openTools>) => Promise<void>,
  { stream, findPdf, findPmc, records = pool }: { stream?: LlmProvider['stream']; findPdf?: UnpaywallProvider['findPdf'] | null; findPmc?: PmcProvider['findPdf']; records?: PubMedRecord[] } = {},
) {
  const directory = await mkdtemp(join(tmpdir(), 'reader-m16-'))
  const database = openDatabase(directory)
  try {
    await run(openTools(database.db, directory, stream ?? (async function* () { yield { type: 'text', text: reply(records.map(({ pmid }) => ({ pmid, reason: 'Same exposure.' }))) } }), findPdf ?? null, records, findPmc))
  } finally {
    database.close()
    await rm(directory, { recursive: true, force: true })
  }
}

function openTools(db: ReturnType<typeof openDatabase>['db'], directory: string, stream: LlmProvider['stream'], findPdf: UnpaywallProvider['findPdf'] | null, records: PubMedRecord[], findPmc?: PmcProvider['findPdf']) {
  const search = vi.fn<PubMedProvider['search']>(async () => records)
  const pubMed: PubMedProvider = { search, count: async () => 340, page: async () => ({ total: 0, next: 0, records: [] }), byPmid: async () => null, similar: async () => [] }
  const provider: LlmProvider = { name: 'anthropic', model: 'claude-opus-5-5', baseUrl: new URL('https://api.anthropic.com'), stream: vi.fn(stream) }
  const app = createApp(db, directory, { getProvider: () => provider, getPubMed: () => pubMed, getUnpaywall: () => findPdf && { findPdf, locate: async (wanted) => wanted === '10.1000/13' ? { free: true, url: 'https://journal.example/13.pdf', pdf: true } : null }, getPmc: () => findPmc ? { findPdf: findPmc } : null })
  const origin = 'http://127.0.0.1'
  const call = async (method: string, path: string, body?: unknown) => app.request(origin + path, {
    method, headers: { 'Content-Type': 'application/json', Origin: origin }, body: body === undefined ? undefined : JSON.stringify(body),
  })
  const project = async (name = 'troponin') => (await (await call('POST', '/api/projects', { name, targetJournal: null, cslStyle: 'ama' })).json() as { id: string }).id
  const state = async (id: string) => projectArticlesSchema.parse(await (await call('GET', `/api/projects/${id}/articles`)).json())
  const settled = (id: string) => vi.waitFor(async () => { const now = await state(id); expect(now.running).toBe(false); return now }, { timeout: 15_000 })
  const find = async (id: string, wanted = 3) => { const response = await call('POST', `/api/projects/${id}/articles`, { topic: 'troponin and death', query: 'troponin', wanted }); expect(response.status).toBe(202); return settled(id) }
  return { db, call, project, state, find, settled, search, provider }
}

it('counts matches with a price, ranks up to 300 for a project, and adds the chosen ones', () => withProject(async ({ call, project, find, search, provider }) => {
  const count = articleCountSchema.parse(await (await call('POST', '/api/literature/count', { query: 'troponin' })).json())
  expect(count.count).toBe(340)
  expect(count.costMicros).toBeGreaterThan(3 * 473_140) // Ranking 100 real abstracts cost 473,140.
  expect(provider.stream).not.toHaveBeenCalled()

  const id = await project()
  const known = paperSchema.parse(await (await call('POST', '/api/references', { ...record('12'), pmcid: null })).json())
  const { search: saved, error } = await find(id)
  expect(error).toBeNull()
  expect(search.mock.calls[0][2]).toBe(300)
  expect(saved).toMatchObject({ source: 'project', matched: 340, considered: 4, question: 'troponin and death', results: [{ pmid: '11', reason: 'Same exposure.' }, { pmid: '12', addedPaperId: known.id }, { pmid: '13' }] })
  // A project's search stays out of the general list.
  expect(await (await call('GET', '/api/literature/searches')).json()).toEqual([])

  const add = { searchId: saved?.id, pmids: ['11', '12'], cloud: true }
  expect((await call('POST', `/api/projects/${id}/articles/add`, { ...add, pmids: ['11', '77'] })).status).toBe(400)
  const details = projectDetailsSchema.parse(await (await call('POST', `/api/projects/${id}/articles/add`, add)).json())
  expect(details.papers.map(({ pmid, aiPolicy }) => [pmid, aiPolicy]).sort()).toEqual([['11', 'cloud_ok'], ['12', 'local_only']])
  // Adding more keeps what is there, and repeating changes nothing.
  for (const pmids of [['13'], ['13']]) await call('POST', `/api/projects/${id}/articles/add`, { ...add, pmids, cloud: false })
  const after = projectDetailsSchema.parse(await (await call('GET', `/api/projects/${id}`)).json())
  expect(after.papers).toHaveLength(3)
  expect(after.papers.find(({ pmid }) => pmid === '13')?.aiPolicy).toBe('local_only')

  // Deleting the project for good removes its search. The papers stay.
  await call('DELETE', `/api/projects/${id}`)
  expect((await call('DELETE', `/api/deleted/projects/${id}`)).status).toBe(204)
  expect(await (await call('GET', '/api/papers')).json()).toHaveLength(3)
}))

it('explains a failed ranking and keeps the earlier one', async () => {
  let text = reply([{ pmid: '11', reason: 'Good.' }])
  await withProject(async ({ db, call, project, find }) => {
    const id = await project()
    const first = (await find(id)).search
    text = 'Sorry.'
    expect(await find(id)).toMatchObject({ error: expect.stringMatching(/usable list/), search: { id: first?.id } })
    text = reply([])
    expect((await find(id)).error).toMatch(/no article that fits/)
    setLimits(db, { monthlyCap: 1 })
    expect((await find(id)).error).toMatch(/exceed the monthly/)
    expect((await call('POST', `/api/projects/${id}/articles`, { topic: 'x', query: 'y', wanted: 51 })).status).toBe(400)
    expect((await call('POST', '/api/projects/01J00000000000000000000000/articles', { topic: 'x', query: 'y', wanted: 5 })).status).toBe(404)
  }, { stream: async function* () { yield { type: 'text', text } } })
})

it('fetches free PDFs after adding, and a dropped file completes its article', async () => {
  const pdf = await readFile(new URL('../fixtures/cardiology.pdf', import.meta.url))
  const doi = '10.3389/fcvm.2024.1342379'
  const findPdf = vi.fn<UnpaywallProvider['findPdf']>(async (wanted) => wanted === doi ? pdf : null)
  await withProject(async ({ call, project, find }) => {
    const id = await project()
    const { search } = await find(id)
    await call('POST', `/api/projects/${id}/articles/add`, { searchId: search?.id, pmids: ['11', '21'], cloud: false })
    const done = await vi.waitFor(async () => {
      const state = projectPdfsSchema.parse(await (await call('GET', `/api/projects/${id}/pdfs`)).json())
      expect(state.running).toBe(false)
      return state
    }, { timeout: 15_000 })
    expect(done).toEqual({ running: false, total: 2, done: 2, found: 1, available: true })
    const { papers } = projectDetailsSchema.parse(await (await call('GET', `/api/projects/${id}`)).json())
    expect(papers.find(({ pmid }) => pmid === '11')?.pmcid).toBe('PMC1')
    expect(papers.map(({ pmid, fileSha256 }) => [pmid, !!fileSha256]).sort()).toEqual([['11', false], ['21', true]])
  }, { findPdf, records: [record('11', { pmcid: 'PMC1' }), record('21', { doi })] })

  await withProject(async ({ call, project, find }) => {
    const id = await project()
    const { search } = await find(id)
    await call('POST', `/api/projects/${id}/articles/add`, { searchId: search?.id, pmids: ['21'], cloud: true })
    expect((await call('POST', `/api/projects/${id}/pdfs`)).status).toBe(503)
    expect(await (await call('GET', `/api/projects/${id}/pdfs`)).json()).toMatchObject({ available: false, total: 0 })
  }, { records: [record('21', { doi })] })
})

it('tries PubMed Central first, then Unpaywall, even after a failure', async () => {
  const pdf = await readFile(new URL('../fixtures/cardiology.pdf', import.meta.url))
  const findPdf = vi.fn<UnpaywallProvider['findPdf']>(async () => null)
  const findPmc = vi.fn<PmcProvider['findPdf']>(async ({ pmcid }) => {
    if (pmcid === 'PMC2') throw new Error('Unavailable')
    return pdf
  })
  await withProject(async ({ call, project, find }) => {
    const id = await project()
    const { search } = await find(id)
    await call('POST', `/api/projects/${id}/articles/add`, { searchId: search?.id, pmids: ['11', '12', '13'], cloud: true })
    await vi.waitFor(async () => expect(await (await call('GET', `/api/projects/${id}/pdfs`)).json()).toMatchObject({ running: false, total: 3, done: 3, found: 1 }), { timeout: 15_000 })
    const { papers } = projectDetailsSchema.parse(await (await call('GET', `/api/projects/${id}`)).json())
    expect(papers.map(({ pmid, openAccess }) => [pmid, openAccess?.url ?? null]).sort()).toEqual([['11', null], ['12', null], ['13', 'https://journal.example/13.pdf']])
    expect(findPmc.mock.calls.map(([article]) => article.pmcid).sort()).toEqual(['PMC1', 'PMC2'])
    expect(findPdf.mock.calls.map(([doi]) => doi).sort()).toEqual(['10.1000/12', '10.1000/13'])
  }, { findPdf, findPmc, records: [record('11', { pmcid: 'PMC1', doi: '10.3389/fcvm.2024.1342379' }), record('12', { pmcid: 'PMC2' }), record('13')] })
})
