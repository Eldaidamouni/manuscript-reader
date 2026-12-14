import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { libraryHighlightSchema, noteSchema, paperSchema } from '../../src/shared/library'
import { createApp } from '../../src/server/app'
import { openDatabase } from '../../src/server/database'

type TestApp = ReturnType<typeof createApp>
const origin = 'http://127.0.0.1'
const rectangle = { left: 0.1, top: 0.2, right: 0.3, bottom: 0.25 }
const textHighlight = {
  pageNumber: 1,
  kind: 'text',
  quote: 'stable coronary artery disease',
  color: 'yellow',
  rects: [rectangle],
}

async function importFixture(app: TestApp, filename: string, requestOrigin = origin) {
  const bytes = await readFile(new URL('../fixtures/' + filename, import.meta.url))
  const form = new FormData()
  form.set('file', new File([bytes], filename, { type: 'application/pdf' }))
  form.set('aiPolicy', 'local_only')
  return app.request(origin + '/api/papers/import', {
    method: 'POST',
    headers: { Origin: requestOrigin },
    body: form,
  })
}

function jsonRequest(app: TestApp, method: string, path: string, body: unknown) {
  return app.request(origin + path, {
    method,
    headers: { 'Content-Type': 'application/json', Origin: origin },
    body: JSON.stringify(body),
  })
}

async function withDatabase(run: (app: TestApp, directory: string, restart: () => TestApp) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), 'reader-m1-'))
  let database = openDatabase(directory)
  const restart = () => {
    database.close()
    database = openDatabase(directory)
    return createApp(database.db, directory)
  }
  try {
    await run(createApp(database.db, directory), directory, restart)
  } finally {
    database.close()
    await rm(directory, { recursive: true, force: true })
  }
}

describe('M1 local library', () => {
  it('deduplicates concurrent PDF imports and indexes page text', () => withDatabase(async (app, directory) => {
    const responses = await Promise.all([
      importFixture(app, 'cardiology.pdf'), importFixture(app, 'cardiology.pdf'),
    ])
    expect(responses.map((response) => response.status).sort()).toEqual([200, 201])
    const imported = await Promise.all(responses.map(async (response) => paperSchema.parse(await response.json())))
    const [paper] = imported
    expect(imported[1]).toEqual(paper)
    expect(paper).toMatchObject({
      doi: '10.3389/fcvm.2024.1342379', hasTextLayer: true, pageCount: 11,
      year: 2024, readStatus: 'queued',
    })
    expect(paper.authors.slice(0, 2)).toEqual(['Jiaman Hu', 'Jianing Chi'])
    expect(await readdir(join(directory, 'pdfs'))).toEqual([paper.fileSha256 + '.pdf'])
    const pdf = await app.request(origin + '/api/papers/' + paper.id + '/pdf', {
      headers: { Range: 'bytes=0-4' },
    })
    expect(pdf.status).toBe(206)
    expect(await pdf.text()).toBe('%PDF-')

    const search = await app.request(origin + '/api/papers?q=kaplan')
    expect(await search.json()).toEqual([paper])

    const patch = await jsonRequest(app, 'PATCH', '/api/papers/' + paper.id, {
      readStatus: 'reading', tags: ['Cohort', 'cohort'],
    })
    expect(await patch.json()).toMatchObject({ readStatus: 'reading', tags: ['Cohort'] })
    const filtered = await app.request(origin + '/api/papers?status=reading&tag=COHORT&year=2024')
    expect(await filtered.json()).toMatchObject([{ id: paper.id }])
  }))

  it('loads linked notes and highlights after restart and keeps the FTS index current', () => withDatabase(async (app, _, restart) => {
    const imported = await importFixture(app, 'cardiology.pdf')
    const paper = paperSchema.parse(await imported.json())
    const base = '/api/papers/' + paper.id
    const highlightResponse = await jsonRequest(app, 'POST', base + '/highlights', textHighlight)
    expect(highlightResponse.status).toBe(201)
    const highlight = libraryHighlightSchema.parse(await highlightResponse.json())
    const linkedResponse = await jsonRequest(app, 'POST', base + '/notes', {
      highlightId: highlight.id, noteType: 'claim', bodyMd: 'Independent comment with zephyrlibrary.',
      sectionHint: 'methods',
    })
    expect(linkedResponse.status).toBe(201)
    const note = noteSchema.parse(await linkedResponse.json())
    expect(note.pageNumber).toBe(1)

    app = restart()
    expect(await (await app.request(origin + base + '/highlights')).json()).toEqual([highlight])
    expect(await (await app.request(origin + base + '/notes')).json()).toEqual([note])
    expect(await (await app.request(origin + '/api/papers?q=zephyrlibrary')).json()).toEqual([paper])
    const markdown = await app.request(origin + base + '/notes.md')
    expect(markdown.headers.get('Content-Type')).toMatch(/text\/markdown/)
    expect(await markdown.text()).toContain('Independent comment with zephyrlibrary.')

    const patched = await jsonRequest(app, 'PATCH', '/api/notes/' + note.id, { bodyMd: 'Replacement windmillnote.' })
    expect(patched.status).toBe(200)
    expect(await (await app.request(origin + '/api/papers?q=zephyrlibrary')).json()).toEqual([])
    expect(await (await app.request(origin + '/api/papers?q=windmillnote')).json()).toEqual([paper])

    const highlightPath = origin + base + '/highlights/' + highlight.id
    const deleted = await app.request(highlightPath, { method: 'DELETE' })
    expect(deleted.status).toBe(200)
    const removed = await deleted.json() as { noteIds: string[] }
    expect(removed.noteIds.length).toBeGreaterThan(0)
    const restore = () => app.request(highlightPath + '/restore', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(removed),
    })
    expect((await restore()).status).toBe(204)
    expect((await restore()).status).toBe(404)
    expect((await app.request(highlightPath, { method: 'DELETE' })).status).toBe(200)
    expect(await (await app.request(origin + base + '/notes')).json()).toMatchObject([
      { id: note.id, highlightId: null, pageNumber: 1 },
    ])
  }))

  it('stores a note once when it is sent twice, and restores a deleted note', () => withDatabase(async (app) => {
    const paper = paperSchema.parse(await (await importFixture(app, 'cardiology.pdf')).json())
    const other = paperSchema.parse(await (await importFixture(app, 'scanned.pdf')).json())
    const base = '/api/papers/' + paper.id
    const highlight = libraryHighlightSchema.parse(await (await jsonRequest(app, 'POST', base + '/highlights', textHighlight)).json())
    const listed = async () => noteSchema.array().parse(await (await app.request(origin + base + '/notes')).json())
    const id = '01JZZZZZZZZZZZZZZZZZZZZZZZ'
    const note = { id, noteType: 'highlight', highlightId: highlight.id, bodyMd: 'First words', tags: ['one'] }

    expect((await jsonRequest(app, 'POST', base + '/notes', note)).status).toBe(201)
    const again = await jsonRequest(app, 'POST', base + '/notes', { ...note, bodyMd: 'First words and more', tags: ['two'] })
    expect(again.status).toBe(201)
    expect(await listed()).toMatchObject([{ id, highlightId: highlight.id, pageNumber: 1, bodyMd: 'First words and more', tags: ['two'] }])
    // An id never moves a note to another paper, and an update cannot change it.
    expect((await jsonRequest(app, 'POST', '/api/papers/' + other.id + '/notes', { id, noteType: 'paper', bodyMd: 'Elsewhere' })).status).toBe(409)
    expect((await jsonRequest(app, 'POST', '/api/notes', { id, noteType: 'free', bodyMd: 'Elsewhere' })).status).toBe(409)
    expect((await jsonRequest(app, 'PATCH', '/api/notes/' + id, { id: '01JZZZZZZZZZZZZZZZZZZZZZZY' })).status).toBe(400)
    expect((await jsonRequest(app, 'POST', base + '/notes', { ...note, id: 'short' })).status).toBe(400)

    const restore = () => jsonRequest(app, 'POST', '/api/notes/' + id + '/restore', {})
    expect((await restore()).status).toBe(404)
    expect((await app.request(origin + '/api/notes/' + id, { method: 'DELETE' })).status).toBe(204)
    expect((await jsonRequest(app, 'POST', base + '/notes', note)).status).toBe(409)
    expect(await (await restore()).json()).toMatchObject({ id, highlightId: highlight.id, bodyMd: 'First words and more', tags: ['two'] })
    const found = await app.request(origin + '/api/papers?q=words')
    expect(paperSchema.array().parse(await found.json()).map((item) => item.id)).toEqual([paper.id])

    // A highlight that was removed in the meantime does not come back with the note.
    await app.request(origin + '/api/notes/' + id, { method: 'DELETE' })
    await app.request(origin + base + '/highlights/' + highlight.id, { method: 'DELETE' })
    expect((await restore()).status).toBe(200)
    expect(await listed()).toMatchObject([{ id, highlightId: null, pageNumber: 1 }])
  }))

  it('attaches a note to a paper, moves it, and detaches it, unless it is about a passage', () => withDatabase(async (app) => {
    const paper = paperSchema.parse(await (await importFixture(app, 'cardiology.pdf')).json())
    const other = paperSchema.parse(await (await importFixture(app, 'scanned.pdf')).json())
    const listed = async (id: string) => noteSchema.array().parse(await (await app.request(origin + '/api/papers/' + id + '/notes')).json())
    const loose = noteSchema.parse(await (await jsonRequest(app, 'POST', '/api/notes', { noteType: 'free', bodyMd: 'A loose vermilion idea', tags: ['x'] })).json())
    const move = (id: string, paperId: string | null, more = {}) => jsonRequest(app, 'PATCH', '/api/notes/' + id, { paperId, ...more })

    expect(await (await move(loose.id, paper.id, { noteType: 'paper' })).json()).toMatchObject({ paperId: paper.id, noteType: 'paper', tags: ['x'] })
    expect((await listed(paper.id)).map(({ id }) => id)).toEqual([loose.id])
    const found = paperSchema.array().parse(await (await app.request(origin + '/api/papers?q=vermilion')).json())
    expect(found.map(({ id }) => id)).toEqual([paper.id])
    expect((await move(loose.id, other.id)).status).toBe(200)
    expect(await listed(paper.id)).toEqual([])
    expect(await (await move(loose.id, null)).json()).toMatchObject({ paperId: null })
    expect((await move(loose.id, '01JZZZZZZZZZZZZZZZZZZZZZZZ')).status).toBe(400)
    await app.request(origin + '/api/papers/' + other.id, { method: 'DELETE', headers: { Origin: origin } })
    expect((await move(loose.id, other.id)).status).toBe(400)

    // A note about a passage stays with it. The page of a removed highlight does not follow the note.
    const base = '/api/papers/' + paper.id
    const highlight = libraryHighlightSchema.parse(await (await jsonRequest(app, 'POST', base + '/highlights', textHighlight)).json())
    const marked = noteSchema.parse(await (await jsonRequest(app, 'POST', base + '/notes', { noteType: 'highlight', highlightId: highlight.id, bodyMd: 'On it' })).json())
    expect((await move(marked.id, null)).status).toBe(400)
    expect((await move(marked.id, paper.id, { bodyMd: 'Still on it' })).status).toBe(200)
    await app.request(origin + base + '/highlights/' + highlight.id, { method: 'DELETE' })
    expect(await (await move(marked.id, paper.id)).json()).toMatchObject({ pageNumber: 1, bodyMd: 'Still on it' })
    expect(await (await move(marked.id, null)).json()).toMatchObject({ paperId: null, pageNumber: null })
  }))

  it('permits area but not text highlights on a scan and searches standalone notes', () => withDatabase(async (app) => {
    const blocked = await importFixture(app, 'scanned.pdf', 'https://outside.invalid')
    expect(blocked.status).toBe(403)
    expect(await (await app.request(origin + '/api/papers')).json()).toEqual([])

    const imported = await importFixture(app, 'scanned.pdf')
    expect(imported.status).toBe(201)
    const paper = paperSchema.parse(await imported.json())
    expect(paper).toMatchObject({ hasTextLayer: false, pageCount: 1 })
    const base = '/api/papers/' + paper.id + '/highlights'
    expect((await jsonRequest(app, 'POST', base, textHighlight)).status).toBe(400)

    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jP0sAAAAASUVORK5CYII='
    const area = await jsonRequest(app, 'POST', base, {
      pageNumber: 1, color: 'green', kind: 'area', rects: [rectangle], imageDataUrl: png,
    })
    expect(area.status).toBe(201)
    expect(libraryHighlightSchema.parse(await area.json())).toMatchObject({ kind: 'area', imageDataUrl: png })

    const standalone = await jsonRequest(app, 'POST', '/api/notes', {
      bodyMd: 'An independent orchidshelf note.', noteType: 'free',
    })
    expect(standalone.status).toBe(201)
    const note = noteSchema.parse(await standalone.json())
    expect(await (await app.request(origin + '/api/notes?q=orchidshelf')).json()).toEqual([note])
    expect(await (await app.request(origin + '/api/papers?q=orchidshelf')).json()).toEqual([])

    const notePath = '/api/notes/' + note.id
    const tagged = await jsonRequest(app, 'PATCH', notePath, { tags: ['Reading', 'reading'] })
    expect(noteSchema.parse(await tagged.json()).tags).toEqual(['Reading'])
    const edited = await jsonRequest(app, 'PATCH', notePath, { bodyMd: 'An updated standalone note.' })
    expect(noteSchema.parse(await edited.json()).tags).toEqual(['Reading'])
    const exported = await app.request(origin + '/api/notes.md')
    expect(exported.headers.get('content-disposition')).toContain('standalone-notes.md')
    expect(await exported.text()).toContain('Tags Reading')
    const cleared = await jsonRequest(app, 'PATCH', notePath, { tags: [] })
    expect(noteSchema.parse(await cleared.json()).tags).toEqual([])
  }))
})
