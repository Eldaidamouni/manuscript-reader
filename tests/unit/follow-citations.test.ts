import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'

import { citationStateSchema, type CitationState } from '../../src/shared/follow-citations'
import { paperSchema } from '../../src/shared/library'
import type { PubMedRecord } from '../../src/shared/literature'
import { projectDetailsSchema, projectSchema } from '../../src/shared/projects'
import { OpenAlexLimitError, type OpenAlexProvider, type OpenAlexWork } from '../../src/server/adapters/openalex'
import type { PubMedProvider } from '../../src/server/adapters/pubmed'
import { createApp } from '../../src/server/app'
import { openDatabase } from '../../src/server/database'

// Neutral, invented papers. A, B and C are the project's; X, Y and Z are what they cite.
const work = (id: string, changes: Partial<OpenAlexWork> = {}): OpenAlexWork => ({
  id, pmid: null, doi: null, title: `Study ${id}`, year: 2015, journal: 'Journal of Example Cardiology', firstAuthor: 'Ann Zed', abstract: null, ...changes,
})
const x = work('W10', { pmid: '10000010', doi: '10.5555/x', title: 'Troponin and incident heart failure in older adults', year: 2012 })
const y = work('W11', { doi: '10.5555/y', title: 'A registry of heart failure admissions' })
// The same paper as Y under a second OpenAlex id: one candidate.
const yAgain = work('W12', { doi: '10.5555/y', pmid: '10000012', title: 'A registry of heart failure admissions' })
const z = work('W13', { title: 'A conference abstract without identifiers' })
// Cited by A and B, and also a project paper: left out.
const ownCited = work('W14', { pmid: '20000002', title: 'Study B' })

const references: Record<string, { id: string; references: string[] }> = {
  // A cites C (W3), a paper of the project, by its OpenAlex id.
  '10.5555/a': { id: 'W1', references: ['W10', 'W11', 'W13', 'W14', 'W10', 'W3'] },
  '10.5555/b': { id: 'W2', references: ['W10', 'W12', 'W13'] },
  '20000003': { id: 'W3', references: ['W10'] },
}

function openAlex(changes: Partial<OpenAlexProvider> = {}) {
  const asked: string[] = []
  const provider: OpenAlexProvider = {
    references: vi.fn(async ({ doi, pmid }) => {
      asked.push(`references ${doi ?? pmid}`)
      return references[doi ?? ''] ?? references[pmid ?? ''] ?? null
    }),
    works: vi.fn(async (ids) => {
      asked.push(`works ${ids.length}`)
      return [x, y, yAgain, z, ownCited].filter(({ id }) => ids.includes(id))
    }),
    ...changes,
  }
  return { provider, asked }
}

const pubMedRecord = (changes: Partial<PubMedRecord>): PubMedRecord => ({
  pmid: '10000010', title: x.title!, authors: ['Ann Zed', 'Mia Lee', 'Bo Yi'], journal: 'Journal of Example Cardiology', year: 2012, abstract: 'An abstract.',
  doi: '10.5555/x', pmcid: null, volume: '12', issue: '3', pages: '100-109', journalAbbrev: 'J Ex Cardiol', publicationTypes: [], ...changes,
})

async function withApp(provider: () => OpenAlexProvider | null, run: (tools: {
  call: (method: string, path: string, body?: unknown) => Promise<Response>; projectId: string; ids: Record<string, string>
}) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), 'reader-m82-'))
  const { db, close } = openDatabase(directory)
  try {
    const pubMed: PubMedProvider = {
      search: async () => [], count: async () => 0, page: async () => ({ total: 0, next: 0, records: [] }), similar: async () => [],
      byPmid: async (pmid) => pmid === '10000010' ? pubMedRecord({}) : null,
    }
    const app = createApp(db, directory, { getOpenAlex: provider, getPubMed: () => pubMed, getCrossref: () => null, getUnpaywall: () => null, getPmc: () => null })
    const origin = 'http://127.0.0.1'
    const call = async (method: string, path: string, body?: unknown) => app.request(origin + path, {
      method, headers: { 'Content-Type': 'application/json', Origin: origin }, body: body === undefined ? undefined : JSON.stringify(body),
    })
    const project = projectSchema.parse(await (await call('POST', '/api/projects', { name: 'Review', targetJournal: null, cslStyle: 'ama' })).json())
    const add = async (title: string, doi: string | null, pmid: string | null) => paperSchema.parse(await (await call('POST', '/api/references', {
      title, authors: ['Cara Cole'], journal: 'Heart', year: 2020, doi, pmid, pmcid: null, abstract: null,
    })).json()).id
    const ids = { a: await add('Study A', '10.5555/a', null), b: await add('Study B', '10.5555/b', '20000002'), c: await add('Study C', null, '20000003') }
    await call('PUT', `/api/projects/${project.id}/papers`, { paperIds: Object.values(ids) })
    await run({ call, projectId: project.id, ids })
  } finally {
    close()
    await rm(directory, { recursive: true, force: true })
  }
}

async function followed(call: (method: string, path: string) => Promise<Response>, projectId: string): Promise<CitationState> {
  expect((await call('POST', `/api/projects/${projectId}/citations`)).status).toBe(202)
  await expect.poll(async () => citationStateSchema.parse(await (await call('GET', `/api/projects/${projectId}/citations`)).json()).running).toBe(false)
  return citationStateSchema.parse(await (await call('GET', `/api/projects/${projectId}/citations`)).json())
}

it('counts, for each paper the project cites, how many of its papers cite it, once each, and leaves out its own papers (M82)', async () => {
  const { provider, asked } = openAlex()
  await withApp(() => provider, async ({ call, projectId, ids }) => {
    const state = await followed(call, projectId)
    expect(state.error).toBeNull()
    const result = state.result!
    expect(result.candidates.map(({ key, citedBy }) => [key, [...citedBy].sort()])).toEqual([
      ['pmid:10000010', [ids.a, ids.b, ids.c].sort()],
      // W11 and W12 are one paper (same DOI), cited by A and B; its PMID comes from the second record.
      ['doi:10.5555/y', [ids.a, ids.b].sort()],
      ['openalex:W13', [ids.a, ids.b].sort()],
    ])
    const [first, second, third] = result.candidates
    expect(first).toMatchObject({ title: x.title, year: 2012, canAdd: true, paperId: null, added: false })
    expect(second).toMatchObject({ pmid: '10000012', canAdd: true })
    // Without a PMID or DOI there is no record to add.
    expect(third.canAdd).toBe(false)
    // W14 is Study B (matched by its PMID) and W3 is Study C (its OpenAlex id): papers of the project.
    expect(result.inProject).toBe(2)
    // A reference listed twice counts once.
    expect(new Map(result.sources.map(({ paperId, references: count }) => [paperId, count]))).toEqual(new Map([[ids.a, 5], [ids.b, 3], [ids.c, 1]]))
    expect(result.studies[ids.a]).toBe('Cole 2020')
    // One lookup per paper, then one batch for the cited papers.
    expect(asked.filter((question) => question.startsWith('references'))).toHaveLength(3)
    expect(asked.filter((question) => question.startsWith('works'))).toEqual(['works 5'])
  })
})

it('adds a cited paper once, from its PubMed record, and refuses a key it did not offer (M82)', async () => {
  const { provider } = openAlex()
  await withApp(() => provider, async ({ call, projectId }) => {
    await followed(call, projectId)
    const add = (key: string) => call('POST', `/api/projects/${projectId}/citations/add`, { key, cloud: false })
    expect((await add('pmid:99999999')).status).toBe(400)
    expect((await add('openalex:W13')).status).toBe(400)
    expect((await add('pmid:10000010')).status).toBe(200)
    expect((await add('pmid:10000010')).status).toBe(200)
    const project = projectDetailsSchema.parse(await (await call('GET', `/api/projects/${projectId}`)).json())
    const added = project.papers.filter(({ pmid }) => pmid === '10000010')
    expect(added).toHaveLength(1)
    // The record is PubMed's, with every author and the volume and pages.
    expect(added[0]).toMatchObject({ authors: ['Ann Zed', 'Mia Lee', 'Bo Yi'], volume: '12', pages: '100-109' })
    const state = citationStateSchema.parse(await (await call('GET', `/api/projects/${projectId}/citations`)).json())
    expect(state.result?.candidates[0]).toMatchObject({ key: 'pmid:10000010', added: true, paperId: added[0].id })
  })
})

it('says when OpenAlex will not answer, refuses a second run while one runs, and Stop keeps the last result (M82)', async () => {
  const limited = openAlex({ references: async () => { throw new OpenAlexLimitError("OpenAlex's daily allowance is used up. Try again tomorrow.") } })
  await withApp(() => limited.provider, async ({ call, projectId }) => {
    const state = await followed(call, projectId)
    expect(state.error).toBe("OpenAlex's daily allowance is used up. Try again tomorrow.")
    expect(state.result).toBeNull()
  })

  let release: () => void = () => undefined
  const slow = openAlex()
  const blocked = openAlex({
    references: async (key, signal) => {
      await new Promise<void>((resolve) => { release = resolve; signal?.addEventListener('abort', () => resolve()) })
      return slow.provider.references(key, signal)
    },
  })
  await withApp(() => blocked.provider, async ({ call, projectId }) => {
    expect((await call('POST', `/api/projects/${projectId}/citations`)).status).toBe(202)
    expect((await call('POST', `/api/projects/${projectId}/citations`)).status).toBe(409)
    const stopped = citationStateSchema.parse(await (await call('POST', `/api/projects/${projectId}/citations/stop`)).json())
    expect(stopped).toMatchObject({ running: false, error: null, result: null })
    release()
  })
})

it('needs papers in the project, and answers 404 for another project (M82)', async () => {
  const { provider } = openAlex()
  await withApp(() => provider, async ({ call, projectId }) => {
    await call('PUT', `/api/projects/${projectId}/papers`, { paperIds: [] })
    expect((await call('POST', `/api/projects/${projectId}/citations`)).status).toBe(422)
    expect((await call('GET', '/api/projects/01ARZ3NDEKTSV4RRFFQ69G5FAV/citations')).status).toBe(404)
  })
})
