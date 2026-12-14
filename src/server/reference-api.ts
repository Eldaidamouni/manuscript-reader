import type { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { validator } from 'hono/validator'

import {
  referenceFormatSchema,
  referenceMetadataSchema,
  referenceResolveSchema,
  zoteroImportSchema,
  type ReferenceFormat,
} from '../shared/references'
import {
  CrossrefConfigurationError,
  CrossrefProviderError,
  getCrossrefProvider,
  type CrossrefProvider,
} from './adapters/crossref'
import {
  getPubMedProvider,
  PubMedConfigurationError,
  PubMedProviderError,
  type PubMedProvider,
} from './adapters/pubmed'
import { getZoteroProvider, ZoteroUnavailableError, type ZoteroProvider } from './adapters/zotero'
import type { ReaderDatabase } from './database'
import { isDoi, isPmid, normalizeDoi, normalizePmid } from './identifiers'
import { findPaper, findPaperByHash } from './library-store'
import { looksLikePdf, pdfSha256 } from './pdf'
import { importPaperPdf, maxPdfSize } from './pdf-library'
import { findProject, projectPaperIds } from './project-store'
import { ReaderError } from './reader-error'
import { assignCitekeys, renderReferences } from './reference-export'
import {
  canonicalReference, fillDetails, findLinkedZoteroPaper, findReferenceMatch, lacksDetails, sameTitle, updateReference, upsertReference,
} from './reference-store'

export type ReferencesOptions = {
  getPubMed?: () => PubMedProvider | null
  getCrossref?: () => CrossrefProvider | null
  getZotero?: () => ZoteroProvider | null
}

const metadataBodyLimit = 6_250_000
const unavailableZotero = 'Zotero’s local API is unavailable. Open Zotero and enable its local API.'
const disabledZotero = 'Zotero local import is disabled.'

const exportTypes: Record<ReferenceFormat, { extension: string; contentType: string }> = {
  bibtex: { extension: 'bib', contentType: 'application/x-bibtex; charset=UTF-8' },
  ris: { extension: 'ris', contentType: 'application/x-research-info-systems; charset=UTF-8' },
  'csl-json': { extension: 'json', contentType: 'application/json; charset=UTF-8' },
}

const metadataValidator = validator('json', (input, context) => {
  const parsed = referenceMetadataSchema.safeParse(input)
  return parsed.success ? parsed.data : context.json({ error: 'Enter valid reference metadata.' }, 400)
})

export function registerReferenceRoutes(
  app: Hono,
  db: ReaderDatabase,
  dataDirectory: string,
  {
    getPubMed = getPubMedProvider,
    getCrossref = getCrossrefProvider,
    getZotero = getZoteroProvider,
  }: ReferencesOptions = {},
) {
  app.post('/api/references', bodyLimit({ maxSize: metadataBodyLimit }), metadataValidator, (context) => {
    const { paper, created } = upsertReference(db, context.req.valid('json'))
    return context.json(paper, created ? 201 : 200)
  })

  app.patch('/api/references/:id', bodyLimit({ maxSize: metadataBodyLimit }), metadataValidator, (context) => {
    const paper = updateReference(db, context.req.param('id'), context.req.valid('json'))
    return paper ? context.json(paper) : context.notFound()
  })

  app.post(
    '/api/references/resolve',
    bodyLimit({ maxSize: 5000 }),
    validator('json', (value, context) => {
      const parsed = referenceResolveSchema.safeParse(value)
      return parsed.success ? parsed.data : context.json({ error: 'Choose DOI or PMID and enter its identifier.' }, 400)
    }),
    async (context) => {
      const { source, identifier } = context.req.valid('json')
      const signal = context.req.raw.signal
      try {
        if (source === 'doi') {
          const doi = normalizeDoi(identifier)
          if (!isDoi(doi)) throw new ReaderError(400, 'Enter a valid DOI.')

          const crossref = getCrossref()
          if (!crossref) throw new ReaderError(503, 'Crossref lookup is unavailable.')
          const metadata = await crossref.byDoi(doi, signal)
          if (!metadata) throw new ReaderError(404, 'Crossref did not find that DOI.')
          if (metadata.doi && normalizeDoi(metadata.doi) !== doi) {
            throw new ReaderError(502, 'Crossref returned a different DOI.')
          }
          const { paper, created } = upsertReference(db, { ...metadata, doi })
          return context.json(paper, created ? 201 : 200)
        }

        const pmid = normalizePmid(identifier)
        if (!isPmid(pmid)) throw new ReaderError(400, 'Enter a valid PMID.')
        const pubMed = getPubMed()
        if (!pubMed) throw new ReaderError(503, 'Add your email for PubMed in Settings first.')
        const metadata = await pubMed.byPmid(pmid, signal)
        if (!metadata) throw new ReaderError(404, 'PubMed did not find that PMID.')
        if (normalizePmid(metadata.pmid) !== pmid) throw new ReaderError(502, 'PubMed returned a different PMID.')
        const { paper, created } = upsertReference(db, { ...metadata, pmid })
        return context.json(paper, created ? 201 : 200)
      } catch (error) {
        if (error instanceof CrossrefConfigurationError || error instanceof PubMedConfigurationError) {
          throw new ReaderError(503, error.message)
        }
        if (error instanceof CrossrefProviderError || error instanceof PubMedProviderError) {
          throw new ReaderError(502, error.message)
        }
        throw error
      }
    },
  )

  app.post('/api/papers/:id/lookup', async (context) => {
    const paper = findPaper(db, context.req.param('id'))
    if (!paper) return context.notFound()
    if (!paper.doi) return context.json({ result: 'no_doi', paper, foundTitle: null })
    if (!lacksDetails(paper)) return context.json({ result: 'complete', paper, foundTitle: null })
    try {
      const found = await getCrossref()?.byDoi(normalizeDoi(paper.doi))
      if (!found) return context.json({ result: 'not_found', paper, foundTitle: null })
      // A PDF can print the DOI of an editorial or correction, so the titles must agree.
      if (!sameTitle(paper.title, found.title)) return context.json({ result: 'different', paper, foundTitle: found.title })
      const filled = fillDetails(db, paper.id, found)
      return filled ? context.json({ result: 'filled', paper: filled, foundTitle: found.title }) : context.notFound()
    } catch (error) {
      if (error instanceof CrossrefConfigurationError) throw new ReaderError(503, error.message)
      if (error instanceof CrossrefProviderError) throw new ReaderError(502, 'Reader could not reach Crossref. Check your connection and try again.')
      throw error
    }
  })

  app.get('/api/references/export', (context) => {
    const format = referenceFormatSchema.safeParse(context.req.query('format'))
    if (!format.success) return context.json({ error: 'Choose BibTeX, RIS, or CSL-JSON.' }, 400)

    const { contentType, extension } = exportTypes[format.data]
    const projectId = context.req.query('projectId')
    if (projectId && !findProject(db, projectId)) return context.notFound()
    const contents = renderReferences(assignCitekeys(db, projectId ? projectPaperIds(db, projectId) : undefined), format.data)
    return context.text(contents, 200, {
      'Content-Type': contentType,
      'Content-Disposition': 'attachment; filename="reader-references.' + extension + '"',
    })
  })

  app.get('/api/references/zotero/collections', async (context) => {
    try {
      const zotero = getZotero()
      if (!zotero) return context.json({ available: false, collections: [], message: disabledZotero })
      const collections = await zotero.listCollections(context.req.raw.signal)
      return context.json({ available: true, collections })
    } catch (error) {
      if (!(error instanceof ZoteroUnavailableError)) throw error
      return context.json({ available: false, collections: [], message: unavailableZotero })
    }
  })

  app.post(
    '/api/references/zotero/import',
    bodyLimit({ maxSize: 1024 }),
    validator('json', (value, context) => {
      const parsed = zoteroImportSchema.safeParse(value)
      return parsed.success ? parsed.data : context.json({ error: 'Choose a Zotero collection.' }, 400)
    }),
    async (context) => {
      const { collectionKey } = context.req.valid('json')
      const signal = context.req.raw.signal
      const counts = { imported: 0, matched: 0, pdfs: 0, skipped: 0 }
      try {
        const zotero = getZotero()
        if (!zotero) throw new ReaderError(503, disabledZotero)
        const items = await zotero.listCollectionItems(collectionKey, signal)
        for (const item of items) {
          if (signal.aborted) break
          const parsed = referenceMetadataSchema.safeParse(item.metadata)
          if (!parsed.success) {
            counts.skipped += 1
            continue
          }

          let metadata
          try {
            metadata = canonicalReference(parsed.data)
          } catch (error) {
            if (!(error instanceof ReaderError)) throw error
            counts.skipped += 1
            continue
          }
          const existing = findLinkedZoteroPaper(db, item.key) ?? findReferenceMatch(db, metadata)
          let bytes: Buffer | undefined
          if (!existing?.fileSha256 && item.attachmentKey) {
            const downloaded = await zotero.readAttachment(item.attachmentKey, signal).catch(() => null)
            if (downloaded && downloaded.byteLength <= maxPdfSize) {
              const candidate = Buffer.from(downloaded)
              if (looksLikePdf(candidate)) bytes = candidate
            }
          }

          const fallback = bytes ? findPaperByHash(db, pdfSha256(bytes)) : undefined
          const { paper, created } = upsertReference(db, metadata, { zoteroItemKey: item.key, fallbackPaperId: fallback?.id })
          if (created) counts.imported += 1
          else counts.matched += 1

          if (bytes && !paper.fileSha256) {
            try {
              const attached = await importPaperPdf(
                db, dataDirectory, bytes, paper.title + '.pdf', { paperId: paper.id },
              )
              if (attached.fileAdded) counts.pdfs += 1
            } catch (error) {
              if (!(error instanceof ReaderError)) throw error
              // Keep the reference even when Zotero's attached file cannot be imported.
            }
          }
        }
        return context.json(counts)
      } catch (error) {
        if (error instanceof ZoteroUnavailableError) throw new ReaderError(503, unavailableZotero)
        throw error
      }
    },
  )
}
