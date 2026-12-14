import { sql } from 'drizzle-orm'
import type { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { validator } from 'hono/validator'

import {
  defaultEvidenceKeys, evidenceFillSchema, evidenceKeys, evidenceRowSchema, evidenceSortSchema, isFillable,
  type EvidenceProgress, type EvidenceRow, type EvidenceSort,
} from '../shared/evidence'
import { studyLabel } from '../shared/passages'
import type { SummaryFieldKey } from '../shared/projects'
import { getConfiguredProvider, LlmConfigurationError, type LlmProvider } from './adapters/llm'
import { startAnswer, stopAnswer } from './ai-jobs'
import { costMicros } from './ai-prices'
import type { ReaderDatabase } from './database'
import { evidenceDocument, evidenceWorkbook } from './evidence-export'
import { findPaper, listPapers } from './library-store'
import { findProject } from './project-store'
import { ReaderError } from './reader-error'
import { pages } from './schema'
import { summaryBlocked, suggestSummary } from './summary-api'
import { readPaperSummary } from './summary-store'

function readRows(db: ReaderDatabase, projectId: string | undefined, sort: EvidenceSort) {
  const rows = listPapers(db, { q: '', tag: '', projectId }).map((paper) => ({ paper, study: studyLabel(paper) }))
  const byStudy = (left: typeof rows[number], right: typeof rows[number]) =>
    left.study.localeCompare(right.study, 'en') || left.paper.title.localeCompare(right.paper.title, 'en') || left.paper.id.localeCompare(right.paper.id)
  // Papers without a year come last in either direction.
  const year = ({ paper }: typeof rows[number]) => paper.year === null ? Infinity : sort === 'newest' ? -paper.year : paper.year
  rows.sort((left, right) => sort === 'author' || year(left) === year(right) ? byStudy(left, right) : year(left) - year(right))
  return rows
}

function tableRows(db: ReaderDatabase, rows: ReturnType<typeof readRows>, provider: LlmProvider | null, unavailable: string | null) {
  const lengths = new Map(db.select({ id: pages.paperId, length: sql<number>`sum(length(${pages.text}))` }).from(pages).groupBy(pages.paperId).all()
    .map(({ id, length }) => [id, length]))
  return rows.map(({ paper, study }) => {
    const { fields } = readPaperSummary(db, paper.id)
    const cells: EvidenceRow['cells'] = {}
    for (const key of evidenceKeys) {
      const field = fields[key]
      if (!field || field.status === 'empty' || !field.text.trim()) continue
      cells[key] = { text: field.text, status: field.status, ...(field.warning ? { warning: field.warning } : {}) }
    }
    return {
      paperId: paper.id, study, title: paper.title, journal: paper.journal, year: paper.year, doi: paper.doi, cells, fields,
      blocked: summaryBlocked(paper, provider) ?? unavailable,
      // Measured on real papers: about 2.1 characters per token, and under 4,000 tokens of output.
      costMicros: provider ? costMicros(provider, Math.ceil((lengths.get(paper.id) ?? 0) / 2.1) + 1000, 4000) : null,
    }
  })
}

const jobId = 'evidence-table'
const idle: EvidenceProgress = { running: false, total: 0, done: 0, current: null, failures: [], stopped: null }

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
  function scope(query: Record<string, string>) {
    const { projectId = '', sort = 'newest' } = query
    const order = evidenceSortSchema.safeParse(sort)
    if (!order.success) throw new ReaderError(400, 'Choose a valid order.')
    const project = projectId ? findProject(db, projectId) : undefined
    if (projectId && !project) throw new ReaderError(404, 'Project not found.')
    return { project, rows: readRows(db, project?.id, order.data) }
  }

  app.get('/api/evidence', (context) => {
    const { provider, unavailable } = readProvider()
    const { rows } = scope(context.req.query())
    return context.json(evidenceRowSchema.array().parse(tableRows(db, rows, provider, unavailable)))
  })

  app.get('/api/evidence/fill', (context) => context.json(progress))

  async function fill(paperIds: string[], fields: SummaryFieldKey[], signal: AbortSignal) {
    let failedInARow = 0
    for (const paperId of paperIds) {
      const paper = findPaper(db, paperId)
      progress = { ...progress, current: paper ? studyLabel(paper) : null }
      try {
        // A paper deleted since the list was made is skipped.
        if (paper) await suggestSummary(db, getProvider, paperId, { blankAmong: fields, signal })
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
    if (progress.running) throw new ReaderError(409, 'Reader is already filling the table.')
    const { unavailable } = readProvider()
    if (unavailable) throw new ReaderError(503, unavailable)
    const { paperIds, fields } = context.req.valid('json')
    const unique = [...new Set(paperIds)]
    progress = { ...idle, running: true, total: unique.length }
    void startAnswer(jobId, (signal) => fill(unique, fields.filter(isFillable), signal))
      .catch((error: Error) => { progress = { ...progress, stopped: 'Reader could not finish filling the table.' }; console.error(`Reader could not fill the evidence table (${error.name}).`) })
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
    const requested = query.fields?.split(',') ?? defaultEvidenceKeys
    const columns = evidenceKeys.filter((key) => requested.includes(key))
    if (!columns.length) throw new ReaderError(400, 'Choose at least one column.')
    const { project, rows } = scope(query)
    const content = {
      heading: project ? `Evidence table: ${project.name}` : 'Evidence table', columns,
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
