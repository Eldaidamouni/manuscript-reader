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
import { fakeLlm } from '../../src/server/adapters/llm/fake'
import type { LlmProvider, LlmStreamInput } from '../../src/server/adapters/llm'
import { aiOperations, pages, papers } from '../../src/server/schema'
import { eq } from 'drizzle-orm'
import { ulid } from 'ulid'
import { createApp } from '../../src/server/app'
import { openDatabase } from '../../src/server/database'

// Neutral, invented papers. A, B and C are the project's; X, Y and Z are what they cite.
const work = (id: string, changes: Partial<OpenAlexWork> = {}): OpenAlexWork => ({
  id, pmid: null, doi: null, title: `Study ${id}`, year: 2015, journal: 'Journal of Example Cardiology', firstAuthor: 'Ann Zed', abstract: null, ...changes,
})
const x = work('W10', { pmid: '10000010', doi: '10.5555/x', title: 'Troponin and incident heart failure in older adults', year: 2012 })
const y = work('W11', { doi: '10.5555/y', title: 'A registry of heart failure admissions', abstract: 'Admissions for heart failure fell by 12% over ten years.' })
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

/** The fake Claude, priced as Claude Opus, with every request recorded. */
function claude() {
  const fake = fakeLlm('fake-rank', 16_000)
  const inputs: LlmStreamInput[] = []
  const provider: LlmProvider = {
    name: 'anthropic', model: 'claude-opus-5-5', baseUrl: new URL('https://api.anthropic.com'), maxOutputTokens: 16_000,
    stream: (input) => { inputs.push(input); return fake.stream(input) },
  }
  return { provider, inputs }
}

async function withApp(provider: () => OpenAlexProvider | null, run: (tools: {
  call: (method: string, path: string, body?: unknown) => Promise<Response>; projectId: string; ids: Record<string, string>
  db: ReturnType<typeof openDatabase>['db']
}) => Promise<void>, llm: () => LlmProvider | null = () => null) {
  const directory = await mkdtemp(join(tmpdir(), 'reader-m82-'))
  const { db, close } = openDatabase(directory)
  try {
    const pubMed: PubMedProvider = {
      search: async () => [], count: async () => 0, page: async () => ({ total: 0, next: 0, records: [] }), similar: async () => [],
      byPmid: async (pmid) => pmid === '10000010' ? pubMedRecord({})
        : pmid === '30000001' ? pubMedRecord({ pmid, title: 'A new trial of an old drug in heart failure', doi: '10.5555/new', year: 2019 })
        : pmid === '10000012' ? pubMedRecord({ pmid, title: 'A registry of heart failure admissions', doi: '10.5555/y', year: 2015 })
        : pmid === '20000002' ? pubMedRecord({ pmid, title: 'Study B', doi: '10.5555/b', year: 2020 }) : null,
    }
    const app = createApp(db, directory, { getOpenAlex: provider, getProvider: llm, getPubMed: () => pubMed, getCrossref: () => null, getUnpaywall: () => null, getPmc: () => null })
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
    await run({ call, projectId: project.id, ids, db })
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

it('ranks the most cited papers by fit to a question, from their abstracts, with the price first and nothing invented kept (M82)', async () => {
  const { provider } = openAlex()
  const { provider: llm, inputs } = claude()
  await withApp(() => provider, async ({ call, projectId, db }) => {
    const followedState = await followed(call, projectId)
    // X has no OpenAlex abstract but a PMID (PubMed has one); Y has one; Z has neither, so Claude would judge 2.
    expect(followedState.rank).toMatchObject({ papers: 2 })
    expect(followedState.rank?.costMicros).toBeGreaterThan(0)
    expect((await call('POST', `/api/projects/${projectId}/citations/rank`, { question: '' })).status).toBe(400)
    expect((await call('POST', `/api/projects/${projectId}/citations/rank`, { question: 'Does troponin predict heart failure?' })).status).toBe(202)
    await expect.poll(async () => citationStateSchema.parse(await (await call('GET', `/api/projects/${projectId}/citations`)).json()).running).toBe(false)
    const state = citationStateSchema.parse(await (await call('GET', `/api/projects/${projectId}/citations`)).json())
    expect(state.error).toBeNull()
    expect(state.result?.rankedFor).toBe('Does troponin predict heart failure?')
    const byKey = new Map(state.result!.candidates.map((candidate) => [candidate.key, candidate]))
    expect(byKey.get('pmid:10000010')).toMatchObject({ fit: 'strong', reason: "It studies the question's exposure and outcome." })
    // Its reason stated a count Claude was never given: the fit stays, the reason goes.
    expect(byKey.get('doi:10.5555/y')).toMatchObject({ fit: 'off_topic', reason: null })
    // Without an abstract there is nothing to judge.
    expect(byKey.get('openalex:W13')).toMatchObject({ fit: null, reason: null })
    // The invented key c99 changed nothing; the counts are Reader's.
    expect(state.result!.candidates.map(({ citedBy }) => citedBy.length)).toEqual(followedState.result!.candidates.map(({ citedBy }) => citedBy.length))
    // Claude saw the question, titles and abstracts: no counts, no project paper.
    expect(inputs).toHaveLength(1)
    const sent = inputs[0].prompt
    expect(sent).toContain('Does troponin predict heart failure?')
    expect(sent).toContain('An abstract.')
    expect(sent).toContain('Admissions for heart failure fell by 12% over ten years.')
    expect(sent).not.toMatch(/cited by|Study A|Study B|Cole/i)
    expect(db.select().from(aiOperations).all().map(({ task }) => task)).toEqual(['rank_citations'])
  }, () => llm)
})

it('refuses to rank before following, or without a Claude key (M82)', async () => {
  const { provider } = openAlex()
  await withApp(() => provider, async ({ call, projectId }) => {
    expect((await call('POST', `/api/projects/${projectId}/citations/rank`, { question: 'Q' })).status).toBe(409)
    const state = await followed(call, projectId)
    expect(state.rank?.costMicros ?? null).toBeNull()
    expect((await call('POST', `/api/projects/${projectId}/citations/rank`, { question: 'Q' })).status).toBe(503)
  })
})

/** Study C's PDF prints five references where OpenAlex lists one. */
const pdfReferences = [
  'References',
  '1. Zed A. Troponin and incident heart failure in older adults. J Ex Cardiol. 2012;3:1-9. PMID: 10000010',
  '2. New N. A new trial of an old drug in heart failure. Heart. 2019;4:2-8. PMID: 30000001',
  '3. Lee M. A cohort of older adults followed for twenty years. Heart. 2018;1:1-9.',
  '4. Cole C. Study B. Heart. 2022;5:3-7. PMID: 20000002',
  '5. Yi B. A registry of heart failure admissions. Registry J. 2015;6:4-6. PMID: 10000012',
].join('\n')

it('reads the PDF list of a paper OpenAlex is short of, only when asked, and counts what it finds (M82)', async () => {
  const { provider } = openAlex()
  const { provider: llm, inputs } = claude()
  await withApp(() => provider, async ({ call, projectId, ids, db }) => {
    const now = new Date()
    db.insert(pages).values([
      { id: ulid(), paperId: ids.c, pageNumber: 1, text: 'Study C\nMethods. A cohort was followed.', createdAt: now, updatedAt: now },
      { id: ulid(), paperId: ids.c, pageNumber: 2, text: pdfReferences, createdAt: now, updatedAt: now },
    ]).run()
    db.update(papers).set({ hasTextLayer: true, pageCount: 2, aiPolicy: 'cloud_ok' }).where(eq(papers.id, ids.c)).run()

    const before = await followed(call, projectId)
    // Reading the list is free and asks nothing: entry 1 is a title OpenAlex gave, so 4 entries would go, 1 of them to Claude.
    expect(new Map(before.result!.sources.map(({ paperId, pdf }) => [paperId, pdf]))).toEqual(new Map([[ids.a, null], [ids.b, null], [ids.c, { entries: 5, matched: null }]]))
    expect(before.fill).toMatchObject({ papers: 1, entries: 4, reading: 1, leftOut: [] })
    expect(before.fill?.costMicros).toBeGreaterThan(0)
    expect(inputs).toHaveLength(0)

    expect((await call('POST', `/api/projects/${projectId}/citations/fill`)).status).toBe(202)
    await expect.poll(async () => citationStateSchema.parse(await (await call('GET', `/api/projects/${projectId}/citations`)).json()).running).toBe(false)
    const after = citationStateSchema.parse(await (await call('GET', `/api/projects/${projectId}/citations`)).json())
    expect(after.error).toBeNull()
    const byKey = new Map(after.result!.candidates.map((candidate) => [candidate.key, candidate]))
    // Y (PMID 10000012) is now cited by C too; the new trial is a new candidate; Study B is a project paper.
    expect([...byKey.get('doi:10.5555/y')!.citedBy].sort()).toEqual([ids.a, ids.b, ids.c].sort())
    expect(byKey.get('pmid:30000001')).toMatchObject({ citedBy: [ids.c], canAdd: true, title: 'A new trial of an old drug in heart failure' })
    expect(byKey.has('pmid:20000002')).toBe(false)
    expect(after.result!.sources.find(({ paperId }) => paperId === ids.c)?.pdf).toEqual({ entries: 5, matched: 3 })
    // Only the entry without an identifier went to Claude, once; the fill-in is done.
    expect(inputs).toHaveLength(1)
    expect(inputs[0].prompt).toContain('A cohort of older adults followed for twenty years')
    expect(inputs[0].prompt).not.toContain('PMID')
    expect(db.select().from(aiOperations).all().map(({ task }) => task)).toEqual(['read_references'])
    expect(after.fill).toBeNull()
  }, () => llm)
})

it("keeps a paper's list from Claude when its AI access forbids it, and still looks up its DOIs and PMIDs (M82)", async () => {
  const { provider } = openAlex()
  const { provider: llm, inputs } = claude()
  await withApp(() => provider, async ({ call, projectId, ids, db }) => {
    const now = new Date()
    db.insert(pages).values({ id: ulid(), paperId: ids.c, pageNumber: 1, text: pdfReferences, createdAt: now, updatedAt: now }).run()
    db.update(papers).set({ hasTextLayer: true, pageCount: 1, aiPolicy: 'no_ai' }).where(eq(papers.id, ids.c)).run()
    const before = await followed(call, projectId)
    expect(before.fill).toMatchObject({ papers: 1, reading: 0, leftOut: ['Cole 2020'] })
    expect((await call('POST', `/api/projects/${projectId}/citations/fill`)).status).toBe(202)
    await expect.poll(async () => citationStateSchema.parse(await (await call('GET', `/api/projects/${projectId}/citations`)).json()).running).toBe(false)
    const after = citationStateSchema.parse(await (await call('GET', `/api/projects/${projectId}/citations`)).json())
    expect(after.result!.candidates.some(({ key }) => key === 'pmid:30000001')).toBe(true)
    expect(inputs).toHaveLength(0)
  }, () => llm)
})
