import { readFile } from 'node:fs/promises'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { HTTPException } from 'hono/http-exception'
import { ulid } from 'ulid'

import { highlightInputSchema } from '../shared/spike'
import { registerAiRoutes, type AiOptions } from './ai-api'
import { hasRunningAnswers } from './ai-jobs'
import { createAiConnection } from './ai-connection'
import { getCrossrefProvider } from './adapters/crossref'
import { getPmcProvider } from './adapters/pmc'
import { getPubMedProvider } from './adapters/pubmed'
import { getUnpaywallProvider } from './adapters/unpaywall'
import { registerPdfInboxRoutes, type PdfInboxOptions } from './pdf-inbox'
import { createContact, registerContactRoutes } from './contact'
import { readerDataDirectory, type ReaderAppDatabase } from './database'
import { registerEvidenceRoutes } from './evidence-table'
import { registerLibraryRoutes } from './library-api'
import { registerLiteratureRoutes, type LiteratureOptions } from './literature-api'
import { registerManuscriptRoutes } from './manuscript-api'
import { registerManuscriptAssistRoutes } from './manuscript-assist'
import { registerManuscriptPlanRoutes } from './manuscript-plan'
import { registerNoteRoutes } from './notes-api'
import { registerOwnTextRoutes } from './own-text-api'
import { registerProjectRoutes } from './project-api'
import { registerProjectArticleRoutes } from './project-articles'
import { registerProjectExportRoutes, type ProjectExportOptions } from './project-export'
import { registerProjectReferenceRoutes } from './project-references'
import { registerStrongerEvidenceRoutes } from './stronger-evidence'
import { ReaderError } from './reader-error'
import { registerReferenceRoutes, type ReferencesOptions } from './reference-api'
import { spikeHighlights } from './schema'
import { registerSummaryRoutes } from './summary-api'
import { registerSynthesisRoutes } from './synthesis'
import { registerTrashRoutes } from './trash-api'
import { createStorageService, registerStorageRoutes, type StorageOptions } from './storage-api'
import { registerWordPreviewRoutes, type WordPreviewOptions } from './word-preview-api'

const fixturePath = new URL('../../tests/fixtures/cardiology.pdf', import.meta.url)
const highlightFields = {
  id: spikeHighlights.id,
  pageNumber: spikeHighlights.pageNumber,
  quote: spikeHighlights.quote,
  rects: spikeHighlights.rects,
}

export function createApp(db: ReaderAppDatabase, dataDirectory = readerDataDirectory(), settings?: AiOptions & LiteratureOptions & ReferencesOptions & ProjectExportOptions & StorageOptions & WordPreviewOptions & PdfInboxOptions) {
  const app = new Hono()
  const connection = createAiConnection(dataDirectory)
  const contact = createContact(dataDirectory)
  const options = {
    ...settings,
    getProvider: settings?.getProvider ?? connection.provider,
    getPubMed: settings?.getPubMed ?? (() => getPubMedProvider(contact.environment())),
    getPmc: settings?.getPmc ?? (() => getPmcProvider(contact.environment())),
    getUnpaywall: settings?.getUnpaywall ?? (() => getUnpaywallProvider(contact.environment())),
    getCrossref: settings?.getCrossref ?? (() => getCrossrefProvider(contact.environment())),
  }

  app.onError((error, context) => {
    if (error instanceof ReaderError) return context.json({ error: error.message, ...(error.code && { code: error.code }) }, error.status)
    if (error instanceof HTTPException && error.status < 500) return context.json({ error: 'Reader could not read this request.' }, error.status)
    console.error('Reader could not handle the request (' + error.name + ').')
    return context.json({ error: 'Reader could not handle the request.' }, 500)
  })

  app.use('/api/*', async (context, next) => {
    const origin = context.req.header('Origin')
    if (origin !== undefined && origin !== new URL(context.req.url).origin) {
      return context.json({ error: 'The request must come from Reader.' }, 403)
    }
    await next()
  })

  app.get('/api/health', (context) => context.json({ status: 'ok', busy: hasRunningAnswers() }))
  // The gateway answers this itself when people sign in.
  app.get('/api/account', (context) => context.json({ hosted: false }))

  app.get('/api/spike/fixture.pdf', async (context) =>
    context.body(await readFile(fixturePath), 200, { 'Content-Type': 'application/pdf' }),
  )

  app.get('/api/spike/highlights', (context) => {
    const highlights = db.select(highlightFields).from(spikeHighlights).orderBy(spikeHighlights.id).all()
    return context.json(highlights)
  })

  app.post(
    '/api/spike/highlights',
    bodyLimit({ maxSize: 128 * 1024 }),
    async (context) => {
      const contentType = context.req.header('Content-Type')?.split(';')[0]?.trim().toLowerCase()
      if (contentType !== 'application/json') {
        return context.json({ error: 'Expected highlight data in JSON.' }, 415)
      }

      const body: unknown = await context.req.json().catch(() => undefined)
      const parsed = highlightInputSchema.safeParse(body)
      if (!parsed.success) {
        return context.json({ error: 'The highlight text or position is invalid.' }, 400)
      }

      const now = new Date()
      const highlight = db
        .insert(spikeHighlights)
        .values({ ...parsed.data, id: ulid(), createdAt: now, updatedAt: now })
        .returning(highlightFields)
        .get()
      return context.json(highlight, 201)
    },
  )

  registerContactRoutes(app, contact)
  registerLibraryRoutes(app, db, dataDirectory)
  registerAiRoutes(app, db, connection, options)
  registerLiteratureRoutes(app, db, dataDirectory, options)
  registerReferenceRoutes(app, db, dataDirectory, options)
  registerProjectRoutes(app, db, options)
  registerManuscriptRoutes(app, db, options)
  registerManuscriptAssistRoutes(app, db, options)
  registerManuscriptPlanRoutes(app, db, options)
  registerSummaryRoutes(app, db, options)
  registerEvidenceRoutes(app, db, options)
  registerSynthesisRoutes(app, db, options)
  registerProjectArticleRoutes(app, db, dataDirectory, options)
  registerStrongerEvidenceRoutes(app, db, options)
  registerProjectExportRoutes(app, db, dataDirectory, options)
  registerProjectReferenceRoutes(app, db, options)
  registerWordPreviewRoutes(app, db, options)
  registerOwnTextRoutes(app, db, options)
  registerNoteRoutes(app, db)
  registerTrashRoutes(app, db, dataDirectory)
  registerPdfInboxRoutes(app, db, dataDirectory, options)
  registerStorageRoutes(app, options.storage ?? createStorageService(db.$client, dataDirectory))
  return app
}
