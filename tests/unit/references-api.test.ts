import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

import { paperSchema } from '../../src/shared/library'
import { zoteroCollectionsSchema, zoteroImportResultSchema, type ReferenceMetadata } from '../../src/shared/references'
import type { CrossrefProvider } from '../../src/server/adapters/crossref'
import type { PubMedProvider } from '../../src/server/adapters/pubmed'
import { ZoteroUnavailableError, type ZoteroProvider } from '../../src/server/adapters/zotero'
import { createApp } from '../../src/server/app'
import { openDatabase } from '../../src/server/database'

type TestApp = ReturnType<typeof createApp>
const origin = 'http://127.0.0.1'
const doi = '10.3389/fcvm.2024.1342379'
const pmid = '38682102'
const reference: ReferenceMetadata = {
  title: 'Cardiovascular cohort study', authors: ['Hu, Jiaman'], doi, pmid,
  pmcid: 'PMC11048043', journal: 'Frontiers in Cardiovascular Medicine', year: 2024,
  abstract: 'A locally mocked abstract.',
}
const blank = {
  authors: [],
  doi: null,
  pmid: null,
  pmcid: null,
  journal: null,
  abstract: null,
}

async function withDatabase(run: (database: ReturnType<typeof openDatabase>) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), 'reader-m4-'))
  const database = openDatabase(directory)
  try {
    await run(database)
  } finally {
    database.close()
    await rm(directory, { recursive: true, force: true })
  }
}

function request(app: TestApp, method: 'GET' | 'POST' | 'PATCH', path: string, value?: unknown) {
  return app.request(origin + path, {
    method,
    headers: { 'Content-Type': 'application/json', Origin: origin },
    body: value === undefined ? undefined : JSON.stringify(value),
  })
}

describe('M4 references API', () => {
  it('resolves normalized DOI and PMID aliases into one reference and preserves manual metadata', () => withDatabase(async ({ db, dataDirectory }) => {
    const byDoi = vi.fn<CrossrefProvider['byDoi']>(async () => ({ ...reference, pmid: null, pmcid: null, abstract: null }))
    const byPmid = vi.fn<PubMedProvider['byPmid']>(async () => ({ ...reference, pmid }))
    const app = createApp(db, dataDirectory, {
      getCrossref: () => ({ byDoi }),
      getPubMed: () => ({ byPmid, search: async () => [], page: async () => ({ total: 0, next: 0, records: [] }), similar: async () => [], count: async () => 0 }),
    })
    const path = '/api/references/resolve'
    const doiResult = await request(app, 'POST', path, { source: 'doi', identifier: 'https://doi.org/' + doi.toUpperCase() })
    expect(doiResult.status).toBe(201)
    const first = paperSchema.parse(await doiResult.json())
    expect(byDoi.mock.calls[0][0]).toBe(doi)

    const edited = await request(app, 'PATCH', '/api/references/' + first.id, { ...reference, title: 'Reviewed title', pmid: null, pmcid: null, abstract: null })
    expect(edited.status).toBe(200)
    const pmidResult = await request(app, 'POST', path, { source: 'pmid', identifier: 'https://pubmed.ncbi.nlm.nih.gov/' + pmid + '/' })
    expect(pmidResult.status).toBe(200)
    expect(byPmid.mock.calls[0][0]).toBe(pmid)
    const matched = paperSchema.parse(await pmidResult.json())
    expect(matched).toMatchObject({ id: first.id, title: 'Reviewed title', doi, pmid, abstract: reference.abstract })
    expect(await (await request(app, 'GET', '/api/papers')).json()).toEqual([matched])
  }))

  it('matches normalized titles and years without combining conflicting identifiers', () => withDatabase(async ({ db, dataDirectory }) => {
    const app = createApp(db, dataDirectory)
    const create = (metadata: ReferenceMetadata) => request(app, 'POST', '/api/references', metadata)
    const firstResponse = await create({ ...blank, title: 'A Rare–Cohort Study.', year: 2024, doi })
    expect(firstResponse.status).toBe(201)
    const first = paperSchema.parse(await firstResponse.json())
    const titleMatch = await create({ ...blank, title: 'a rare cohort study', year: 2024, pmid })
    expect(titleMatch.status).toBe(200)
    expect(paperSchema.parse(await titleMatch.json())).toMatchObject({ id: first.id, pmid })

    const otherDoi = '10.1000/different'
    const distinct = await create({ ...blank, title: 'A rare cohort study', year: 2024, doi: otherDoi })
    expect(distinct.status).toBe(201)
    const second = paperSchema.parse(await distinct.json())
    const conflict = await request(app, 'PATCH', '/api/references/' + second.id, {
      ...blank, title: 'A different title', year: 2024, doi,
    })
    expect(conflict.status).toBe(409)
    const unchanged = await request(app, 'GET', '/api/papers/' + second.id)
    expect(paperSchema.parse(await unchanged.json())).toMatchObject({ id: second.id, doi: otherDoi })

    const mixed = await create({ ...reference, doi: otherDoi, pmid })
    expect(mixed.status).toBe(200)
    expect(paperSchema.parse(await mixed.json())).toMatchObject({ id: second.id, pmid: null })
  }))

  it('serves stable keys and attachment headers through all three export formats', () => withDatabase(async ({ db, dataDirectory }) => {
    const app = createApp(db, dataDirectory)
    const created = await request(app, 'POST', '/api/references', reference)
    const paper = paperSchema.parse(await created.json())
    const bib = await request(app, 'GET', '/api/references/export?format=bibtex')
    expect(bib.headers.get('Content-Disposition')).toContain('reader-references.bib')
    const firstExport = await bib.text()
    const keyed = paperSchema.parse(await (await request(app, 'GET', '/api/papers/' + paper.id)).json())
    expect(keyed.citekey).toBeTruthy()
    expect(firstExport).toContain(keyed.citekey)

    const repeated = await request(app, 'GET', '/api/references/export?format=bibtex')
    expect(await repeated.text()).toBe(firstExport)
    const ris = await request(app, 'GET', '/api/references/export?format=ris')
    expect(ris.headers.get('Content-Disposition')).toContain('reader-references.ris')
    expect(await ris.text()).toMatch(/TY\s+-\s+/)
    const csl = await request(app, 'GET', '/api/references/export?format=csl-json')
    expect(csl.headers.get('Content-Disposition')).toContain('reader-references.json')
    expect(await csl.json()).toMatchObject([{ id: keyed.citekey, title: reference.title }])
  }))

  it('imports Zotero PDFs once and reuses item keys across repeated imports', () => withDatabase(async ({ db, dataDirectory }) => {
    const bytes = await readFile(new URL('../fixtures/cardiology.pdf', import.meta.url))
    const readAttachment = vi.fn(async () => bytes)
    const zotero: ZoteroProvider = {
      listCollections: async () => [{ key: 'CARDIO01', name: 'Cardiology', parentKey: null }],
      listCollectionItems: async () => [
        { key: 'ARTICLE1', metadata: reference, attachmentKey: 'PDFKEY01' },
        { key: 'UNDATED1', metadata: { ...blank, title: 'Undated paper without identifiers', year: null }, attachmentKey: null },
      ],
      readAttachment,
    }
    const app = createApp(db, dataDirectory, { getZotero: () => zotero })
    const collectionsResponse = await request(app, 'GET', '/api/references/zotero/collections')
    expect(zoteroCollectionsSchema.parse(await collectionsResponse.json())).toMatchObject({
      available: true, collections: [{ key: 'CARDIO01' }],
    })
    const importPath = '/api/references/zotero/import'
    const one = await request(app, 'POST', importPath, { collectionKey: 'CARDIO01' })
    expect(zoteroImportResultSchema.parse(await one.json())).toEqual({ imported: 2, matched: 0, pdfs: 1, skipped: 0 })
    const two = await request(app, 'POST', importPath, { collectionKey: 'CARDIO01' })
    expect(zoteroImportResultSchema.parse(await two.json())).toEqual({ imported: 0, matched: 2, pdfs: 0, skipped: 0 })
    expect(readAttachment).toHaveBeenCalledTimes(1)
    const papers = paperSchema.array().parse(await (await request(app, 'GET', '/api/papers')).json())
    expect(papers).toHaveLength(2)
    expect(papers.find((paper) => paper.doi === doi)).toMatchObject({ pageCount: 11, hasTextLayer: true })
  }))

  it('handles a disabled or offline Zotero without affecting the library', () => withDatabase(async ({ db, dataDirectory }) => {
    const disabled = createApp(db, dataDirectory, { getZotero: () => null })
    const collectionsPath = '/api/references/zotero/collections'
    const response = await request(disabled, 'GET', collectionsPath)
    expect(zoteroCollectionsSchema.parse(await response.json())).toMatchObject({ available: false, collections: [] })

    const offlineError = () => { throw new ZoteroUnavailableError() }
    const offline = createApp(db, dataDirectory, { getZotero: () => ({
      listCollections: async () => offlineError(),
      listCollectionItems: async () => offlineError(),
      readAttachment: async () => null,
    }) })
    expect(zoteroCollectionsSchema.parse(await (await request(offline, 'GET', collectionsPath)).json()))
      .toMatchObject({ available: false, collections: [] })
    expect((await request(offline, 'POST', '/api/references/zotero/import', { collectionKey: 'CARDIO01' })).status).toBe(503)
    expect(await (await request(offline, 'GET', '/api/papers')).json()).toEqual([])
  }))
})
