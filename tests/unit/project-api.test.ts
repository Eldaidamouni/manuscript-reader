import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ulid } from 'ulid'
import { describe, expect, it, vi } from 'vitest'

import {
  draftVersionSchema,
  outlineNodeSchema,
  placementSchema,
  projectAnswerSchema,
  projectDetailsSchema,
  projectSchema,
} from '../../src/shared/projects'
import type { AiPolicy } from '../../src/shared/library'
import type { LlmProvider } from '../../src/server/adapters/llm'
import { createApp } from '../../src/server/app'
import { openDatabase, type ReaderDatabase } from '../../src/server/database'
import { saveHighlight, saveNote, updateNote } from '../../src/server/library-store'
import { pages, papers } from '../../src/server/schema'
import { savePaperSummary, saveSummarySuggestions } from '../../src/server/summary-store'

type TestApp = ReturnType<typeof createApp>
const origin = 'http://127.0.0.1'
const privateFullText = 'Full PDF text must never leave the project API.'

async function withDatabase(run: (database: ReturnType<typeof openDatabase>) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), 'reader-m5-'))
  const database = openDatabase(directory)
  try {
    await run(database)
  } finally {
    database.close()
    await rm(directory, { recursive: true, force: true })
  }
}

function request(app: TestApp, method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', path: string, value?: unknown) {
  return app.request(origin + path, {
    method,
    headers: { 'Content-Type': 'application/json', Origin: origin },
    body: value === undefined ? undefined : JSON.stringify(value),
  })
}

function addPaper(db: ReaderDatabase, title: string, aiPolicy: AiPolicy = 'local_only', passage?: string) {
  const paperId = ulid()
  const now = new Date()
  db.insert(papers).values({
    id: paperId, title, authors: ['Senior, A'], year: 2025, abstract: 'A public project abstract.',
    aiPolicy, readStatus: 'reading', hasTextLayer: true, pageCount: 1, createdAt: now, updatedAt: now,
  }).run()
  db.insert(pages).values({
    id: ulid(), paperId, pageNumber: 1, text: privateFullText, createdAt: now, updatedAt: now,
  }).run()
  // Since M41 a draft needs a highlighted passage or a confirmed summary field, not a note's text alone.
  const highlightId = passage ? saveHighlight(db, paperId, {
    kind: 'text', pageNumber: 1, color: 'yellow', style: 'highlight', quote: passage,
    rects: [{ left: 0.1, top: 0.1, right: 0.5, bottom: 0.12 }],
  }).id : null
  const note = saveNote(db, paperId, { noteType: passage ? 'highlight' : 'paper', bodyMd: title + ' enrolled 82 participants.', highlightId })
  if (!note) throw new Error('Could not create fixture note.')
  return { paperId, note }
}

async function setupProject(app: TestApp, paperIds: string[]) {
  const project = projectSchema.parse(await (await request(app, 'POST', '/api/projects', {
    name: 'Cardiology manuscript', targetJournal: 'Clinical Methods', cslStyle: 'vancouver',
  })).json())
  const route = '/api/projects/' + project.id
  await request(app, 'PUT', route + '/papers', { paperIds })
  const section = outlineNodeSchema.parse(await (await request(app, 'POST', route + '/outline', { title: 'Results' })).json())
  const node = outlineNodeSchema.parse(await (await request(app, 'POST', route + '/outline', {
    title: 'Primary outcome', parentId: section.id,
  })).json())
  return { project, route, section, node, nodeRoute: route + '/outline/' + node.id }
}

function providerFor(output: (prompt: string) => string) {
  const stream = vi.fn<LlmProvider['stream']>(async function* ({ prompt }) {
    yield { type: 'text', text: output(prompt) }
    yield { type: 'usage', inputTokens: 13, outputTokens: 8 }
  })
  return { name: 'fake', model: 'fixture', baseUrl: null, stream }
}

describe('M5 project API', () => {
  it('keeps project metadata, outline order, note assignments, and exports scoped to project membership', () => withDatabase(async ({ db, dataDirectory }) => {
    const included = addPaper(db, 'Member paper')
    const outside = addPaper(db, 'Outside paper')
    const app = createApp(db, dataDirectory)
    const { project, route, section, nodeRoute, node } = await setupProject(app, [included.paperId, included.paperId])
    const renamed = await request(app, 'PATCH', route, { name: 'Renamed project' })
    expect(projectSchema.parse(await renamed.json())).toMatchObject({
      name: 'Renamed project', targetJournal: project.targetJournal, cslStyle: 'vancouver',
    })

    const second = outlineNodeSchema.parse(await (await request(app, 'POST', route + '/outline', {
      title: 'Other outcome', parentId: section.id,
    })).json())
    expect(second.position).toBe(1)
    const moved = await request(app, 'PATCH', route + '/outline/' + second.id, { position: 0 })
    expect(outlineNodeSchema.parse(await moved.json()).position).toBe(0)
    const loaded = projectDetailsSchema.parse(await (await request(app, 'GET', route)).json())
    expect(loaded.nodes.filter(({ parentId }) => parentId === section.id).map(({ id }) => id))
      .toEqual([second.id, node.id])

    expect((await request(app, 'DELETE', route + '/outline/' + section.id)).status).toBe(409)
    expect((await request(app, 'PUT', nodeRoute + '/notes', { noteIds: [outside.note.id] })).status).toBe(400)
    const assigned = await request(app, 'PUT', nodeRoute + '/notes', { noteIds: [included.note.id] })
    expect(outlineNodeSchema.parse(await assigned.json()).noteIds).toEqual([included.note.id])
    expect(await (await request(app, 'GET', '/api/papers?projectId=' + project.id)).json())
      .toMatchObject([{ id: included.paperId }])
    const bibliography = await request(app, 'GET', '/api/references/export?format=csl-json&projectId=' + project.id)
    expect(await bibliography.json()).toMatchObject([{ title: 'Member paper' }])

    const removed = await request(app, 'PUT', route + '/papers', { paperIds: [] })
    expect(projectDetailsSchema.parse(await removed.json())).toMatchObject({ papers: [], notes: [] })
    const restored = await request(app, 'PUT', route + '/papers', { paperIds: [included.paperId] })
    const oldNode = projectDetailsSchema.parse(await restored.json()).nodes.find(({ id }) => id === node.id)
    expect(oldNode?.noteIds).toEqual([])
  }))

  it('uses only assigned evidence, flags unsupported draft content, and archives a confirmed replacement', () => withDatabase(async ({ db, dataDirectory }) => {
    const assigned = addPaper(db, 'Assigned paper')
    const extra = addPaper(db, 'Unassigned evidence paper')
    savePaperSummary(db, assigned.paperId, 1, {
      sampleSize: { text: 'Exactly 84 patients in the confirmed analysis.', pageNumber: 1, status: 'confirmed' },
    })
    saveSummarySuggestions(db, assigned.paperId, {
      followUp: { text: 'UNCONFIRMED 996 years', pageNumber: 1, status: 'ai_suggested' },
    }, ['followUp'])
    const provider = providerFor((prompt) => {
      const key = prompt.match(/"citekey":"([^"]+)"/)?.[1]
      return 'They analyzed 84 patients [@' + key + ']. There were 987654 deaths [@unassignedkey].'
    })
    const app = createApp(db, dataDirectory, { getProvider: () => provider })
    const { nodeRoute } = await setupProject(app, [assigned.paperId, extra.paperId])
    await request(app, 'PUT', nodeRoute + '/notes', { noteIds: [assigned.note.id] })

    const response = await request(app, 'POST', nodeRoute + '/draft', { expectedVersion: 0 })
    expect(response.status).toBe(200)
    const drafted = outlineNodeSchema.parse(await response.json())
    expect(drafted.version).toBe(1)
    expect(drafted.issues).toMatchObject([
      { code: 'unknown-citekey', text: 'unassignedkey' },
      { code: 'unsupported-number', text: '987654' },
    ])
    const prompt = provider.stream.mock.calls[0][0].prompt
    expect(prompt).toContain('TASK: DRAFT_PARAGRAPH')
    expect(prompt).toContain('Exactly 84 patients')
    expect(prompt).not.toContain(extra.note.bodyMd)
    expect(prompt).not.toContain('UNCONFIRMED')
    expect(prompt).not.toContain(privateFullText)

    const manualText = 'A manually reviewed replacement paragraph.'
    const edited = await request(app, 'PATCH', nodeRoute, { draftMd: manualText })
    expect(outlineNodeSchema.parse(await edited.json()).version).toBe(2)
    expect((await request(app, 'POST', nodeRoute + '/draft', { expectedVersion: 2 })).status).toBe(409)
    expect((await request(app, 'POST', nodeRoute + '/draft', { expectedVersion: 1, confirmReplace: true })).status).toBe(409)
    expect(provider.stream).toHaveBeenCalledTimes(1)

    const regenerated = await request(app, 'POST', nodeRoute + '/draft', { expectedVersion: 2, confirmReplace: true })
    expect(outlineNodeSchema.parse(await regenerated.json())).toMatchObject({ version: 3, draftMd: drafted.draftMd })
    const versions = await request(app, 'GET', nodeRoute + '/versions')
    expect(draftVersionSchema.array().parse(await versions.json())).toMatchObject([
      { version: 2, draftMd: manualText }, { version: 1, draftMd: drafted.draftMd },
    ])
  }))

  it('keeps a draft unchanged when evidence changes during generation', () => withDatabase(async ({ db, dataDirectory }) => {
    const source = addPaper(db, 'Changing evidence', 'local_only', 'The finding was reported.')
    const provider = providerFor((prompt) => {
      updateNote(db, source.note.id, { bodyMd: 'New source text arrived during generation.' })
      const key = prompt.match(/"citekey":"([^"]+)"/)?.[1]
      return 'That finding was reported [@' + key + '].'
    })
    const app = createApp(db, dataDirectory, { getProvider: () => provider })
    const { route, nodeRoute, node } = await setupProject(app, [source.paperId])
    await request(app, 'PUT', nodeRoute + '/notes', { noteIds: [source.note.id] })
    const response = await request(app, 'POST', nodeRoute + '/draft', { expectedVersion: 0 })
    expect(response.status).toBe(409)
    const loaded = projectDetailsSchema.parse(await (await request(app, 'GET', route)).json())
    expect(loaded.nodes.find(({ id }) => id === node.id)).toMatchObject({ version: 0, draftMd: '' })
  }))

  it('proposes valid unassigned placements, grounds project answers in note context, and rejects a blocked paper', () => withDatabase(async ({ db, dataDirectory }) => {
    const source = addPaper(db, 'Source paper')
    const blocked = addPaper(db, 'AI disabled paper', 'no_ai')
    const provider = providerFor((prompt) => {
      if (prompt.includes('SUGGEST_PLACEMENT')) {
        const noteId = prompt.match(/"noteId":"([^"]+)"/)?.[1]
        const nodeId = prompt.match(/"nodeId":"([^"]+)"/)?.[1]
        return JSON.stringify({ suggestions: [{ noteId, nodeId }, { noteId: ulid(), nodeId }] })
      }
      return 'This note describes a cohort [note:' + source.note.id + '].'
    })
    const app = createApp(db, dataDirectory, { getProvider: () => provider })
    const { route, node, nodeRoute } = await setupProject(app, [source.paperId])
    const suggestions = await request(app, 'POST', route + '/suggest-placement')
    expect(placementSchema.array().parse(await suggestions.json())).toEqual([{ noteId: source.note.id, nodeId: node.id }])
    const afterSuggestion = projectDetailsSchema.parse(await (await request(app, 'GET', route)).json())
    expect(afterSuggestion.nodes.find(({ id }) => id === node.id)?.noteIds).toEqual([])

    const asked = await request(app, 'POST', route + '/ask', { question: 'What supports this finding?' })
    expect(asked.status).toBe(201)
    const answer = projectAnswerSchema.parse(await asked.json())
    expect(answer.issues).toEqual([])
    expect(await (await request(app, 'GET', route + '/ask')).json()).toEqual([answer])
    const askPrompt = provider.stream.mock.calls[1][0].prompt
    expect(askPrompt).toContain('A public project abstract.')
    expect(askPrompt).toContain(source.note.bodyMd)
    expect(askPrompt).not.toContain(privateFullText)

    await request(app, 'PUT', route + '/papers', { paperIds: [source.paperId, blocked.paperId] })
    await request(app, 'PUT', nodeRoute + '/notes', { noteIds: [blocked.note.id] })
    expect((await request(app, 'POST', nodeRoute + '/draft', {})).status).toBe(403)
    expect((await request(app, 'POST', route + '/ask', { question: 'Do blocked sources leak?' })).status).toBe(403)
    expect(provider.stream).toHaveBeenCalledTimes(2)
  }))
})
