import { eq } from 'drizzle-orm'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

import { aiUsageSchema } from '../../src/shared/ai'
import { deletedItemsSchema, libraryHighlightSchema, noteSchema, paperLookupSchema, paperSchema } from '../../src/shared/library'
import { outlineNodeSchema, projectDetailsSchema, projectSchema } from '../../src/shared/projects'
import type { ReferenceMetadata } from '../../src/shared/references'
import { CrossrefProviderError, type CrossrefProvider } from '../../src/server/adapters/crossref'
import { createApp } from '../../src/server/app'
import { openDatabase } from '../../src/server/database'
import { pdfPath } from '../../src/server/pdf'
import { aiMessages, aiOperations, aiThreads, pages, papers } from '../../src/server/schema'

const origin = 'http://127.0.0.1'
const missingId = '01J00000000000000000000000'
const sentence = 'Effect of orthostatic hypotension'

async function withApp(
  run: (library: ReturnType<typeof setup>) => Promise<void>,
  byDoi: CrossrefProvider['byDoi'] = async () => { throw new Error('Unexpected lookup.') },
) {
  const directory = await mkdtemp(join(tmpdir(), 'reader-m9-'))
  const database = openDatabase(directory)
  try {
    await run(setup(database, directory, byDoi))
  } finally {
    database.close()
    await rm(directory, { recursive: true, force: true })
  }
}

function setup({ db }: ReturnType<typeof openDatabase>, directory: string, byDoi: CrossrefProvider['byDoi']) {
  const app = createApp(db, directory, { getCrossref: () => ({ byDoi }) })
  const call = (method: string, path: string, body?: unknown) => app.request(origin + path, {
    method,
    headers: { 'Content-Type': 'application/json', Origin: origin },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  async function json<Value>(schema: { parse: (value: unknown) => Value }, method: string, path: string, body?: unknown) {
    const response = await call(method, path, body)
    expect(response.ok, `${method} ${path}: ${response.status}`).toBe(true)
    return schema.parse(await response.json())
  }
  async function importPdf(paperId?: string) {
    const form = new FormData()
    const bytes = await readFile(new URL('../fixtures/cardiology.pdf', import.meta.url))
    form.set('file', new File([bytes], 'cardiology.pdf', { type: 'application/pdf' }))
    if (paperId) form.set('paperId', paperId)
    return app.request(origin + '/api/papers/import', { method: 'POST', headers: { Origin: origin }, body: form })
  }
  const listed = (query = '') => json(paperSchema.array(), 'GET', '/api/papers' + query)
  return { db, directory, call, json, importPdf, listed }
}

const highlight = {
  pageNumber: 1, kind: 'text', quote: sentence, color: 'yellow',
  rects: [{ left: 0.1, top: 0.2, right: 0.3, bottom: 0.25 }],
}

describe('M9 deletion', () => {
  it('hides a deleted paper everywhere and restores it with its notes, highlights, and project place', () => withApp(async ({ call, json, importPdf, listed }) => {
    const paper = paperSchema.parse(await (await importPdf()).json())
    const api = `/api/papers/${paper.id}`
    const mark = await json(libraryHighlightSchema, 'POST', api + '/highlights', highlight)
    const note = await json(noteSchema, 'POST', api + '/notes', { highlightId: mark.id, bodyMd: 'Orthostatic finding', noteType: 'highlight', sectionHint: null })
    const project = await json(projectSchema, 'POST', '/api/projects', { name: 'Review', targetJournal: null, cslStyle: 'vancouver' })
    const projectApi = `/api/projects/${project.id}`
    await json(projectDetailsSchema, 'PUT', projectApi + '/papers', { paperIds: [paper.id] })
    const section = await json(outlineNodeSchema, 'POST', projectApi + '/outline', { parentId: null, title: 'Introduction' })
    const point = await json(outlineNodeSchema, 'POST', projectApi + '/outline', { parentId: section.id, title: 'Point' })
    await json(outlineNodeSchema, 'PUT', `${projectApi}/outline/${point.id}/notes`, { noteIds: [note.id] })

    expect((await call('DELETE', api)).status).toBe(204)
    expect((await call('DELETE', api)).status).toBe(404)
    for (const path of [api, api + '/pdf', api + '/notes', api + '/highlights']) expect((await call('GET', path)).status, path).toBe(404)
    expect(await listed()).toEqual([])
    expect(await listed('?q=orthostatic')).toEqual([])
    const deleted = await json(deletedItemsSchema, 'GET', '/api/deleted')
    expect(deleted.papers).toMatchObject([{ id: paper.id, notes: 1, highlights: 1 }])

    // Editing the project meanwhile must not drop the hidden paper or its assigned note.
    expect((await json(projectDetailsSchema, 'PUT', projectApi + '/papers', { paperIds: [] })).papers).toEqual([])
    expect((await json(outlineNodeSchema, 'PUT', `${projectApi}/outline/${point.id}/notes`, { noteIds: [] })).noteIds).toEqual([])

    await json(paperSchema, 'POST', `/api/deleted/papers/${paper.id}/restore`)
    expect((await call('POST', `/api/deleted/papers/${paper.id}/restore`)).status).toBe(404)
    expect((await listed('?q=orthostatic')).map(({ id }) => id)).toEqual([paper.id])
    expect(await json(noteSchema.array(), 'GET', api + '/notes')).toEqual([note])
    expect(await json(libraryHighlightSchema.array(), 'GET', api + '/highlights')).toEqual([mark])
    const restored = await json(projectDetailsSchema, 'GET', projectApi)
    expect(restored.papers.map(({ id }) => id)).toEqual([paper.id])
    expect(restored.nodes.find(({ id }) => id === point.id)?.noteIds).toEqual([note.id])
  }))

  it('deletes several papers together and restores only those', () => withApp(async ({ call, listed }) => {
    const add = async (title: string) => (await (await call('POST', '/api/references', { title, authors: [], journal: null, year: null, doi: null, pmid: null, pmcid: null, abstract: null })).json() as { id: string }).id
    const [one, two, three] = [await add('One'), await add('Two'), await add('Three')]
    await call('DELETE', `/api/papers/${three}`)
    const unknown = '01J00000000000000000000000'
    const removed = await (await call('POST', '/api/papers/delete', { paperIds: [one, two, two, three, unknown] })).json()
    expect(removed).toEqual({ paperIds: [one, two] })
    expect(await listed()).toHaveLength(0)
    expect(await (await call('POST', '/api/deleted/papers/restore', removed)).json()).toEqual({ paperIds: [one, two] })
    expect((await listed()).map(({ id }) => id).sort()).toEqual([one, two].sort())
    for (const body of [{ paperIds: [] }, { paperIds: ['x'] }, {}]) expect((await call('POST', '/api/papers/delete', body)).status).toBe(400)
  }))

  it('brings a deleted paper back when its file is imported again, but does not attach that file elsewhere', () => withApp(async ({ call, json, importPdf, listed }) => {
    const paper = paperSchema.parse(await (await importPdf()).json())
    await call('DELETE', `/api/papers/${paper.id}`)
    const other = await json({ parse: (value) => paperSchema.parse((value as { paper?: unknown }).paper ?? value) }, 'POST', '/api/references', {
      title: 'Another paper', authors: [], journal: null, year: null, doi: null, pmid: null, pmcid: null, abstract: null,
    })
    const refused = await importPdf(other.id)
    expect(refused.status).toBe(409)
    expect(await refused.text()).toContain('Recently deleted')

    const again = await importPdf()
    expect(again.status).toBe(200)
    expect(paperSchema.parse(await again.json()).id).toBe(paper.id)
    expect(await listed()).toHaveLength(2)
  }))

  it('brings a deleted paper back when its DOI is added again, without making a copy', () => withApp(async ({ call, json, importPdf, listed }) => {
    const paper = paperSchema.parse(await (await importPdf()).json())
    const note = await json(noteSchema, 'POST', `/api/papers/${paper.id}/notes`, { highlightId: null, bodyMd: 'Keep me', noteType: 'paper', sectionHint: null })
    await call('DELETE', `/api/papers/${paper.id}`)
    const added = await call('POST', '/api/references', {
      title: 'Typed differently', authors: [], journal: 'A journal', year: null, doi: paper.doi?.toUpperCase(), pmid: null, pmcid: null, abstract: null,
    })
    expect(added.ok).toBe(true)
    expect(await listed()).toMatchObject([{ id: paper.id, title: paper.title, journal: 'A journal' }])
    expect(await json(noteSchema.array(), 'GET', `/api/papers/${paper.id}/notes`)).toEqual([note])
    expect((await json(deletedItemsSchema, 'GET', '/api/deleted')).papers).toEqual([])
  }))

  it('deletes permanently only from Recently deleted, removing the PDF and keeping AI costs', () => withApp(async ({ db, directory, call, json, importPdf }) => {
    const paper = paperSchema.parse(await (await importPdf()).json())
    const file = pdfPath(directory, paper.fileSha256 ?? '')
    const now = new Date()
    const times = { createdAt: now, updatedAt: now }
    const [threadId, questionId, answerId] = ['1', '2', '3'].map((digit) => missingId.slice(0, -1) + digit)
    db.insert(aiThreads).values({ id: threadId, paperId: paper.id, ...times }).run()
    db.insert(aiMessages).values({ id: questionId, threadId, role: 'user', scope: 'paper', state: 'complete', content: 'Why?', conversationId: questionId, ...times }).run()
    db.insert(aiMessages).values({
      id: answerId, threadId, role: 'assistant', scope: 'paper', state: 'complete', content: 'Because.', questionId, conversationId: questionId, provider: 'anthropic',
      model: 'claude-opus-5-5', inputTokens: 1000, outputTokens: 50, costMicros: 5000, ...times,
    }).run()
    const before = await json(aiUsageSchema, 'GET', '/api/usage')
    expect(before.costMicros).toBe(5000)

    expect((await call('DELETE', `/api/deleted/papers/${paper.id}`)).status).toBe(404)
    expect(existsSync(file)).toBe(true)
    await call('DELETE', `/api/papers/${paper.id}`)
    expect((await call('DELETE', `/api/deleted/papers/${paper.id}`)).status).toBe(204)
    expect(existsSync(file)).toBe(false)
    expect(db.select().from(papers).all()).toEqual([])
    expect(db.select().from(pages).all()).toEqual([])
    expect(db.select().from(aiMessages).all()).toEqual([])
    expect(db.select().from(aiOperations).all()).toHaveLength(1)
    const after = await json(aiUsageSchema, 'GET', '/api/usage')
    for (const key of ['costMicros', 'inputTokens', 'outputTokens', 'requests', 'features', 'models'] as const) expect(after[key]).toEqual(before[key])
    expect((await importPdf()).status).toBe(201)
  }))

  it('deletes, restores, and permanently removes a project without touching its papers', () => withApp(async ({ call, json, importPdf, listed }) => {
    const paper = paperSchema.parse(await (await importPdf()).json())
    const project = await json(projectSchema, 'POST', '/api/projects', { name: 'Review', targetJournal: null, cslStyle: 'vancouver' })
    const api = `/api/projects/${project.id}`
    await json(projectDetailsSchema, 'PUT', api + '/papers', { paperIds: [paper.id] })
    expect((await call('DELETE', api)).status).toBe(204)
    for (const method of ['GET', 'DELETE']) expect((await call(method, api)).status).toBe(404)
    expect((await call('PATCH', api, { name: 'Changed' })).status).toBe(404)
    expect(await (await call('GET', '/api/projects')).json()).toEqual([])
    expect((await call('POST', `/api/deleted/projects/${project.id}/restore`)).status).toBe(204)
    expect(await json(projectDetailsSchema, 'GET', api)).toMatchObject({ name: 'Review', papers: [{ id: paper.id }] })
    await call('DELETE', api)
    expect((await call('DELETE', `/api/deleted/projects/${project.id}`)).status).toBe(204)
    expect((await call('POST', `/api/deleted/projects/${project.id}/restore`)).status).toBe(404)
    expect(await listed()).toHaveLength(1)
  }))
})

describe('M9 details from a DOI', () => {
  const found: ReferenceMetadata = {
    title: 'Effect of orthostatic hypotension on long-term prognosis of elderly patients with stable coronary artery disease: a retrospective cohort study.',
    authors: ['Crossref Author'], doi: '10.3389/fcvm.2024.1342379', pmid: null, pmcid: null,
    journal: 'Frontiers in Cardiovascular Medicine', year: 2024, abstract: null,
  }

  it('fills only blank details, then has nothing left to look up', async () => {
    const byDoi = vi.fn<CrossrefProvider['byDoi']>(async () => found)
    await withApp(async ({ db, json, importPdf }) => {
      const paper = paperSchema.parse(await (await importPdf()).json())
      db.update(papers).set({ authors: ['My Correction'], journal: null, year: null }).where(eq(papers.id, paper.id)).run()
      const path = `/api/papers/${paper.id}/lookup`
      const result = await json(paperLookupSchema, 'POST', path)
      expect(result).toMatchObject({ result: 'filled', paper: { title: paper.title, authors: ['My Correction'], journal: found.journal, year: 2024 } })
      expect((await json(paperLookupSchema, 'POST', path)).result).toBe('complete')
      // Only the DOI leaves the computer.
      expect(byDoi.mock.calls).toEqual([[paper.doi]])
    }, byDoi)
  })

  it('changes nothing when the DOI belongs to another title, is unknown, or Crossref is unreachable', async () => {
    const byDoi = vi.fn<CrossrefProvider['byDoi']>()
      .mockResolvedValueOnce({ ...found, title: 'High-density lipoproteins: an editorial comment' })
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new CrossrefProviderError())
    await withApp(async ({ db, call, json, importPdf }) => {
      const { id } = paperSchema.parse(await (await importPdf()).json())
      db.update(papers).set({ authors: [], journal: null, year: null }).where(eq(papers.id, id)).run()
      const path = `/api/papers/${id}/lookup`
      const before = await json(paperSchema, 'GET', `/api/papers/${id}`)
      expect(await json(paperLookupSchema, 'POST', path)).toMatchObject({ result: 'different', foundTitle: 'High-density lipoproteins: an editorial comment' })
      expect((await json(paperLookupSchema, 'POST', path)).result).toBe('not_found')
      expect((await call('POST', path)).status).toBe(502)
      expect(await json(paperSchema, 'GET', `/api/papers/${id}`)).toEqual(before)
      db.update(papers).set({ doi: null }).where(eq(papers.id, id)).run()
      expect((await json(paperLookupSchema, 'POST', path)).result).toBe('no_doi')
      expect((await call('POST', `/api/papers/${missingId}/lookup`)).status).toBe(404)
      expect(byDoi).toHaveBeenCalledTimes(3)
    }, byDoi)
  })
})

describe('M9 reading position and highlight colors', () => {
  it('gives marked text a style, keeps it through other changes, and never styles a figure', () => withApp(async ({ call, json, importPdf }) => {
    const { id } = paperSchema.parse(await (await importPdf()).json())
    const api = `/api/papers/${id}/highlights`
    expect(await json(libraryHighlightSchema, 'POST', api, highlight)).toMatchObject({ style: 'highlight' })
    const line = await json(libraryHighlightSchema, 'POST', api, { ...highlight, style: 'underline' })
    expect(await json(libraryHighlightSchema, 'PATCH', `${api}/${line.id}`, { color: 'pink' })).toEqual({ ...line, color: 'pink' })
    expect(await json(libraryHighlightSchema, 'PATCH', `${api}/${line.id}`, { style: 'strikethrough' })).toEqual({ ...line, color: 'pink', style: 'strikethrough' })
    expect((await call('PATCH', `${api}/${line.id}`, { style: 'bold' })).status).toBe(400)
    const figure = await json(libraryHighlightSchema, 'POST', api, { pageNumber: 1, kind: 'area', color: 'blue', rects: highlight.rects, imageDataUrl: 'data:image/png;base64,AAAA' })
    expect(await json(libraryHighlightSchema, 'PATCH', `${api}/${figure.id}`, { style: 'underline' })).toEqual(figure)
  }))

  it('saves bookmarks in page order without changing the library order', () => withApp(async ({ db, call, json, importPdf }) => {
    const { id, bookmarks } = paperSchema.parse(await (await importPdf()).json())
    expect(bookmarks).toEqual([])
    const updated = () => db.select({ updatedAt: papers.updatedAt }).from(papers).where(eq(papers.id, id)).get()
    const before = updated()
    const path = `/api/papers/${id}/bookmarks`
    const list = [{ pageNumber: 7, label: 'Table 4' }, { pageNumber: 2, label: '' }, { pageNumber: 7, label: 'Main table' }]
    expect((await call('PUT', path, { bookmarks: list })).status).toBe(200)
    expect((await json(paperSchema, 'GET', `/api/papers/${id}`)).bookmarks).toEqual([{ pageNumber: 2, label: '' }, { pageNumber: 7, label: 'Main table' }])
    expect(updated()).toEqual(before)
    expect((await call('PUT', path, { bookmarks: [{ pageNumber: 12, label: '' }] })).status).toBe(404)
    expect((await call('PUT', path, { bookmarks: [] })).status).toBe(200)
    expect((await json(paperSchema, 'GET', `/api/papers/${id}`)).bookmarks).toEqual([])
  }))

  it('remembers a position without changing the library order and rejects impossible ones', () => withApp(async ({ db, call, json, importPdf }) => {
    const { id } = paperSchema.parse(await (await importPdf()).json())
    const updated = () => db.select({ updatedAt: papers.updatedAt }).from(papers).where(eq(papers.id, id)).get()
    const before = updated()
    const path = `/api/papers/${id}/position`
    expect((await call('PUT', path, { position: 4.25 })).status).toBe(204)
    expect((await json(paperSchema, 'GET', `/api/papers/${id}`)).readingPosition).toBe(4.25)
    expect(updated()).toEqual(before)
    expect((await call('PUT', path, { position: 11.9 })).status).toBe(204)
    expect((await call('PUT', path, { position: 12 })).status).toBe(404)
    expect((await call('PUT', path, { position: 0 })).status).toBe(400)
    expect((await call('PUT', `/api/papers/${missingId}/position`, { position: 1 })).status).toBe(404)
  }))

  it('changes only the color of an existing highlight', () => withApp(async ({ call, json, importPdf }) => {
    const { id } = paperSchema.parse(await (await importPdf()).json())
    const api = `/api/papers/${id}/highlights`
    const mark = await json(libraryHighlightSchema, 'POST', api, highlight)
    expect(await json(libraryHighlightSchema, 'PATCH', `${api}/${mark.id}`, { color: 'green' })).toEqual({ ...mark, color: 'green' })
    expect((await call('PATCH', `${api}/${mark.id}`, { color: 'black' })).status).toBe(400)
    expect((await call('PATCH', `${api}/${mark.id}`, { color: 'blue', quote: 'x' })).status).toBe(400)
    await call('DELETE', `${api}/${mark.id}`)
    expect((await call('PATCH', `${api}/${mark.id}`, { color: 'blue' })).status).toBe(404)
  }))
})
