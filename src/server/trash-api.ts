import { and, desc, eq, isNotNull, sql } from 'drizzle-orm'
import type { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { validator } from 'hono/validator'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { ulid } from 'ulid'

import { citationCounts } from '../shared/citations'
import { paperIdsSchema, type DeletedItems } from '../shared/library'
import { stopAnswer } from './ai-jobs'
import type { ReaderDatabase } from './database'
import { restorePaper, restorePapers } from './library-store'
import { pdfPath } from './pdf'
import { citingText } from './manuscript-store'
import { restoreProject } from './project-store'
import { aiMessages, aiOperations, aiThreads, papers, projectPapers, projects } from './schema'

function listDeleted(db: ReaderDatabase): DeletedItems {
  const count = (table: string) => sql<number>`(SELECT count(*) FROM ${sql.raw(table)} item WHERE item.paper_id = papers.id AND item.deleted_at IS NULL)`
  return {
    papers: db.select({ id: papers.id, title: papers.title, deletedAt: papers.deletedAt, notes: count('notes'), highlights: count('highlights') })
      .from(papers).where(isNotNull(papers.deletedAt)).orderBy(desc(papers.deletedAt)).all()
      .map((paper) => ({ ...paper, deletedAt: paper.deletedAt?.toISOString() ?? '' })),
    projects: db.select({ id: projects.id, name: projects.name, deletedAt: projects.deletedAt })
      .from(projects).where(isNotNull(projects.deletedAt)).orderBy(desc(projects.deletedAt)).all()
      .map((project) => ({ ...project, deletedAt: project.deletedAt?.toISOString() ?? '' })),
  }
}

/** Remove a deleted paper for good. Its AI costs stay in the monthly totals without naming the paper. */
async function purgePaper(db: ReaderDatabase, dataDirectory: string, id: string) {
  const running = db.select({ id: aiMessages.id }).from(aiMessages).innerJoin(aiThreads, eq(aiThreads.id, aiMessages.threadId))
    .where(and(eq(aiThreads.paperId, id), eq(aiMessages.state, 'pending'))).all()
  for (const answer of running) await stopAnswer(answer.id)

  const removed = db.transaction((tx) => {
    const paper = tx.select({ fileSha256: papers.fileSha256 }).from(papers).where(and(eq(papers.id, id), isNotNull(papers.deletedAt))).get()
    if (!paper) return undefined
    const answers = tx.select().from(aiMessages).innerJoin(aiThreads, eq(aiThreads.id, aiMessages.threadId))
      .where(and(eq(aiThreads.paperId, id), eq(aiMessages.role, 'assistant'))).all()
    for (const { ai_messages: answer } of answers) {
      if (!answer.provider || !answer.model || !(answer.inputTokens + answer.outputTokens)) continue
      tx.insert(aiOperations).values({
        id: ulid(), task: 'ask', provider: answer.provider, model: answer.model, inputTokens: answer.inputTokens,
        outputTokens: answer.outputTokens, estimated: answer.estimated, costMicros: answer.costMicros,
        createdAt: answer.createdAt, updatedAt: answer.updatedAt,
      }).run()
    }
    tx.delete(papers).where(eq(papers.id, id)).run()
    return paper
  }, { behavior: 'immediate' })
  if (removed?.fileSha256) await rm(pdfPath(dataDirectory, removed.fileSha256), { force: true })
  return !!removed
}

/** How many places in the texts of the projects it belongs to cite a deleted paper. */
function deletedPaperCitations(db: ReaderDatabase, id: string) {
  const paper = db.select({ citekey: papers.citekey }).from(papers).where(and(eq(papers.id, id), isNotNull(papers.deletedAt))).get()
  if (!paper?.citekey) return 0
  const projectIds = db.select({ id: projectPapers.projectId }).from(projectPapers).where(eq(projectPapers.paperId, id)).all()
  return projectIds.reduce((sum, { id: projectId }) => sum + (citationCounts(citingText(db, projectId)).get(paper.citekey as string) ?? 0), 0)
}

async function purgeProject(db: ReaderDatabase, dataDirectory: string, id: string) {
  const removed = db.delete(projects).where(and(eq(projects.id, id), isNotNull(projects.deletedAt))).run().changes > 0
  if (removed && /^[0-9A-Z]{26}$/i.test(id)) await rm(join(dataDirectory, 'exports', id), { recursive: true, force: true })
  return removed
}

export function registerTrashRoutes(app: Hono, db: ReaderDatabase, dataDirectory: string) {
  app.get('/api/deleted', (context) => context.json(listDeleted(db)))

  app.post('/api/deleted/papers/restore', bodyLimit({ maxSize: 256 * 1024 }), validator('json', (value, context) => {
    const parsed = paperIdsSchema.safeParse(value)
    return parsed.success ? parsed.data : context.json({ error: 'Choose the papers to restore.' }, 400)
  }), (context) => context.json({ paperIds: restorePapers(db, context.req.valid('json').paperIds) }))

  app.post('/api/deleted/papers/:id/restore', (context) => {
    const paper = restorePaper(db, context.req.param('id'))
    return paper ? context.json(paper) : context.notFound()
  })
  app.post('/api/deleted/projects/:id/restore', (context) => (
    restoreProject(db, context.req.param('id')) ? context.body(null, 204) : context.notFound()
  ))
  app.delete('/api/deleted/papers/:id', async (context) => {
    const id = context.req.param('id')
    const citedCount = context.req.query('confirm') === 'true' ? 0 : deletedPaperCitations(db, id)
    if (citedCount) {
      return context.json({
        error: `This paper is cited ${citedCount === 1 ? 'once' : `${citedCount} times`} in Write. Deleting it permanently leaves those citations without a number.`,
        citedCount,
      }, 409)
    }
    return await purgePaper(db, dataDirectory, id) ? context.body(null, 204) : context.notFound()
  })
  app.delete('/api/deleted/projects/:id', async (context) => (
    await purgeProject(db, dataDirectory, context.req.param('id')) ? context.body(null, 204) : context.notFound()
  ))
}
