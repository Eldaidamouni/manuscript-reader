import type { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { validator } from 'hono/validator'
import { inArray } from 'drizzle-orm'

import { addCitationSchema, type CitationCandidate, type CitationResult, type CitationState } from '../shared/follow-citations'
import { studyLabel } from '../shared/passages'
import type { ReferenceMetadata } from '../shared/references'
import { getOpenAlexProvider, OpenAlexLimitError, type OpenAlexProvider, type OpenAlexWork } from './adapters/openalex'
import { startAnswer, stopAnswer } from './ai-jobs'
import type { ReaderDatabase } from './database'
import type { ListLookups } from './paper-list'
import { findReferenceMatch, upsertReference } from './reference-store'
import { findProject, readProjectPapers, setProjectPapers } from './project-store'
import { ReaderError } from './reader-error'
import { papers } from './schema'

/**
 * Follow citations (M82): the papers a project's papers cite. OpenAlex lists each paper's references and Reader counts,
 * for every cited paper, how many of the project's papers cite it. No Claude: the counts and the records come from
 * OpenAlex, and Add makes the library record from PubMed or Crossref.
 */

type Options = {
  getOpenAlex?: () => OpenAlexProvider | null
  /** M68's lookups (PubMed, then Crossref), for the record Add saves. */
  lookups: (signal: AbortSignal) => ListLookups | null
  /** Looks for open PDFs of the project's papers that have none. */
  fetchPdfs: (projectId: string) => void
}

const idle: CitationState = { running: false, step: null, error: null, result: null }

/** The candidate's key: PMID, else DOI, else the OpenAlex id. */
const keyOf = (work: OpenAlexWork) => work.pmid ? `pmid:${work.pmid}` : work.doi ? `doi:${work.doi}` : `openalex:${work.id}`

export function registerFollowCitationRoutes(app: Hono, db: ReaderDatabase, { getOpenAlex = getOpenAlexProvider, lookups, fetchPdfs }: Options) {
  const states = new Map<string, CitationState>()
  const jobId = (projectId: string) => `follow-citations-${projectId}`

  function requireProject(id: string) {
    const project = findProject(db, id)
    if (!project) throw new ReaderError(404, 'Project not found.')
    return project
  }

  /** The result as it stands now: library papers found again, and papers added since left out. */
  function view(projectId: string): CitationState {
    const state = states.get(projectId) ?? idle
    if (!state.result || state.running) return state
    const inProject = new Set(readProjectPapers(db, projectId).map(({ id }) => id))
    const candidates = state.result.candidates.map((candidate) => {
      const paper = findReferenceMatch(db, { doi: candidate.doi, pmid: candidate.pmid, title: candidate.title ?? '', year: candidate.year })
      return { ...candidate, paperId: paper?.id ?? null, added: candidate.added || (!!paper && inProject.has(paper.id)) }
    })
    return { ...state, result: { ...state.result, candidates } }
  }

  async function follow(projectId: string, signal: AbortSignal) {
    const step = (text: string) => states.set(projectId, { ...idle, running: true, step: text, result: states.get(projectId)?.result ?? null })
    try {
      const openAlex = getOpenAlex()
      if (!openAlex) throw new ReaderError(503, 'Reader cannot reach OpenAlex.')
      const project = readProjectPapers(db, projectId)
      const studies = Object.fromEntries(project.map((paper) => [paper.id, studyLabel(paper)]))
      const sources: CitationResult['sources'] = []
      const citing = new Map<string, Set<string>>()
      /** The project's own papers in OpenAlex, which are never candidates. */
      const own = new Set<string>()
      for (const [index, paper] of project.entries()) {
        signal.throwIfAborted()
        step(`Looking up the references of ${studies[paper.id]} (${index + 1} of ${project.length})`)
        const found = paper.doi || paper.pmid ? await openAlex.references({ doi: paper.doi, pmid: paper.pmid }, signal) : null
        sources.push({ paperId: paper.id, references: found ? new Set(found.references).size : null })
        if (!found) continue
        own.add(found.id)
        // A reference listed twice counts once for its paper.
        for (const id of new Set(found.references)) {
          if (!citing.has(id)) citing.set(id, new Set())
          citing.get(id)!.add(paper.id)
        }
      }
      const ids = [...citing.keys()].filter((id) => !own.has(id))
      // A reference to another paper of the project is left out, and counted as such.
      let inProject = citing.size - ids.length
      step(`Looking up ${ids.length === 1 ? '1 cited paper' : `${ids.length} cited papers`}`)
      const works = await openAlex.works(ids, signal)

      // One candidate per paper: works that share a PMID or a DOI are one (OpenAlex sometimes has a paper twice).
      const byIdentifier = new Map<string, CitationCandidate>()
      const candidates: CitationCandidate[] = []
      const projectIds = new Set(project.map(({ id }) => id))
      for (const work of works) {
        const citedBy = citing.get(work.id)
        if (!citedBy) continue
        const paper = findReferenceMatch(db, { doi: work.doi, pmid: work.pmid, title: work.title ?? '', year: work.year })
        if (paper && projectIds.has(paper.id)) {
          inProject += 1
          continue
        }
        const identifiers = [work.pmid && `pmid:${work.pmid}`, work.doi && `doi:${work.doi}`].filter((value): value is string => !!value)
        const same = identifiers.map((identifier) => byIdentifier.get(identifier)).find(Boolean)
        if (same) {
          same.citedBy = [...new Set([...same.citedBy, ...citedBy])]
          same.pmid ??= work.pmid
          same.doi ??= work.doi
          same.canAdd = !!(same.pmid || same.doi)
        } else {
          const candidate: CitationCandidate = {
            key: keyOf(work), title: work.title, firstAuthor: work.firstAuthor, year: work.year, journal: work.journal,
            pmid: work.pmid, doi: work.doi, citedBy: [...citedBy], paperId: paper?.id ?? null, canAdd: !!(work.pmid || work.doi), added: false,
          }
          candidates.push(candidate)
          for (const identifier of identifiers) byIdentifier.set(identifier, candidate)
        }
      }
      for (const candidate of candidates) {
        for (const identifier of [candidate.pmid && `pmid:${candidate.pmid}`, candidate.doi && `doi:${candidate.doi}`]) {
          if (identifier) byIdentifier.set(identifier, candidate)
        }
      }
      candidates.sort((left, right) => right.citedBy.length - left.citedBy.length || (right.year ?? 0) - (left.year ?? 0))
      signal.throwIfAborted()
      if (!findProject(db, projectId)) return
      states.set(projectId, { ...idle, result: { candidates, sources, studies, inProject, finishedAt: new Date().toISOString() } })
    } catch (error) {
      const stopped = signal.aborted
      const message = stopped ? null
        : error instanceof ReaderError || error instanceof OpenAlexLimitError ? error.message : 'Reader could not finish following the citations. Try again.'
      states.set(projectId, { ...idle, error: message, result: states.get(projectId)?.result ?? null })
    }
  }

  app.get('/api/projects/:id/citations', (context) => context.json(view(requireProject(context.req.param('id')).id)))

  app.post('/api/projects/:id/citations', (context) => {
    const { id } = requireProject(context.req.param('id'))
    if (states.get(id)?.running) throw new ReaderError(409, 'Reader is already following this project’s citations.')
    if (readProjectPapers(db, id).length === 0) throw new ReaderError(422, 'Add papers to the project first.')
    states.set(id, { ...idle, running: true, step: 'Starting', result: states.get(id)?.result ?? null })
    void startAnswer(jobId(id), (signal) => follow(id, signal))
    return context.json(view(id), 202)
  })

  app.post('/api/projects/:id/citations/stop', async (context) => {
    const { id } = requireProject(context.req.param('id'))
    await stopAnswer(jobId(id))
    return context.json(view(id))
  })

  app.post('/api/projects/:id/citations/add', bodyLimit({ maxSize: 4 * 1024 }), validator('json', (value, context) => {
    const parsed = addCitationSchema.safeParse(value)
    return parsed.success ? parsed.data : context.json({ error: 'Choose the paper to add.' }, 400)
  }), async (context) => {
    const { id } = requireProject(context.req.param('id'))
    const { key, cloud } = context.req.valid('json')
    const state = states.get(id)
    const candidate = state?.result?.candidates.find((item) => item.key === key)
    if (!candidate || state?.running) throw new ReaderError(400, 'This paper is not in the list. Follow the citations again.')
    if (!candidate.canAdd) throw new ReaderError(400, 'This paper has no PubMed or DOI record to add.')
    // The full record (all authors, volume, pages) comes from PubMed or Crossref; OpenAlex's is the fallback.
    const find = lookups(context.req.raw.signal)
    const record = (candidate.pmid && await find?.byPmid(candidate.pmid).catch(() => null))
      || (candidate.doi && await find?.byDoi(candidate.doi).catch(() => null))
      || fallbackRecord(candidate)
    const saved = db.transaction((tx) => {
      const { paper, created } = upsertReference(tx, record)
      // A paper that was in the library keeps the AI access chosen for it.
      if (cloud && created) tx.update(papers).set({ aiPolicy: 'cloud_ok' }).where(inArray(papers.id, [paper.id])).run()
      return setProjectPapers(tx, id, [...new Set([...readProjectPapers(tx, id).map((item) => item.id), paper.id])])
    }, { behavior: 'immediate' })
    candidate.added = true
    fetchPdfs(id)
    return context.json(saved)
  })
}

/** A library record from OpenAlex's fields, when neither PubMed nor Crossref has the paper. */
function fallbackRecord(candidate: CitationCandidate): ReferenceMetadata {
  return {
    title: candidate.title ?? 'Untitled', authors: candidate.firstAuthor ? [candidate.firstAuthor] : [], journal: candidate.journal,
    year: candidate.year, doi: candidate.doi, pmid: candidate.pmid, pmcid: null, abstract: null,
  }
}
