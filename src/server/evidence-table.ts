import { sql } from 'drizzle-orm'
import type { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { validator } from 'hono/validator'

import {
  defaultEvidenceKeys, evidenceCoverageSchema, evidenceFillSchema, evidenceKeys, evidenceQuotesSchema, evidenceRemoveSchema, evidenceRowSchema, evidenceSortSchema,
  leftOutInputSchema, leftOutPaperSchema,
  type EvidenceProgress, type EvidenceRow, type EvidenceSort,
} from '../shared/evidence'
import type { Paper } from '../shared/library'
import { studyLabel } from '../shared/passages'
import { freeCopyUrl } from '../shared/pdf-inbox'
import type { SummaryFields, SummaryFieldKey } from '../shared/projects'
import { getConfiguredProvider, LlmConfigurationError, type LlmProvider } from './adapters/llm'
import { startAnswer, stopAnswer } from './ai-jobs'
import { claudeConfig, costMicros } from './ai-prices'
import type { ReaderDatabase } from './database'
import { evidenceDocument, evidenceWorkbook } from './evidence-export'
import { findPaper } from './library-store'
import { findProject, leftOutPapers, projectCounts, setLeftOut, tablePapers } from './project-store'
import { ReaderError } from './reader-error'
import { pages } from './schema'
import { checkedKeys, completeQuotes, quotesNeeded, readsAbstract, summaryBlocked, suggestSummary } from './summary-api'
import { countSuggestions, dismissSuggestions, readAgain, readPaperSummary } from './summary-store'

function readRows(db: ReaderDatabase, projectId: string, sort: EvidenceSort) {
  // Papers left out of the table stay in the project, but not in its table, its fill or its export.
  const rows = tablePapers(db, projectId).map((paper) => ({ paper, study: studyLabel(paper) }))
  const byStudy = (left: typeof rows[number], right: typeof rows[number]) =>
    left.study.localeCompare(right.study, 'en') || left.paper.title.localeCompare(right.paper.title, 'en') || left.paper.id.localeCompare(right.paper.id)
  // Papers without a year come last in either direction.
  const year = ({ paper }: typeof rows[number]) => paper.year === null ? Infinity : sort === 'newest' ? -paper.year : paper.year
  rows.sort((left, right) => sort === 'author' || year(left) === year(right) ? byStudy(left, right) : year(left) - year(right))
  return rows
}

/** Removed values are left out unless asked for, so an export never prints one. */
function tableRows(
  db: ReaderDatabase, rows: ReturnType<typeof readRows>, provider: LlmProvider | null, unavailable: string | null, showRemoved = false,
) {
  const counts = projectCounts(db, rows.map(({ paper }) => paper.id))
  const lengths = new Map(db.select({ id: pages.paperId, length: sql<number>`sum(length(${pages.text}))` }).from(pages).groupBy(pages.paperId).all()
    .map(({ id, length }) => [id, length]))
  return rows.map(({ paper, study }) => {
    const { fields } = readPaperSummary(db, paper.id)
    const checked = new Set(checkedKeys(db, paper.id, fields))
    const cells: EvidenceRow['cells'] = {}
    const removed: SummaryFieldKey[] = []
    const cleared: SummaryFieldKey[] = []
    for (const key of evidenceKeys) {
      const field = fields[key]
      if (!field || field.status === 'empty' || !field.text.trim()) continue
      if (field.status === 'dismissed') removed.push(key)
      if (readAgain(field)) cleared.push(key)
      if (field.status === 'dismissed' && !showRemoved) continue
      cells[key] = {
        text: field.text, status: field.status, ...(field.warning ? { warning: field.warning } : {}), ...(field.brief ? { brief: field.brief } : {}),
        ...(field.source ? { source: field.source } : {}), checked: checked.has(key),
      }
    }
    // A paper without searchable text is read from its abstract, priced at the abstract's length and its smaller reply.
    const fromAbstract = readsAbstract(paper)
    const characters = fromAbstract ? paper.abstract?.length ?? 0 : lengths.get(paper.id) ?? 0
    const { expectedOutputTokens } = claudeConfig.tasks[fromAbstract ? 'paper_summary_abstract' : 'paper_summary']
    // A read of the PDF may end with one request for quotes Claude missed (M76). On the owner's papers it sent about a
    // quarter of each paper's text, so the estimate allows that and its reply.
    const followUp = fromAbstract ? { input: 0, output: 0 } : { input: Math.ceil(characters / 4 / 2.1) + 1000, output: claudeConfig.tasks.paper_quotes.expectedOutputTokens }
    return {
      paperId: paper.id, study, title: paper.title, journal: paper.journal, year: paper.year, doi: paper.doi, cells, fields, removed, cleared,
      projectCount: counts.get(paper.id) ?? 0,
      blocked: summaryBlocked(paper, provider) ?? unavailable,
      // Measured on real papers: about 2.1 characters per token. A read is priced at the configured output.
      costMicros: provider ? costMicros(provider, Math.ceil(characters / 2.1) + 1000 + followUp.input, expectedOutputTokens + followUp.output) : null,
      reading: reading(fields), readsAbstract: fromAbstract, hasFile: !!paper.fileSha256, freeCopyUrl: freeCopyUrl(paper), acceptedManuscript: !!paper.acceptedManuscript, aiPolicy: paper.aiPolicy,
    }
  })
}

/**
 * Claude has read the paper: a value is its suggestion, or was confirmed with quotes it found. A value typed by hand does not count.
 * A removed suggestion still counts, so clearing the table leaves the paper read. Fill blank cells offers its cleared cells again.
 */
const byClaude = (field: SummaryFields[keyof SummaryFields] & object) =>
  field.status === 'ai_suggested' || (field.status === 'confirmed' && !!field.evidence?.length)
  || (field.status === 'dismissed' && (!field.removedFrom || !!field.evidence?.length))

/** How Claude has read the paper: its PDF when any value it read came from the PDF, else only its abstract, else not yet. */
function reading(fields: SummaryFields) {
  const read = Object.values(fields).filter(byClaude)
  return read.some(({ source }) => source !== 'abstract') ? 'pdf' as const : read.length ? 'abstract' as const : null
}

/** The Papers tab counts a paper as free to read by the same rule. */
const freeToRead = (paper: Paper) => !!(paper.openAccess?.free || paper.pmcid)

/** Where to get the paper free, by the Papers tab's order: the free PDF, PubMed Central, then a free page. */

function coverage(db: ReaderDatabase, projectId: string, provider: LlmProvider | null) {
  const papers = tablePapers(db, projectId)
  const withText = papers.filter(({ fileSha256, hasTextLayer }) => fileSha256 && hasTextLayer)
  const withoutPdf = papers.filter(({ fileSha256 }) => !fileSha256)
  const readings = new Map(papers.map(({ id }) => [id, reading(readPaperSummary(db, id).fields)]))
  const read = new Set(papers.filter(({ id }) => readings.get(id)).map(({ id }) => id))
  // Papers whose values lack quotes for their numbers, priced at the pages a follow-up sends (M76).
  const needed = papers.filter((paper) => provider && !summaryBlocked(paper, provider)).map(({ id }) => ({ id, ...quotesNeeded(db, id) })).filter(({ values }) => values > 0)
  const { expectedOutputTokens } = claudeConfig.tasks.paper_quotes
  const quoteCosts = provider ? needed.map(({ characters }) => costMicros(provider, Math.ceil(characters / 2.1) + 1000, expectedOutputTokens)) : [null]
  return evidenceCoverageSchema.parse({
    total: papers.length,
    read: read.size,
    withText: withText.length,
    scanned: papers.filter(({ fileSha256, hasTextLayer }) => fileSha256 && !hasTextLayer).length,
    withoutPdf: withoutPdf.length,
    withAbstract: withoutPdf.filter(({ abstract }) => abstract?.trim()).length,
    freeCopy: withoutPdf.filter(freeToRead).length,
    // Papers with text not yet read from it, including those read only from their abstract before their PDF arrived,
    // and papers with only an abstract that Claude has not read.
    toRead: [
      ...withText.filter(({ id }) => readings.get(id) !== 'pdf'),
      ...papers.filter((paper) => readsAbstract(paper) && !read.has(paper.id)),
    ].map(({ id }) => id),
    quotes: {
      values: needed.reduce((sum, { values }) => sum + values, 0), paperIds: needed.map(({ id }) => id),
      costMicros: quoteCosts.includes(null) ? null : quoteCosts.reduce<number>((sum, cost) => sum + (cost ?? 0), 0),
    },
  })
}

const jobId = 'evidence-table'
const idle: EvidenceProgress = { projectId: null, running: false, total: 0, done: 0, current: null, failures: [], stopped: null, kind: 'read' }

function requireProject(db: ReaderDatabase, projectId: string | undefined) {
  if (!projectId) throw new ReaderError(400, 'Choose a project.')
  const project = findProject(db, projectId)
  if (!project) throw new ReaderError(404, 'Project not found.')
  return project
}

export function registerEvidenceRoutes(
  app: Hono, db: ReaderDatabase, { getProvider = getConfiguredProvider }: { getProvider?: () => LlmProvider | null } = {},
) {
  let progress = idle

  function readProvider() {
    try {
      const provider = getProvider()
      return { provider, unavailable: provider ? null : 'Add your Claude key in Settings first.' }
    } catch (error) {
      if (error instanceof LlmConfigurationError) return { provider: null, unavailable: error.message }
      throw error
    }
  }
  // The table belongs to one project. There is no table of the whole library.
  function scope(query: Record<string, string>) {
    const { projectId, sort = 'newest' } = query
    const project = requireProject(db, projectId)
    const order = evidenceSortSchema.safeParse(sort)
    if (!order.success) throw new ReaderError(400, 'Choose a valid order.')
    return { project, rows: readRows(db, project.id, order.data) }
  }

  app.get('/api/evidence', (context) => {
    const { provider, unavailable } = readProvider()
    const query = context.req.query()
    const { rows } = scope(query)
    return context.json(evidenceRowSchema.array().parse(tableRows(db, rows, provider, unavailable, query.removed === '1')))
  })

  /** The papers a bulk remove may change: the table's own, or some of them. */
  function removable(projectId: string, paperIds?: string[]) {
    const project = requireProject(db, projectId)
    const table = new Set(tablePapers(db, project.id).map(({ id }) => id))
    if (paperIds?.some((id) => !table.has(id))) throw new ReaderError(400, 'Choose papers from this table.')
    return paperIds ?? [...table]
  }

  // The dialog's count and the remove itself select values the same way, so the number shown is the number removed.
  app.get('/api/projects/:id/evidence/remove', (context) => {
    const ids = context.req.query('paperIds')?.split(',').filter(Boolean)
    return context.json(countSuggestions(db, removable(context.req.param('id'), ids?.length ? ids : undefined)))
  })

  app.post('/api/projects/:id/evidence/remove', bodyLimit({ maxSize: 64 * 1024 }), validator('json', (value, context) => {
    const parsed = evidenceRemoveSchema.safeParse(value)
    return parsed.success ? parsed.data : context.json({ error: 'Choose papers to clear.' }, 400)
  }), (context) => (
    context.json(dismissSuggestions(db, removable(context.req.param('id'), context.req.valid('json').paperIds)))
  ))

  app.get('/api/projects/:id/evidence/left-out', (context) => {
    const project = requireProject(db, context.req.param('id'))
    return context.json(leftOutPaperSchema.array().parse(leftOutPapers(db, project.id)
      .map((paper) => ({ paperId: paper.id, study: studyLabel(paper), title: paper.title }))))
  })

  app.put('/api/projects/:id/papers/:paperId', bodyLimit({ maxSize: 1024 }), validator('json', (value, context) => {
    const parsed = leftOutInputSchema.safeParse(value)
    return parsed.success ? parsed.data : context.json({ error: 'Say whether to leave the paper out.' }, 400)
  }), (context) => {
    const { id, paperId } = context.req.param()
    const { leftOut } = context.req.valid('json')
    if (!setLeftOut(db, id, paperId, leftOut)) throw new ReaderError(404, 'This paper is not in the project.')
    return context.json({ paperId, leftOut })
  })

  app.get('/api/evidence/fill', (context) => context.json(progress))

  app.get('/api/projects/:id/evidence/coverage', (context) => {
    const project = requireProject(db, context.req.param('id'))
    return context.json(coverage(db, project.id, readProvider().provider))
  })

  /** Read each paper, or with "quotes", ask only for the quotes its values lack. One job runs at a time, whichever it is. */
  async function fill(paperIds: string[], signal: AbortSignal, work = suggestSummary) {
    let failedInARow = 0
    for (const paperId of paperIds) {
      const paper = findPaper(db, paperId)
      progress = { ...progress, current: paper ? studyLabel(paper) : null }
      try {
        // A paper deleted since the list was made is skipped.
        if (paper) await work(db, getProvider, paperId, { signal })
        failedInARow = 0
      } catch (error) {
        if (signal.aborted) break
        const message = error instanceof ReaderError ? error.message : 'Reader could not read this paper.'
        progress = { ...progress, failures: [...progress.failures, { paperId, study: paper ? studyLabel(paper) : '', error: message }] }
        failedInARow += 1
        // A spending limit or missing key affects every paper, and so does a problem that repeats.
        if ((error instanceof ReaderError && [429, 503].includes(error.status)) || failedInARow === 2) {
          progress = { ...progress, stopped: message }
          break
        }
      }
      progress = { ...progress, done: progress.done + 1 }
      if (signal.aborted) break
    }
    if (signal.aborted && progress.done < progress.total) progress = { ...progress, stopped: 'You stopped filling.' }
  }

  app.post('/api/evidence/fill', bodyLimit({ maxSize: 64 * 1024 }), validator('json', (value, context) => {
    const parsed = evidenceFillSchema.safeParse(value)
    return parsed.success ? parsed.data : context.json({ error: 'Choose papers and columns to fill.' }, 400)
  }), (context) => {
    // One fill at a time, whichever project it is for.
    if (progress.running) throw new ReaderError(409, 'Reader is already filling the table.')
    const { projectId, paperIds } = context.req.valid('json')
    const project = requireProject(db, projectId)
    const unique = [...new Set(paperIds)]
    const inProject = new Set(tablePapers(db, project.id).map(({ id }) => id))
    if (unique.some((id) => !inProject.has(id))) throw new ReaderError(400, 'Choose papers from this project.')
    const { unavailable } = readProvider()
    if (unavailable) throw new ReaderError(503, unavailable)
    progress = { ...idle, projectId: project.id, running: true, total: unique.length }
    void startAnswer(jobId, (signal) => fill(unique, signal))
      .catch((error: Error) => { progress = { ...progress, stopped: 'Reader could not finish filling the table.' }; console.error(`Reader could not fill the evidence table (${error.name}).`) })
      .finally(() => { progress = { ...progress, running: false, current: null } })
    return context.json(progress, 202)
  })

  // Find missing quotes for values already read (M76): the same job as a fill, so it shows the same progress and stops the same way.
  app.post('/api/projects/:id/evidence/quotes', bodyLimit({ maxSize: 64 * 1024 }), validator('json', (value, context) => {
    const parsed = evidenceQuotesSchema.safeParse(value)
    return parsed.success ? parsed.data : context.json({ error: 'Choose papers to find quotes for.' }, 400)
  }), (context) => {
    if (progress.running) throw new ReaderError(409, 'Reader is already filling the table.')
    const project = requireProject(db, context.req.param('id'))
    const unique = [...new Set(context.req.valid('json').paperIds)]
    const inProject = new Set(tablePapers(db, project.id).map(({ id }) => id))
    if (unique.some((id) => !inProject.has(id))) throw new ReaderError(400, 'Choose papers from this table.')
    const { unavailable } = readProvider()
    if (unavailable) throw new ReaderError(503, unavailable)
    progress = { ...idle, projectId: project.id, running: true, total: unique.length, kind: 'quotes' }
    void startAnswer(jobId, (signal) => fill(unique, signal, completeQuotes))
      .catch((error: Error) => { progress = { ...progress, stopped: 'Reader could not finish finding quotes.' }; console.error(`Reader could not find quotes (${error.name}).`) })
      .finally(() => { progress = { ...progress, running: false, current: null } })
    return context.json(progress, 202)
  })

  app.post('/api/evidence/fill/stop', async (context) => {
    await stopAnswer(jobId)
    return context.json(progress)
  })

  app.get('/api/evidence/export/:format', (context) => {
    const format = context.req.param('format')
    if (format !== 'xlsx' && format !== 'docx') return context.notFound()
    const query = context.req.query()
    const { project, rows } = scope(query)
    const requested = query.fields?.split(',') ?? defaultEvidenceKeys
    const columns = evidenceKeys.filter((key) => requested.includes(key))
    if (!columns.length) throw new ReaderError(400, 'Choose at least one column.')
    const content = {
      heading: `Evidence table: ${project.name}`, columns,
      rows: tableRows(db, rows, null, null), confirmedOnly: query.confirmed === '1',
    }
    const bytes = format === 'xlsx' ? evidenceWorkbook(content) : evidenceDocument(content)
    return context.body(new Uint8Array(bytes), 200, {
      'content-type': format === 'xlsx' ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
        : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'content-disposition': `attachment; filename="evidence-table.${format}"`,
      'x-content-type-options': 'nosniff',
    })
  })
}
