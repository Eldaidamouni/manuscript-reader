import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'

import { paperSchema } from '../../src/shared/library'
import { filterNotes, noteEntrySchema, type NoteEntry } from '../../src/shared/notes'
import { createApp } from '../../src/server/app'
import { openDatabase } from '../../src/server/database'

const none = { q: '', paper: '', project: '', tag: '' }

it('matches every filter and every search word, in any part of a note', () => {
  const note = (id: string, changes: Partial<NoteEntry>): NoteEntry => ({
    id, paperId: null, highlightId: null, bodyMd: '', noteType: 'free', sectionHint: null, aiWritten: false, pageNumber: null,
    tags: [], updatedAt: '', quote: null, color: null, paper: null, projectIds: [], ...changes,
  })
  const notes = [
    note('a', { paperId: 'p', paper: { study: 'Hu et al. 2024', title: 'Orthostatic hypotension' }, projectIds: ['x'], bodyMd: 'Fine-Gray model', tags: ['Methods'] }),
    note('b', { quote: 'hazard ratio', bodyMd: 'Check this' }), note('c', { bodyMd: 'An idea', tags: ['later'] }),
  ]
  const ids = (filters: Partial<typeof none>) => filterNotes(notes, { ...none, ...filters }).map(({ id }) => id)
  expect(ids({})).toEqual(['a', 'b', 'c'])
  expect(ids({ q: 'hu  GRAY' })).toEqual(['a'])
  expect(ids({ q: 'hu hazard' })).toEqual([])
  expect(ids({ q: 'ratio' })).toEqual(['b'])
  expect(ids({ paper: 'none' })).toEqual(['b', 'c'])
  expect(ids({ paper: 'p', tag: 'methods' })).toEqual(['a'])
  expect(ids({ project: 'x', tag: 'later' })).toEqual([])
})

it('lists every visible note with its paper and projects, and hides those of deleted papers and projects', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'reader-m12-'))
  const database = openDatabase(directory)
  try {
    const app = createApp(database.db, directory)
    const origin = 'http://127.0.0.1'
    const call = async (method: string, path: string, body?: unknown) => app.request(origin + path, {
      method, headers: { 'Content-Type': 'application/json', Origin: origin }, body: body === undefined ? undefined : JSON.stringify(body),
    })
    const all = async () => noteEntrySchema.array().parse(await (await call('GET', '/api/notes/all')).json())
    const form = new FormData()
    form.set('file', new File([await readFile(new URL('../fixtures/cardiology.pdf', import.meta.url))], 'cardiology.pdf', { type: 'application/pdf' }))
    const paper = paperSchema.parse(await (await app.request(origin + '/api/papers/import', { method: 'POST', headers: { Origin: origin }, body: form })).json())
    await call('POST', `/api/papers/${paper.id}/notes`, { bodyMd: 'From the paper', noteType: 'paper' })
    const highlight = await (await call('POST', `/api/papers/${paper.id}/highlights`, {
      pageNumber: 1, kind: 'text', quote: 'a passage', color: 'pink', rects: [{ left: 0.1, top: 0.2, right: 0.3, bottom: 0.25 }],
    })).json() as { id: string }
    const marked = await (await call('POST', `/api/papers/${paper.id}/notes`, { bodyMd: 'On a passage', noteType: 'highlight', highlightId: highlight.id })).json() as { id: string }
    expect((await all()).find(({ id }) => id === marked.id)).toMatchObject({ quote: 'a passage', color: 'pink' })
    await call('DELETE', `/api/notes/${marked.id}`)
    // A note without a paper is also stored once, and comes back after a deletion.
    const loose = { id: '01JZZZZZZZZZZZZZZZZZZZZZZZ' }
    for (const bodyMd of ['Loose', 'Loose idea']) expect((await call('POST', '/api/notes', { ...loose, bodyMd, noteType: 'free' })).status).toBe(201)
    await call('DELETE', `/api/notes/${loose.id}`)
    expect((await call('POST', `/api/notes/${loose.id}/restore`)).status).toBe(200)
    const project = await (await call('POST', '/api/projects', { name: 'P', targetJournal: null, cslStyle: 'ama' })).json() as { id: string }
    await call('PUT', `/api/projects/${project.id}/papers`, { paperIds: [paper.id] })

    const listed = await all()
    expect(listed.map(({ bodyMd }) => bodyMd).sort()).toEqual(['From the paper', 'Loose idea'])
    expect(listed.find(({ paperId }) => paperId)).toMatchObject({ paper: { study: 'Hu et al. 2024', title: paper.title }, projectIds: [project.id] })
    const markdown = await (await call('GET', '/api/notes/all.md?paper=none')).text()
    expect(markdown).toContain('## Not attached to a paper')
    expect(markdown).not.toContain('From the paper')

    await call('DELETE', `/api/projects/${project.id}`)
    expect((await all()).every(({ projectIds }) => !projectIds.length)).toBe(true)
    await call('DELETE', `/api/papers/${paper.id}`)
    expect((await all()).map(({ id }) => id)).toEqual([loose.id])
    await call('DELETE', `/api/notes/${loose.id}`)
    expect(await all()).toEqual([])
  } finally {
    database.close()
    await rm(directory, { recursive: true, force: true })
  }
})
