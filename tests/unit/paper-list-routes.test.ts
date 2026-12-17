import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'

import { paperListEstimateSchema, paperListStateSchema } from '../../src/shared/paper-list'
import { paperSchema } from '../../src/shared/library'
import type { PubMedRecord } from '../../src/shared/literature'
import { projectDetailsSchema, projectSchema } from '../../src/shared/projects'
import type { CrossrefProvider } from '../../src/server/adapters/crossref'
import type { LlmProvider } from '../../src/server/adapters/llm'
import type { PubMedProvider } from '../../src/server/adapters/pubmed'
import { createApp } from '../../src/server/app'
import { openDatabase } from '../../src/server/database'
import { aiOperations } from '../../src/server/schema'

const record = (pmid: string, changes: Partial<PubMedRecord>): PubMedRecord => ({
  pmid, title: `Study ${pmid}`, authors: ['Ann Zed'], journal: 'Heart', year: 2020, abstract: 'An abstract.', doi: null, pmcid: null,
  volume: null, issue: null, pages: null, journalAbbrev: null, publicationTypes: [], ...changes,
})
const trial = record('11111111', { title: 'A randomized trial of a new drug for hypertension in older adults', authors: ['Ann Zed', 'Mia Lee'], doi: '10.5555/zed.1' })
const cohort = record('22222222', { title: 'A cohort of older adults followed for twenty years', authors: ['Mia Lee'], year: 2018 })
const registry = { title: 'A national registry of heart failure admissions', authors: ['Bo Yi'], journal: 'Registry Journal', year: 2016, doi: '10.5555/yi.4', pmid: null, pmcid: null, abstract: null, volume: null, issue: null, pages: null, journalAbbrev: null }

const pasted = [
  'References',
  '1. Zed A, Lee M. A randomized trial of a new drug for hypertension in older adults. Heart. 2020;3:10-19.',
  '2. Lee M. A cohort of older adults followed for twenty years. Heart. 2018;1:1-9. PMID: 22222222',
  '3. Yi B. A national registry of heart failure admissions. Registry Journal. 2016;5:1-9.',
  '4. Nobody N. A paper no database has. Nowhere. 1999.',
].join('\n')

/** Claude's reading: the title between the authors and the journal. */
const readingReply = (prompt: string) => JSON.stringify({ citations: [...prompt.matchAll(/^\[(\d+)\] ([^.]+)\. ([^.]+)\. ([^.]+)\. (\d{4})/gm)].map(([, n, author, title, journal, year]) => ({
  n: Number(n), title, firstAuthor: author.split(' ')[0], year: Number(year), journal,
})) })

it('finds the pasted papers, shows each row for review, and adds the chosen ones to the project (M68)', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'reader-m68-'))
  const { db, close } = openDatabase(directory)
  try {
    const prompts: string[] = []
    const provider: LlmProvider = {
      name: 'anthropic', model: 'claude-opus-5-5', baseUrl: new URL('https://api.anthropic.com'),
      stream: vi.fn(async function* (request) { prompts.push(request.prompt); yield { type: 'text' as const, text: readingReply(request.prompt) } }),
    }
    const search = vi.fn<PubMedProvider['search']>(async (query) => /hypertension/i.test(query) ? [trial] : [])
    const pubMed: PubMedProvider = {
      search, count: async () => 0, page: async () => ({ total: 0, next: 0, records: [] }), similar: async () => [],
      byPmid: async (pmid) => [trial, cohort].find((item) => item.pmid === pmid) ?? null,
    }
    const crossref: CrossrefProvider = { byDoi: async () => null, search: async (text) => /registry/i.test(text) ? [registry] : [] }
    const app = createApp(db, directory, { getProvider: () => provider, getPubMed: () => pubMed, getCrossref: () => crossref, getUnpaywall: () => null, getPmc: () => null })
    const origin = 'http://127.0.0.1'
    const call = async (method: string, path: string, body?: unknown) => app.request(origin + path, {
      method, headers: { 'Content-Type': 'application/json', Origin: origin }, body: body === undefined ? undefined : JSON.stringify(body),
    })
    const project = projectSchema.parse(await (await call('POST', '/api/projects', { name: 'Review', targetJournal: null, cslStyle: 'ama' })).json())
    // The cohort is already in the project.
    const known = paperSchema.parse(await (await call('POST', '/api/references', { title: cohort.title, authors: cohort.authors, journal: 'Heart', year: 2018, doi: null, pmid: '22222222', pmcid: null, abstract: null })).json())
    await call('PUT', `/api/projects/${project.id}/papers`, { paperIds: [known.id] })
    const base = `/api/projects/${project.id}/paper-list`

    // Before looking: how many entries, how many Claude reads (entries without an identifier), and the cost.
    const estimate = paperListEstimateSchema.parse(await (await call('POST', `${base}/estimate`, { text: pasted })).json())
    expect(estimate).toMatchObject({ entries: 4, reading: 3 })
    expect(estimate.costMicros).toBeGreaterThan(0)
    expect(estimate.costMicros).toBeLessThan(50_000)

    expect((await call('POST', base, { text: pasted })).status).toBe(202)
    await expect.poll(async () => paperListStateSchema.parse(await (await call('GET', base)).json()).running).toBe(false)
    const state = paperListStateSchema.parse(await (await call('GET', base)).json())
    expect(state.error).toBeNull()
    expect(state.rows?.map(({ n, status, how }) => ({ n, status, how }))).toEqual([
      { n: 1, status: 'title', how: 'title' },
      { n: 2, status: 'found', how: 'pmid' },
      { n: 3, status: 'title', how: 'title' },
      { n: 4, status: 'not_found', how: null },
    ])
    expect(state.rows?.[1].candidates[0]).toMatchObject({ paperId: known.id, inProject: true })
    // What Claude read is kept on the row, so a not-found row can say what was looked for (M72).
    expect(state.rows?.[3].read).toMatchObject({ title: 'A paper no database has', firstAuthor: 'Nobody', year: 1999 })
    expect(state.rows?.[1].read).toBeNull()
    expect(state.rows?.[0].candidates[0]).toMatchObject({ paperId: null, inProject: false, title: trial.title, key: 'pmid:11111111' })
    // Only the entries without an identifier went to Claude, once, as one request, metered.
    expect(prompts).toHaveLength(1)
    expect(prompts[0]).toContain('[1] Zed A, Lee M.')
    expect(prompts[0]).not.toContain('PMID: 22222222')
    expect(db.select().from(aiOperations).all().map(({ task }) => task)).toEqual(['read_citations'])

    // A pick that is not a row's candidate is refused; the chosen ones join the project.
    expect((await call('POST', `${base}/add`, { picks: [{ n: 1, key: 'pmid:99' }], cloud: false })).status).toBe(400)
    const added = projectDetailsSchema.parse(await (await call('POST', `${base}/add`, { picks: [{ n: 1, key: 'pmid:11111111' }, { n: 3, key: 'doi:10.5555/yi.4' }], cloud: true })).json())
    expect(added.papers.map(({ title }) => title).sort()).toEqual([cohort.title, registry.title, trial.title].sort())
    expect(added.papers.find(({ title }) => title === trial.title)).toMatchObject({ pmid: '11111111', doi: '10.5555/zed.1', aiPolicy: 'cloud_ok' })
    expect(added.papers.find(({ title }) => title === registry.title)).toMatchObject({ doi: '10.5555/yi.4', pmid: null })
    // After adding, the rows show the papers as in the project.
    const after = paperListStateSchema.parse(await (await call('GET', base)).json())
    expect(after.rows?.[0].candidates[0].inProject).toBe(true)
  } finally {
    close()
    await rm(directory, { recursive: true, force: true })
  }
})

it('says what is missing before looking: a list, a PubMed email, or a Claude key when entries need reading (M68)', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'reader-m68-'))
  const { db, close } = openDatabase(directory)
  try {
    const app = createApp(db, directory, { getProvider: () => null, getPubMed: () => null, getUnpaywall: () => null, getPmc: () => null })
    const origin = 'http://127.0.0.1'
    const call = async (method: string, path: string, body?: unknown) => app.request(origin + path, {
      method, headers: { 'Content-Type': 'application/json', Origin: origin }, body: body === undefined ? undefined : JSON.stringify(body),
    })
    const project = projectSchema.parse(await (await call('POST', '/api/projects', { name: 'Review', targetJournal: null, cslStyle: 'ama' })).json())
    const base = `/api/projects/${project.id}/paper-list`
    expect((await call('POST', base, { text: '   ' })).status).toBe(400)
    const noPubMed = await call('POST', base, { text: 'PMID: 22222222' })
    expect(noPubMed.status).toBe(503)
    expect(await noPubMed.json()).toEqual({ error: 'Add your email for PubMed in Settings first.' })
    expect(paperListEstimateSchema.parse(await (await call('POST', `${base}/estimate`, { text: 'PMID: 22222222\nA title only' })).json())).toEqual({ entries: 2, reading: 1, costMicros: null })
  } finally {
    close()
    await rm(directory, { recursive: true, force: true })
  }
})

it('a lookup that fails marks its own row and the rest of the list goes on (M72)', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'reader-m72-'))
  const { db, close } = openDatabase(directory)
  try {
    const provider: LlmProvider = {
      name: 'anthropic', model: 'claude-opus-5-5', baseUrl: new URL('https://api.anthropic.com'),
      stream: vi.fn(async function* (request) { yield { type: 'text' as const, text: readingReply(request.prompt) } }),
    }
    let calls = 0
    const pubMed: PubMedProvider = {
      search: async () => { calls += 1; throw new Error('PubMed returned HTTP 502.') }, count: async () => 0,
      page: async () => ({ total: 0, next: 0, records: [] }), similar: async () => [],
      byPmid: async (pmid) => [trial, cohort].find((item) => item.pmid === pmid) ?? null,
    }
    const app = createApp(db, directory, { getProvider: () => provider, getPubMed: () => pubMed, getCrossref: () => ({ byDoi: async () => null }), getUnpaywall: () => null, getPmc: () => null })
    const origin = 'http://127.0.0.1'
    const call = async (method: string, path: string, body?: unknown) => app.request(origin + path, {
      method, headers: { 'Content-Type': 'application/json', Origin: origin }, body: body === undefined ? undefined : JSON.stringify(body),
    })
    const project = projectSchema.parse(await (await call('POST', '/api/projects', { name: 'Review', targetJournal: null, cslStyle: 'ama' })).json())
    const base = `/api/projects/${project.id}/paper-list`
    expect((await call('POST', base, { text: pasted })).status).toBe(202)
    await expect.poll(async () => paperListStateSchema.parse(await (await call('GET', base)).json()).running, { timeout: 10_000 }).toBe(false)
    const state = paperListStateSchema.parse(await (await call('GET', base)).json())
    expect(state.error).toBeNull()
    expect(state.rows?.map(({ n, status }) => ({ n, status }))).toEqual([
      { n: 1, status: 'failed' }, { n: 2, status: 'found' }, { n: 3, status: 'failed' }, { n: 4, status: 'failed' },
    ])
    // Each failed lookup was tried twice.
    expect(calls).toBe(6)
  } finally {
    close()
    await rm(directory, { recursive: true, force: true })
  }
}, 20_000)
