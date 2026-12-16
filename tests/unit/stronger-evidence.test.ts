import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { ulid } from 'ulid'
import { expect, it, vi } from 'vitest'

import { literatureSearchSchema, projectArticlesSchema, type PubMedRecord } from '../../src/shared/literature'
import { libraryCandidatesSchema, studyDesign } from '../../src/shared/stronger-evidence'
import { fakeLlm } from '../../src/server/adapters/llm/fake'
import type { LlmProvider } from '../../src/server/adapters/llm'
import type { PubMedProvider } from '../../src/server/adapters/pubmed'
import { parsePubMedRecords } from '../../src/server/adapters/pubmed/xml'
import { createApp } from '../../src/server/app'
import { openDatabase } from '../../src/server/database'
import { saveSearch } from '../../src/server/literature-store'
import { claimTerms, claimTopic } from '../../src/server/stronger-evidence'
import { upsertReference } from '../../src/server/reference-store'
import { manuscriptChecksDismissed, outlineNodes, pages, papers, projectPapers, projects, searchResults } from '../../src/server/schema'
import { sentenceHash } from '../../src/server/verify-manuscript'
import { sentenceAt } from '../../src/shared/sentences'

const fixture = new URL('../fixtures/literature/efetch-publication-types.xml', import.meta.url)

it('reads PubMed publication types, once each, and gives an empty list when there are none', async () => {
  const records = parsePubMedRecords(await readFile(fixture, 'utf8'))
  expect(records.map(({ pmid, publicationTypes }) => [pmid, publicationTypes])).toEqual([
    ['900000000101', ['Journal Article', 'Meta-Analysis', 'Systematic Review']],
    ['900000000102', []],
    ['900000000103', ['Randomized Controlled Trial', 'Journal Article']],
  ])
  // The real records in the older fixture have no list, and still parse.
  const older = parsePubMedRecords(await readFile(new URL('../fixtures/literature/efetch.xml', import.meta.url), 'utf8'))
  expect(older.every(({ publicationTypes }) => Array.isArray(publicationTypes) && publicationTypes.length === 0)).toBe(true)
})

it('labels a study design only from PubMed publication types', () => {
  expect(studyDesign(['Journal Article', 'Systematic Review', 'Meta-Analysis'])).toBe('Meta-analysis')
  expect(studyDesign(['Randomized Controlled Trial', 'Multicenter Study'])).toBe('Randomized trial')
  expect(studyDesign(['Clinical Trial, Phase III'])).toBe('Clinical trial')
  expect(studyDesign(['Clinical Trial, Phase I', 'Journal Article'])).toBe('Clinical trial')
  expect(studyDesign(['Clinical Trial'])).toBe('Clinical trial')
  // A protocol has no results, and a veterinary trial is not about people: neither is labelled a trial.
  expect(studyDesign(['Clinical Trial Protocol', 'Journal Article'])).toBeNull()
  expect(studyDesign(['Clinical Trial, Veterinary'])).toBeNull()
  expect(studyDesign(['Observational Study'])).toBe('Observational study')
  expect(studyDesign(['Journal Article'])).toBeNull()
  expect(studyDesign([])).toBeNull()
  expect(studyDesign(undefined)).toBeNull()
})

it('turns a sentence into a topic without its numbers or citations, and keeps numbers that are part of a name', () => {
  expect(claimTopic('Mortality rose by 12.5% (p<0.001; HR=1.32, 95% CI 1.10–1.58) in 4,812 COVID-19 patients with high IL-6 [@lee2021; @wu2022].'))
    .toBe('Mortality rose by (p<; HR=, CI) in COVID-19 patients with high IL-6.')
  expect(claimTerms('Mortality rose in COVID-19 patients and in covid-19 cohorts @lee2021.')).toEqual(['Mortality', 'rose', 'COVID'])
})

const record = (pmid: string, changes: Partial<PubMedRecord> = {}): PubMedRecord => ({
  pmid, title: `Heart failure study ${pmid}`, authors: ['Ann Author'], journal: 'Heart', year: 2020,
  abstract: 'We pooled 3141 adults with heart failure. The hazard ratio was 1.45.', doi: `10.1000/${pmid}`, pmcid: null,
  publicationTypes: ['Journal Article'], ...changes,
})

/** A sentence about another study, in the Introduction: the paid steps may send its topic. */
const sentence = 'In a large cohort, the HR for incident heart failure was 1.32 (95% CI 1.10-1.58) among 4,812 adults with high hsTnT [@smith2020].'
/** Sentences about the owner's own study, as the review found them. */
const resultsSentence = 'Higher Lp(a) was associated with incident HF in women but not in men, unlike [@smith2020].'
const methodsSentence = 'Adults with hsTnT measured at baseline were followed for incident heart failure, as before [@smith2020].'
const ownDiscussion = 'In our cohort, higher hsTnT predicted HF, consistent with [@jones2019].'
const pageText = [
  '## Introduction', sentence, '## Methods', methodsSentence, '## Results', resultsSentence,
  '## Discussion', ownDiscussion + ' Earlier work in older adults linked hsTnT to heart failure [@jones2019].',
].join('\n\n') + '\n'
/** The sentence the Write page sends for a cursor at the start of these words, found as the page finds it. */
const atCursor = (words: string) => sentenceAt(pageText, pageText.indexOf(words))!.text
const ownTextRefusal = { error: 'This sentence describes your own study. Reader keeps your own results on this computer, so it does not send this sentence to Claude.' }

const pubTypes: Record<string, string[]> = { '22': ['Meta-Analysis', 'Journal Article'], '24': ['Randomized Controlled Trial'], '25': [] }
const defaultPool = ['21', '22', '23', '24', '25', '26', '27'].map((pmid) => record(pmid, pubTypes[pmid] ? { publicationTypes: pubTypes[pmid] } : {}))

/** A provider answer with exactly this text, for the cases the fake does not give. */
const answer = (text: string): LlmProvider['stream'] => async function* () {
  yield { type: 'text', text }
  yield { type: 'usage', inputTokens: 10, outputTokens: 10 }
}

async function withApp(run: (tools: Awaited<ReturnType<typeof openTools>>) => Promise<void>, pool: PubMedRecord[] = defaultPool) {
  const directory = await mkdtemp(join(tmpdir(), 'reader-m60-'))
  const database = openDatabase(directory)
  try {
    await run(await openTools(database.db, directory, pool))
  } finally {
    database.close()
    await rm(directory, { recursive: true, force: true })
  }
}

async function openTools(db: ReturnType<typeof openDatabase>['db'], directory: string, pool: PubMedRecord[]) {
  const fake = fakeLlm('fake-model', 8000)
  const stream = vi.fn<LlmProvider['stream']>((input) => fake.stream(input))
  // Named as Claude, so papers set to local AI only are protected from it.
  const provider: LlmProvider = { name: 'anthropic', model: 'claude-opus-5-5', baseUrl: new URL('https://api.anthropic.com'), maxOutputTokens: 8000, stream }
  const search = vi.fn<PubMedProvider['search']>(async () => pool)
  const count = vi.fn<PubMedProvider['count']>(async () => 812)
  const pubMed: PubMedProvider = { search, count, page: async () => ({ total: 0, next: 0, records: [] }), byPmid: async () => null, similar: async () => [] }
  const app = createApp(db, directory, { getProvider: () => provider, getPubMed: () => pubMed })
  const origin = 'http://127.0.0.1'
  const call = async (method: string, path: string, body?: unknown) => app.request(origin + path, {
    method, headers: { 'Content-Type': 'application/json', Origin: origin }, body: body === undefined ? undefined : JSON.stringify(body),
  })
  const projectId = (await (await call('POST', '/api/projects', { name: 'hsTnT', targetJournal: null, cslStyle: 'ama' })).json() as { id: string }).id
  const now = new Date()
  const paper = (title: string, changes: Partial<typeof papers.$inferInsert> = {}) => {
    const { paper: added } = upsertReference(db, { title, authors: ['Ann Author'], journal: 'Heart', year: 2019, doi: null, pmid: null, pmcid: null, abstract: null })
    if (Object.keys(changes).length) db.update(papers).set(changes).where(eq(papers.id, added.id)).run()
    return added.id
  }
  const page = (paperId: string, text: string, pageNumber = 1) => {
    db.update(papers).set({ pageCount: pageNumber, hasTextLayer: true }).where(eq(papers.id, paperId)).run()
    db.insert(pages).values({ id: ulid(), paperId, pageNumber, text, createdAt: now, updatedAt: now }).run()
  }
  const join = (paperId: string) => db.insert(projectPapers).values({ id: ulid(), projectId, paperId, createdAt: now, updatedAt: now }).run()
  const cite = (draftMd: string) => db.insert(outlineNodes).values({ id: ulid(), projectId, title: 'Introduction', position: 0, draftMd, createdAt: now, updatedAt: now }).run()
  /** Save the Write page, as autosave would. */
  const save = (markdown: string | null = pageText) => db.update(projects).set({ manuscriptMd: markdown, manuscriptVersion: 1 }).where(eq(projects.id, projectId)).run()
  /** The owner's "about my study" or "about other papers" on a sentence. */
  const mark = (text: string, kind: 'own' | 'literature') => db.insert(manuscriptChecksDismissed)
    .values({ id: ulid(), projectId, checkHash: sentenceHash(text), kind, createdAt: now, updatedAt: now }).run()
  return { db, call, projectId, paper, page, join, cite, save, mark, stream, search, count, provider }
}

const prompts = (stream: ReturnType<typeof vi.fn<LlmProvider['stream']>>) => stream.mock.calls.map(([input]) => input.prompt)

it('lists library papers for a cited sentence, project papers not yet cited included, without asking Claude', () => withApp(async ({ call, projectId, paper, page, join, cite, stream }) => {
  const source = paper('hsTnT and heart failure in a small cohort', { citekey: 'smith2020' })
  const pooled = paper('Soluble urokinase receptor and incident heart failure: a pooled analysis', { abstract: 'We pooled 12 cohorts with hsTnT measured and followed adults for heart failure.' })
  const uncited = paper('Inflammation markers in adults', { citekey: 'lee2021' })
  page(uncited, 'Higher hsTnT levels were associated with incident heart failure in 9,000 adults.')
  const cited = paper('hsTnT predicts heart failure hospitalisation', { citekey: 'jones2019' })
  const unrelated = paper('Bone density in athletes')
  page(unrelated, 'Athletes had higher bone density.')
  const removed = paper('hsTnT and heart failure: a removed paper', { deletedAt: new Date() })
  for (const id of [source, uncited, cited]) join(id)
  cite('Earlier work agreed [@jones2019]. It was small [@smith2020].')

  const response = await call('POST', `/api/projects/${projectId}/stronger/library`, { sentence, sourcePaperIds: [source] })
  expect(response.status).toBe(200)
  const { terms, candidates } = libraryCandidatesSchema.parse(await response.json())
  // Numbers, citations and common words are not searched for.
  expect(terms).toEqual(expect.arrayContaining(['incident', 'heart', 'failure', 'hsTnT']))
  expect(terms.some((term) => /\d|smith|cohort|our|the/i.test(term))).toBe(false)
  const found = new Map(candidates.map((candidate) => [candidate.paperId, candidate]))
  expect([...found.keys()]).not.toContain(source)
  expect([...found.keys()]).not.toContain(unrelated)
  expect([...found.keys()]).not.toContain(removed)
  expect(found.get(uncited)).toMatchObject({ inProject: true, cited: false, place: { kind: 'page', pageNumber: 1 } })
  expect(found.get(cited)).toMatchObject({ inProject: true, cited: true })
  // A paper without a PDF is found by its abstract.
  expect(found.get(pooled)).toMatchObject({ inProject: false, cited: false, place: { kind: 'abstract' } })
  expect(found.get(pooled)?.place?.parts.some(({ hit, text }) => hit && /hsTnT/i.test(text))).toBe(true)
  expect(stream).not.toHaveBeenCalled()

  expect((await call('POST', `/api/projects/${projectId}/stronger/library`, { sentence: '' })).status).toBe(400)
  expect((await call('POST', `/api/projects/${projectId}/stronger/library`, { sentence, sourcePaperIds: [ulid()] })).status).toBe(404)
  expect((await call('POST', `/api/projects/${ulid()}/stronger/library`, { sentence })).status).toBe(404)
  expect(libraryCandidatesSchema.parse(await (await call('POST', `/api/projects/${projectId}/stronger/library`, { sentence: 'In 2020, 1.32 [@smith2020].' })).json()).candidates).toEqual([])
}))

it('writes a PubMed search from the sentence without its numbers', () => withApp(async ({ call, projectId, paper, save, stream, search }) => {
  save()
  const source = paper('hsTnT and heart failure in a small cohort', { citekey: 'smith2020' })
  const response = await call('POST', `/api/projects/${projectId}/stronger/query`, { sentence, sourcePaperIds: [source] })
  expect(response.status).toBe(200)
  const { query } = await response.json() as { query: string }
  expect(query).toMatch(/heart failure/i)
  for (const value of ['1.32', '1.10', '1.58', '95', '4,812', '4812', 'smith2020']) {
    expect(query).not.toContain(value)
    expect(prompts(stream)[0]).not.toContain(value)
  }
  // Writing the search does not search.
  expect(search).not.toHaveBeenCalled()
}))

it('takes a search out of a code block, and refuses an empty or oversized one', () => withApp(async ({ call, projectId, save, stream }) => {
  save()
  const ask = () => call('POST', `/api/projects/${projectId}/stronger/query`, { sentence })
  stream.mockImplementationOnce(answer('```text\nhsTnT AND "heart failure"[tiab]\n```\n'))
  const fenced = await ask()
  expect(fenced.status).toBe(200)
  expect(await fenced.json()).toEqual({ query: 'hsTnT AND "heart failure"[tiab]' })

  // An answer with no text at all is refused before the route reads it.
  stream.mockImplementationOnce(answer(''))
  expect((await ask()).status).toBe(502)

  for (const text of ['```\n \n```', 'hsTnT '.repeat(700)]) {
    stream.mockImplementationOnce(answer(text))
    const refused = await ask()
    expect(refused.status).toBe(502)
    expect(await refused.json()).toEqual({ error: 'Claude did not return a usable PubMed search. Try again.' })
  }
}))

it('searches PubMed with the edited query and keeps at most 5 verified, stronger studies apart from Find articles', () => withApp(async ({ db, call, projectId, paper, save, stream, search }) => {
  save()
  const source = paper('hsTnT and heart failure in a small cohort', { citekey: 'smith2020', pmid: '21', abstract: 'A small cohort of 212 adults.', aiPolicy: 'cloud_ok' })
  const findArticles = saveSearch(db, { source: 'project', query: 'hsTnT', question: 'hsTnT and death', projectId }, [record('31')])

  const edited = '(hsTnT OR "urokinase receptor") AND "heart failure" AND (meta-analysis[pt] OR randomized controlled trial[pt])'
  const response = await call('POST', `/api/projects/${projectId}/stronger/pubmed`, { sentence, sourcePaperIds: [source], query: edited })
  expect(response.status).toBe(201)
  const raw = await response.json() as { results: { pmid: string; publicationTypes: unknown }[] }
  const saved = literatureSearchSchema.parse(raw)
  // PubMed receives exactly the edited query, and nothing from the results.
  expect(search.mock.calls.map(([term]) => term)).toEqual([edited])
  expect(edited).not.toMatch(/1\.32|4,812/)

  // The saved question is the topic, so the owner's numbers are not kept for a later summary.
  expect(saved).toMatchObject({ source: 'evidence', query: edited, question: claimTopic(sentence) })
  const pmids = saved.results.map(({ pmid }) => pmid)
  // Claude offered all six other studies, an invented one and a repeat; the server keeps 5.
  expect(pmids).toHaveLength(5)
  expect(pmids).not.toContain('999999999')
  // The current source is never offered as stronger than itself.
  expect(pmids).not.toContain('21')
  expect(pmids).toEqual(['22', '23', '24', '25', '26'])
  // A reason with a number that is not in its abstract loses the reason, not the study.
  expect(saved.results.find(({ pmid }) => pmid === '23')?.reason).toBeNull()
  expect(saved.results.find(({ pmid }) => pmid === '22')?.reason).toMatch(/\w/)
  // Publication types survive saving and reading, as the server sends them.
  const types = [['22', ['Meta-Analysis', 'Journal Article']], ['23', ['Journal Article']], ['24', ['Randomized Controlled Trial']], ['25', []], ['26', ['Journal Article']]]
  expect(raw.results.map(({ pmid, publicationTypes }) => [pmid, publicationTypes])).toEqual(types)
  const latest = await (await call('GET', `/api/projects/${projectId}/stronger/pubmed`)).json() as typeof raw
  expect(latest.results.map(({ pmid, publicationTypes }) => [pmid, publicationTypes])).toEqual(types)

  const ranking = prompts(stream)[0]
  expect(ranking).toMatch(/^TASK: RANK_STRONGER_EVIDENCE/)
  expect(ranking).toContain('hsTnT and heart failure in a small cohort')
  expect(ranking).toContain('Publication types: Journal Article')
  for (const value of ['1.32', '4,812']) expect(ranking).not.toContain(value)

  // Find articles still shows its own list, and the Literature history stays empty.
  const articles = projectArticlesSchema.parse(await (await call('GET', `/api/projects/${projectId}/articles`)).json())
  expect(articles.search?.id).toBe(findArticles.id)
  expect(await (await call('GET', '/api/literature/searches')).json()).toEqual([])
  expect(literatureSearchSchema.nullable().parse(await (await call('GET', `/api/projects/${projectId}/stronger/pubmed`)).json())?.id).toBe(saved.id)

  // A summary of the evidence search sends Claude the topic, never the owner's numbers.
  stream.mockClear()
  const summary = await call('POST', `/api/literature/searches/${saved.id}/summarize`)
  expect(summary.status).toBe(200)
  expect(prompts(stream)).toHaveLength(1)
  expect(prompts(stream)[0]).toMatch(/^TASK: ABSTRACT_SUMMARY\nQuestion: In a large cohort, the HR for incident heart failure/)
  for (const value of ['1.32', '1.10', '1.58', '4,812', '95%', 'smith2020']) expect(prompts(stream)[0]).not.toContain(value)

  // Add to project works as it does for Find articles.
  const added = await call('POST', `/api/projects/${projectId}/articles/add`, { searchId: saved.id, pmids: ['22'], cloud: false })
  expect(added.status).toBe(200)
  expect((await added.json() as { papers: { pmid: string | null }[] }).papers.map(({ pmid }) => pmid)).toContain('22')
}))

it('keeps the abstract of a source set to local AI only away from Claude, and refuses bad requests before calling anyone', () => withApp(async ({ call, projectId, paper, save, stream, search }) => {
  save()
  const source = paper('Private cohort of hsTnT', { aiPolicy: 'local_only', abstract: 'Unpublished private abstract text.' })
  const ok = await call('POST', `/api/projects/${projectId}/stronger/pubmed`, { sentence, sourcePaperIds: [source], query: 'hsTnT AND heart failure' })
  expect(ok.status).toBe(201)
  expect(prompts(stream)[0]).not.toContain('Unpublished private abstract text.')
  expect(prompts(stream)[0]).not.toContain('Private cohort of hsTnT')

  stream.mockClear()
  search.mockClear()
  expect((await call('POST', `/api/projects/${projectId}/stronger/pubmed`, { sentence, query: '' })).status).toBe(400)
  expect((await call('POST', `/api/projects/${projectId}/stronger/pubmed`, { sentence, query: 'x', sourcePaperIds: [ulid()] })).status).toBe(404)
  expect((await call('POST', `/api/projects/${ulid()}/stronger/pubmed`, { sentence, query: 'x' })).status).toBe(404)
  // A sentence of numbers and citations only has no claim to rank against.
  const numbersOnly = await call('POST', `/api/projects/${projectId}/stronger/pubmed`, { sentence: '1.32 (95% CI 1.10-1.58) [@smith2020].', query: 'hsTnT' })
  expect(numbersOnly.status).toBe(422)
  expect(await numbersOnly.json()).toEqual({ error: 'This sentence has no topic words to search for.' })
  expect(stream).not.toHaveBeenCalled()
  expect(search).not.toHaveBeenCalled()
}))

it('says so when PubMed has no study other than the current source, without asking Claude', () => withApp(async ({ call, projectId, paper, save, stream }) => {
  save()
  const source = paper('The only study', { doi: '10.1000/51' })
  const itself = await call('POST', `/api/projects/${projectId}/stronger/pubmed`, { sentence, query: 'hsTnT', sourcePaperIds: [source] })
  expect(itself.status).toBe(422)
  expect(stream).not.toHaveBeenCalled()
  expect(await (await call('GET', `/api/projects/${projectId}/stronger/pubmed`)).json()).toBeNull()
}, [record('51', { doi: '10.1000/51' })]))

it('says so when Claude finds no study stronger than the current source, and saves nothing', () => withApp(async ({ call, projectId, save, stream }) => {
  save()
  stream.mockImplementationOnce(answer('{"articles":[]}'))
  const none = await call('POST', `/api/projects/${projectId}/stronger/pubmed`, { sentence, query: 'hsTnT' })
  expect(none.status).toBe(422)
  expect(await none.json()).toEqual({ error: 'Claude found no study stronger than the current source. Try a broader search.' })
  expect(stream).toHaveBeenCalledTimes(1)
  expect(await (await call('GET', `/api/projects/${projectId}/stronger/pubmed`)).json()).toBeNull()
}))

it('reads results saved before publication types were kept as having none', () => withApp(async ({ db, call, projectId }) => {
  const saved = saveSearch(db, { source: 'project', query: 'hsTnT', question: 'hsTnT and death', projectId }, [record('41')])
  // An older Reader stored the record without the key.
  const older: PubMedRecord = record('41')
  delete older.publicationTypes
  db.update(searchResults).set({ record: older }).where(eq(searchResults.searchId, saved.id)).run()
  // The raw answer, before any schema could fill the list in.
  const articles = await (await call('GET', `/api/projects/${projectId}/articles`)).json() as { search: { results: { publicationTypes?: unknown }[] } }
  expect(articles.search.results[0].publicationTypes).toEqual([])
}))

it('names both stronger-evidence AI tasks in plain words in Settings > Usage', () => withApp(async ({ call, projectId, save }) => {
  save()
  expect((await call('POST', `/api/projects/${projectId}/stronger/query`, { sentence })).status).toBe(200)
  expect((await call('POST', `/api/projects/${projectId}/stronger/pubmed`, { sentence, query: 'hsTnT AND "heart failure"' })).status).toBe(201)
  const usage = await (await call('GET', '/api/usage')).json() as { features: { label: string }[]; recent: { feature: string }[] }
  expect(usage.features.map(({ label }) => label).sort()).toEqual(['Ranking stronger evidence', 'Stronger-evidence searches'])
  expect(usage.recent.map(({ feature }) => feature).sort()).toEqual(['Ranking stronger evidence', 'Stronger-evidence searches'])
}))

it('marks papers cited in the manuscript once the project has one, and does not fold the outline to find out', () => withApp(async ({ db, call, projectId, paper, join, cite }) => {
  const inPage = paper('hsTnT and heart failure in the page', { citekey: 'page2021' })
  const inOutline = paper('hsTnT and heart failure in the old outline', { citekey: 'outline2018' })
  for (const id of [inPage, inOutline]) join(id)
  cite('Older text [@outline2018].')
  const cited = async () => new Map(libraryCandidatesSchema.parse(await (await call('POST', `/api/projects/${projectId}/stronger/library`, { sentence })).json())
    .candidates.map(({ paperId, cited: isCited }) => [paperId, isCited]))

  // Before the page exists, the outline is the text, and asking does not make the page.
  expect(await cited()).toEqual(new Map([[inPage, false], [inOutline, true]]))
  expect(db.select({ markdown: projects.manuscriptMd }).from(projects).where(eq(projects.id, projectId)).get()?.markdown).toBeNull()

  db.update(projects).set({ manuscriptMd: '## Introduction\n\nNewer text [@Page2021].\n', manuscriptVersion: 1 }).where(eq(projects.id, projectId)).run()
  expect(await cited()).toEqual(new Map([[inPage, true], [inOutline, false]]))
}))

it('keeps own-study sentences away from Claude and PubMed while the project has not allowed its own text to be sent', () => withApp(async ({ call, projectId, paper, save, stream, search, count }) => {
  const source = paper('hsTnT and heart failure in a small cohort', { citekey: 'smith2020' })
  paper('hsTnT predicts heart failure hospitalisation', { citekey: 'jones2019' })
  save()
  const cases = [
    // A Results sentence that cites a paper: its direction and subgroup are the owner's unpublished result.
    atCursor('Higher Lp(a)'),
    // A Methods sentence that cites a paper.
    atCursor('Adults with hsTnT measured'),
    // A Discussion sentence the checks already read as about the owner's study.
    atCursor('In our cohort'),
  ]
  expect(cases).toEqual([resultsSentence, methodsSentence, ownDiscussion])
  for (const own of cases) {
    const query = await call('POST', `/api/projects/${projectId}/stronger/query`, { sentence: own, sourcePaperIds: [source] })
    expect(query.status).toBe(403)
    expect(await query.json()).toEqual(ownTextRefusal)
    const ranked = await call('POST', `/api/projects/${projectId}/stronger/pubmed`, { sentence: own, sourcePaperIds: [source], query: 'hsTnT AND "heart failure"' })
    expect(ranked.status).toBe(403)
    expect(await ranked.json()).toEqual(ownTextRefusal)
  }
  expect(stream).not.toHaveBeenCalled()
  expect(prompts(stream)).toEqual([])
  expect(search).not.toHaveBeenCalled()
  expect(count).not.toHaveBeenCalled()
  expect(await (await call('GET', `/api/projects/${projectId}/stronger/pubmed`)).json()).toBeNull()

  // The free library list stays: nothing leaves Reader.
  expect((await call('POST', `/api/projects/${projectId}/stronger/library`, { sentence: resultsSentence, sourcePaperIds: [source] })).status).toBe(200)
  // A sentence about other papers in the same Discussion paragraph may still be sent.
  const other = atCursor('Earlier work in older adults')
  expect((await call('POST', `/api/projects/${projectId}/stronger/query`, { sentence: other })).status).toBe(200)
  expect(prompts(stream)).toHaveLength(1)
  expect(prompts(stream)[0]).not.toMatch(/our cohort|Lp\(a\)|women/u)
}))

it('follows the owner\'s own marks, but never sends Methods or Results without their consent', () => withApp(async ({ call, projectId, save, mark, stream }) => {
  save()
  // "About my study" on an Introduction sentence keeps it here.
  mark(sentence, 'own')
  const marked = await call('POST', `/api/projects/${projectId}/stronger/query`, { sentence })
  expect(marked.status).toBe(403)
  // "About other papers" on a Results sentence does not send it: the Results are the owner's.
  mark(resultsSentence, 'literature')
  expect((await call('POST', `/api/projects/${projectId}/stronger/query`, { sentence: resultsSentence })).status).toBe(403)
  expect(stream).not.toHaveBeenCalled()
  // "About other papers" corrects the wording check for a Discussion sentence.
  mark(ownDiscussion, 'literature')
  expect((await call('POST', `/api/projects/${projectId}/stronger/query`, { sentence: ownDiscussion })).status).toBe(200)
  expect(stream).toHaveBeenCalledTimes(1)
}))

it('sends nothing for a sentence that is not in the saved page, and says to wait for the save', () => withApp(async ({ call, projectId, save, stream, search, count }) => {
  const unsaved = { error: 'This sentence is not in the saved page yet. Wait until the page says Saved, then choose Find stronger evidence again.' }
  // No page yet.
  const before = await call('POST', `/api/projects/${projectId}/stronger/query`, { sentence })
  expect(before.status).toBe(409)
  expect(await before.json()).toEqual(unsaved)
  save()
  const typed = 'Higher Lp(a) was associated with incident HF in women, unlike [@smith2020].'
  for (const [path, body] of [['query', { sentence: typed }], ['pubmed', { sentence: typed, query: 'hsTnT' }]] as const) {
    const response = await call('POST', `/api/projects/${projectId}/stronger/${path}`, body)
    expect(response.status).toBe(409)
    expect(await response.json()).toEqual(unsaved)
  }
  expect(stream).not.toHaveBeenCalled()
  expect(search).not.toHaveBeenCalled()
  expect(count).not.toHaveBeenCalled()
}))

it('sends an own-study sentence\'s topic once the project allows its own text to go to Claude', () => withApp(async ({ call, projectId, save, stream }) => {
  save()
  expect((await call('PUT', `/api/projects/${projectId}/own-text-consent`, { allow: true })).status).toBe(200)
  const response = await call('POST', `/api/projects/${projectId}/stronger/query`, { sentence: resultsSentence })
  expect(response.status).toBe(200)
  expect(prompts(stream)[0]).toContain('Claim: Higher Lp(a) was associated with incident HF in women but not in men, unlike')
}))

it('asks again after a switch to another AI provider: a yes holds only for the provider it was given to', () => withApp(async ({ db, call, projectId, save, stream, search, count, provider }) => {
  save()
  expect((await call('PUT', `/api/projects/${projectId}/own-text-consent`, { allow: true })).status).toBe(200)
  expect((await call('POST', `/api/projects/${projectId}/stronger/query`, { sentence: resultsSentence })).status).toBe(200)
  const calls = stream.mock.calls.length
  // The same kind at another address is another provider too, as a local model moved to a remote service.
  provider.baseUrl = new URL('https://claude.example.test')
  expect(db.select({ allowed: projects.ownTextAi }).from(projects).where(eq(projects.id, projectId)).get()?.allowed).toBe(true)
  for (const [path, body] of [['query', { sentence: resultsSentence }], ['pubmed', { sentence: resultsSentence, query: 'Lp(a) heart failure' }]] as const) {
    const response = await call('POST', `/api/projects/${projectId}/stronger/${path}`, body)
    expect(response.status).toBe(403)
  }
  expect(stream).toHaveBeenCalledTimes(calls)
  expect(search).not.toHaveBeenCalled()
  expect(count).not.toHaveBeenCalled()
}))
