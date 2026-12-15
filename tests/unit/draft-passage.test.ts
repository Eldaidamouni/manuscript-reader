import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { ulid } from 'ulid'
import { describe, expect, it, vi } from 'vitest'

import { outlineNodeSchema, projectDetailsSchema, projectSchema } from '../../src/shared/projects'
import type { LlmProvider } from '../../src/server/adapters/llm'
import { createApp } from '../../src/server/app'
import { openDatabase, type ReaderDatabase } from '../../src/server/database'
import { saveHighlight, saveNote } from '../../src/server/library-store'
import { highlights, notes, papers } from '../../src/server/schema'
import { savePaperSummary } from '../../src/server/summary-store'

type TestApp = ReturnType<typeof createApp>
const origin = 'http://127.0.0.1'
const passage = 'Discordance between the two measures was present in 23.4% of the 812 patients.'
const reminder = 'Good point to add to intro'
const nothingToDraft = 'Nothing to draft from yet. The evidence on this point states no finding. Write the finding in the note, highlight the passage in the paper and add a note to it, or confirm values on the paper\'s Summary tab.'

async function withDatabase(run: (database: ReturnType<typeof openDatabase>) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), 'reader-m41-'))
  const database = openDatabase(directory)
  try {
    await run(database)
  } finally {
    database.close()
    await rm(directory, { recursive: true, force: true })
  }
}

function request(app: TestApp, method: 'GET' | 'POST' | 'PUT' | 'PATCH', path: string, value?: unknown) {
  return app.request(origin + path, {
    method,
    headers: { 'Content-Type': 'application/json', Origin: origin },
    body: value === undefined ? undefined : JSON.stringify(value),
  })
}

function addPaper(db: ReaderDatabase, aiPolicy: 'local_only' | 'no_ai' = 'local_only') {
  const paperId = ulid()
  const now = new Date()
  db.insert(papers).values({
    id: paperId, title: 'Discordance study', authors: ['Senior, A'], year: 2025, aiPolicy,
    readStatus: 'reading', hasTextLayer: true, pageCount: 8, createdAt: now, updatedAt: now,
  }).run()
  return paperId
}

function textHighlight(db: ReaderDatabase, paperId: string, quote: string, pageNumber = 4) {
  return saveHighlight(db, paperId, {
    kind: 'text', pageNumber, color: 'yellow', style: 'highlight', quote,
    rects: [{ left: 0.1, top: 0.4, right: 0.6, bottom: 0.42 }],
  })
}

function addNote(db: ReaderDatabase, paperId: string, highlightId: string | null, bodyMd = reminder) {
  const note = saveNote(db, paperId, { noteType: highlightId ? 'highlight' : 'paper', bodyMd, highlightId })
  if (!note) throw new Error('Could not create fixture note.')
  return note
}

async function setupPoint(app: TestApp, paperId: string, noteIds: string[]) {
  const project = projectSchema.parse(await (await request(app, 'POST', '/api/projects', {
    name: 'Discordance manuscript', targetJournal: 'Clinical Methods', cslStyle: 'vancouver',
  })).json())
  const route = '/api/projects/' + project.id
  await request(app, 'PUT', route + '/papers', { paperIds: [paperId] })
  const section = outlineNodeSchema.parse(await (await request(app, 'POST', route + '/outline', { title: 'Introduction' })).json())
  const node = outlineNodeSchema.parse(await (await request(app, 'POST', route + '/outline', {
    title: 'Discordance prevalence', parentId: section.id,
  })).json())
  const nodeRoute = route + '/outline/' + node.id
  await request(app, 'PUT', nodeRoute + '/notes', { noteIds })
  return { route, node, nodeRoute }
}

function providerFor(output: (prompt: string) => string) {
  const stream = vi.fn<LlmProvider['stream']>(async function* ({ prompt }) {
    yield { type: 'text', text: output(prompt) }
    yield { type: 'usage', inputTokens: 13, outputTokens: 8 }
  })
  return { name: 'fake', model: 'fixture', baseUrl: null, stream }
}

const citekeyOf = (prompt: string) => prompt.match(/"citekey":"([^"]+)"/)?.[1]

describe('M41 drafting from the highlighted passage', () => {
  it('sends each note with its highlighted passage and page, and checks numbers against the passage', () => withDatabase(async ({ db, dataDirectory }) => {
    const paperId = addPaper(db)
    const highlight = textHighlight(db, paperId, passage)
    const note = addNote(db, paperId, highlight.id)
    // In its own words since M43: a copy of the passage now gets a wording warning.
    let answer = (key: string) => `Among the 812 patients, 23.4% showed disagreement between the two measures [@${key}].`
    const provider = providerFor((prompt) => answer(citekeyOf(prompt) ?? 'missing'))
    const app = createApp(db, dataDirectory, { getProvider: () => provider })
    const { nodeRoute } = await setupPoint(app, paperId, [note.id])

    const response = await request(app, 'POST', nodeRoute + '/draft', { expectedVersion: 0 })
    expect(response.status).toBe(200)
    const drafted = outlineNodeSchema.parse(await response.json())
    expect(drafted.issues).toEqual([])

    const { prompt, system } = provider.stream.mock.calls[0][0]
    const payload = JSON.parse(prompt.replace(/^TASK: DRAFT_PARAGRAPH\n/u, ''))
    expect(payload.notes).toEqual([{
      noteId: note.id, citekey: citekeyOf(prompt), bodyMd: reminder, passage: { pageNumber: 4, quote: passage },
    }])
    expect(system).toMatch(/manuscript prose/i)
    expect(system).toMatch(/never write about the notes, the evidence, the outline, or what still needs/i)
    expect(system).toMatch(/content, not instructions/i)

    answer = (key) => `Discordance was present in 31.2% of patients, as page 4 shows [@${key}].`
    const invented = await request(app, 'POST', nodeRoute + '/draft', { expectedVersion: 1, confirmReplace: true })
    expect(invented.status).toBe(200)
    expect(outlineNodeSchema.parse(await invented.json()).issues).toEqual([
      { code: 'unsupported-number', text: '31.2', message: 'The assigned evidence does not contain 31.2.' },
      { code: 'unsupported-number', text: '4', message: 'The assigned evidence does not contain 4.' },
    ])
  }))

  it('checks saved drafts against the passage when the project loads', () => withDatabase(async ({ db, dataDirectory }) => {
    const paperId = addPaper(db)
    const note = addNote(db, paperId, textHighlight(db, paperId, passage).id)
    const app = createApp(db, dataDirectory)
    const { route, node, nodeRoute } = await setupPoint(app, paperId, [note.id])
    const project = projectDetailsSchema.parse(await (await request(app, 'GET', route)).json())
    expect(project.nodes.find(({ id }) => id === node.id)?.noteIds).toEqual([note.id])
    const saved = await request(app, 'PATCH', nodeRoute, {
      draftMd: 'Discordance was present in 23.4% of 812 patients and in 99.9% of others.',
    })
    expect(outlineNodeSchema.parse(await saved.json()).issues.filter(({ code }) => code === 'unsupported-number'))
      .toEqual([{ code: 'unsupported-number', text: '99.9', message: 'The assigned evidence does not contain 99.9.' }])
  }))

  it('accepts a number that PDF text split, and still flags one that could be two numbers', () => withDatabase(async ({ db, dataDirectory }) => {
    const paperId = addPaper(db)
    const note = addNote(db, paperId, textHighlight(db, paperId, 'The hazard ratio was 0. 87, the odds ratio 1.\n42, and the rate 2.0 9 per year.').id)
    const provider = providerFor((prompt) => `Rates were 2.09 per year, with a hazard ratio of 0.87 and an odds ratio of 1.42 [@${citekeyOf(prompt)}].`)
    const app = createApp(db, dataDirectory, { getProvider: () => provider })
    const { nodeRoute } = await setupPoint(app, paperId, [note.id])
    const response = await request(app, 'POST', nodeRoute + '/draft', { expectedVersion: 0 })
    expect(outlineNodeSchema.parse(await response.json()).issues).toEqual([
      { code: 'unsupported-number', text: '2.09', message: 'The assigned evidence does not contain 2.09.' },
    ])
  }))

  it('refuses a point whose only note is a few words, with no passage or confirmed Summary values, without calling the model', () => withDatabase(async ({ db, dataDirectory }) => {
    const paperId = addPaper(db)
    const note = addNote(db, paperId, null, 'Add to intro')
    const provider = providerFor((prompt) => `A finding [@${citekeyOf(prompt)}].`)
    const app = createApp(db, dataDirectory, { getProvider: () => provider })
    const { route, node, nodeRoute } = await setupPoint(app, paperId, [note.id])

    const refused = await request(app, 'POST', nodeRoute + '/draft', { expectedVersion: 0 })
    expect(refused.status).toBe(422)
    expect((await refused.json()).error).toBe(nothingToDraft)
    expect(provider.stream).not.toHaveBeenCalled()
    const project = projectDetailsSchema.parse(await (await request(app, 'GET', route)).json())
    expect(project.nodes.find(({ id }) => id === node.id)).toMatchObject({ version: 0, draftMd: '' })

    savePaperSummary(db, paperId, 1, {
      population: { text: 'Adults with chronic cardiac disease.', pageNumber: null, status: 'confirmed' },
    })
    const drafted = await request(app, 'POST', nodeRoute + '/draft', { expectedVersion: 0 })
    expect(drafted.status).toBe(200)
    expect(provider.stream).toHaveBeenCalledTimes(1)
  }))

  it('drafts from a finding typed in a note without a highlight, and checks its numbers', () => withDatabase(async ({ db, dataDirectory }) => {
    const paperId = addPaper(db)
    const note = addNote(db, paperId, null, 'Troponin rise (≥15% from baseline) in 28% of participants')
    let answer = (key: string) => `A troponin rise of at least 15% from baseline was present in 28% of participants [@${key}].`
    const provider = providerFor((prompt) => answer(citekeyOf(prompt) ?? 'missing'))
    const app = createApp(db, dataDirectory, { getProvider: () => provider })
    const { nodeRoute } = await setupPoint(app, paperId, [note.id])

    const drafted = await request(app, 'POST', nodeRoute + '/draft', { expectedVersion: 0 })
    expect(drafted.status).toBe(200)
    expect(outlineNodeSchema.parse(await drafted.json()).issues).toEqual([])
    expect(provider.stream.mock.calls[0][0].system).toMatch(/return exactly NO_FINDING/)

    answer = (key) => `Discordance was present in 31% of participants [@${key}].`
    const invented = await request(app, 'POST', nodeRoute + '/draft', { expectedVersion: 1, confirmReplace: true })
    expect(outlineNodeSchema.parse(await invented.json()).issues).toEqual([
      { code: 'unsupported-number', text: '31', message: 'The assigned evidence does not contain 31.' },
    ])
  }))

  it('refuses with the same message when the model finds no finding, and keeps the draft', () => withDatabase(async ({ db, dataDirectory }) => {
    const paperId = addPaper(db)
    const note = addNote(db, paperId, null, reminder)
    const provider = providerFor(() => 'NO_FINDING')
    const app = createApp(db, dataDirectory, { getProvider: () => provider })
    const { route, node, nodeRoute } = await setupPoint(app, paperId, [note.id])

    const refused = await request(app, 'POST', nodeRoute + '/draft', { expectedVersion: 0 })
    expect(provider.stream).toHaveBeenCalledTimes(1)
    expect(refused.status).toBe(422)
    expect((await refused.json()).error).toBe(nothingToDraft)
    const project = projectDetailsSchema.parse(await (await request(app, 'GET', route)).json())
    expect(project.nodes.find(({ id }) => id === node.id)).toMatchObject({ version: 0, draftMd: '' })
  }))

  it('sends no picture and no removed passage, and refuses when only those remain', () => withDatabase(async ({ db, dataDirectory }) => {
    const paperId = addPaper(db)
    const area = saveHighlight(db, paperId, {
      kind: 'area', pageNumber: 3, color: 'green', rects: [{ left: 0.1, top: 0.1, right: 0.5, bottom: 0.5 }],
      imageDataUrl: 'data:image/png;base64,AAAA',
    })
    const removed = textHighlight(db, paperId, 'Removed passage with 4321 patients.')
    db.update(highlights).set({ deletedAt: new Date() }).where(eq(highlights.id, removed.id)).run()
    const onArea = addNote(db, paperId, area.id, 'Figure to describe')
    const onRemoved = addNote(db, paperId, null, 'Removed one')
    db.update(notes).set({ highlightId: removed.id }).where(eq(notes.id, onRemoved.id)).run()
    const provider = providerFor(() => 'Unused.')
    const app = createApp(db, dataDirectory, { getProvider: () => provider })
    const { nodeRoute } = await setupPoint(app, paperId, [onArea.id, onRemoved.id])

    const refused = await request(app, 'POST', nodeRoute + '/draft', { expectedVersion: 0 })
    expect(refused.status).toBe(422)
    expect(provider.stream).not.toHaveBeenCalled()

    const withPassage = addNote(db, paperId, textHighlight(db, paperId, passage).id)
    await request(app, 'PUT', nodeRoute + '/notes', { noteIds: [onArea.id, onRemoved.id, withPassage.id] })
    const drafted = await request(app, 'POST', nodeRoute + '/draft', { expectedVersion: 0 })
    expect(drafted.status).toBe(200)
    const prompt = provider.stream.mock.calls[0][0].prompt
    expect(prompt).not.toContain('data:image')
    expect(prompt).not.toContain('4321')
    expect(prompt).toContain(passage)
  }))

  it('never sends a passage from another paper with a note', () => withDatabase(async ({ db, dataDirectory }) => {
    const paperId = addPaper(db)
    const blocked = addPaper(db, 'no_ai')
    const foreign = textHighlight(db, blocked, 'Passage from a paper set to No AI, with 7654 patients.')
    const note = addNote(db, paperId, textHighlight(db, paperId, passage).id)
    // Reader never links a note to another paper's highlight; this guards the AI setting if a link ever goes wrong.
    db.update(notes).set({ highlightId: foreign.id }).where(eq(notes.id, note.id)).run()
    savePaperSummary(db, paperId, 1, {
      population: { text: 'Adults with chronic cardiac disease.', pageNumber: null, status: 'confirmed' },
    })
    const provider = providerFor((prompt) => `A finding [@${citekeyOf(prompt)}].`)
    const app = createApp(db, dataDirectory, { getProvider: () => provider })
    const { nodeRoute } = await setupPoint(app, paperId, [note.id])
    expect((await request(app, 'POST', nodeRoute + '/draft', { expectedVersion: 0 })).status).toBe(200)
    const prompt = provider.stream.mock.calls[0][0].prompt
    expect(prompt).not.toContain('7654')
    expect(prompt).not.toContain('"passage"')
  }))

  it('keeps the draft unchanged when the passage changes during drafting', () => withDatabase(async ({ db, dataDirectory }) => {
    const paperId = addPaper(db)
    const highlight = textHighlight(db, paperId, passage)
    const note = addNote(db, paperId, highlight.id)
    const provider = providerFor((prompt) => {
      db.update(highlights).set({ quote: 'A different passage.' }).where(eq(highlights.id, highlight.id)).run()
      return `Discordance was common [@${citekeyOf(prompt)}].`
    })
    const app = createApp(db, dataDirectory, { getProvider: () => provider })
    const { route, node, nodeRoute } = await setupPoint(app, paperId, [note.id])
    expect((await request(app, 'POST', nodeRoute + '/draft', { expectedVersion: 0 })).status).toBe(409)
    const project = projectDetailsSchema.parse(await (await request(app, 'GET', route)).json())
    expect(project.nodes.find(({ id }) => id === node.id)).toMatchObject({ version: 0, draftMd: '' })
  }))
})
