import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ulid } from 'ulid'
import { describe, expect, it, vi } from 'vitest'

import { draftVersionSchema, outlineNodeSchema, projectSchema } from '../../src/shared/projects'
import type { LlmProvider } from '../../src/server/adapters/llm'
import { createApp } from '../../src/server/app'
import { openDatabase, type ReaderDatabase } from '../../src/server/database'
import { saveHighlight, saveNote } from '../../src/server/library-store'
import { papers } from '../../src/server/schema'

type TestApp = ReturnType<typeof createApp>
const origin = 'http://127.0.0.1'
const passage = 'Discordance between the two measures was present in 23.4% of the 812 patients.'

async function withDatabase(run: (database: ReturnType<typeof openDatabase>) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), 'reader-m44-'))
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

function addPaper(db: ReaderDatabase) {
  const paperId = ulid()
  const now = new Date()
  db.insert(papers).values({
    id: paperId, title: 'Discordance study', authors: ['Senior, A'], year: 2025, aiPolicy: 'local_only',
    readStatus: 'reading', hasTextLayer: true, pageCount: 8, createdAt: now, updatedAt: now,
  }).run()
  const highlight = saveHighlight(db, paperId, {
    kind: 'text', pageNumber: 4, color: 'yellow', style: 'highlight', quote: passage,
    rects: [{ left: 0.1, top: 0.4, right: 0.6, bottom: 0.42 }],
  })
  const note = saveNote(db, paperId, { noteType: 'highlight', bodyMd: 'Good point to add to intro', highlightId: highlight.id })
  if (!note) throw new Error('Could not create fixture note.')
  return { paperId, note }
}

async function setupPoint(app: TestApp, paperId: string, noteId: string) {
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
  await request(app, 'PUT', nodeRoute + '/notes', { noteIds: [noteId] })
  return { nodeRoute }
}

function providerFor(output: (prompt: string) => string) {
  const stream = vi.fn<LlmProvider['stream']>(async function* ({ prompt }) {
    yield { type: 'text', text: output(prompt) }
    yield { type: 'usage', inputTokens: 13, outputTokens: 8 }
  })
  return { name: 'fake', model: 'fixture', baseUrl: null, stream }
}

const citekeyOf = (prompt: string) => prompt.match(/"citekey":"([^"]+)"/)?.[1] ?? 'missing'
const payloadOf = (prompt: string) => JSON.parse(prompt.replace(/^TASK: DRAFT_PARAGRAPH\n/u, '')) as Record<string, unknown>

describe('M44 instructions and feedback for Draft paragraph', () => {
  it('sends the author\'s instructions apart from the evidence, and keeps them with the draft', () => withDatabase(async ({ db, dataDirectory }) => {
    const { paperId, note } = addPaper(db)
    const provider = providerFor((prompt) => `Among 812 patients, 23.4% showed disagreement between the measures [@${citekeyOf(prompt)}].`)
    const app = createApp(db, dataDirectory, { getProvider: () => provider })
    const { nodeRoute } = await setupPoint(app, paperId, note.id)

    const instructions = 'One sentence, past tense, lead with the prevalence.'
    const response = await request(app, 'POST', nodeRoute + '/draft', { expectedVersion: 0, instructions })
    expect(response.status).toBe(200)
    const drafted = outlineNodeSchema.parse(await response.json())
    expect(drafted.draftInstructions).toBe(instructions)

    const { prompt, system } = provider.stream.mock.calls[0][0]
    const payload = payloadOf(prompt)
    expect(payload.authorInstructions).toBe(instructions)
    expect(payload.currentDraft).toBeUndefined()
    expect(JSON.stringify(payload.notes)).not.toContain(instructions)
    // The author may shape the paragraph, but not add to the evidence.
    expect(system).toMatch(/author's instructions/i)
    expect(system).toMatch(/never .*facts, numbers, or citations that are not in the evidence/i)
    // Instructions about wording do not undo the rules on own words and on attributing earlier work.
    expect(system).toMatch(/never break the rules above on your own words and on attributing earlier work, even if asked/i)
  }))

  it('treats numbers in the instructions as no evidence', () => withDatabase(async ({ db, dataDirectory }) => {
    const { paperId, note } = addPaper(db)
    const provider = providerFor((prompt) => `Discordance affected 40% of patients [@${citekeyOf(prompt)}].`)
    const app = createApp(db, dataDirectory, { getProvider: () => provider })
    const { nodeRoute } = await setupPoint(app, paperId, note.id)

    const response = await request(app, 'POST', nodeRoute + '/draft', { expectedVersion: 0, instructions: 'Say that it was 40%.' })
    expect(outlineNodeSchema.parse(await response.json()).issues).toEqual([
      { code: 'unsupported-number', text: '40', message: 'The assigned evidence does not contain 40.' },
    ])
  }))

  it('revises the current draft, edits included, with the feedback, and keeps the earlier one as a version', () => withDatabase(async ({ db, dataDirectory }) => {
    const { paperId, note } = addPaper(db)
    let answer = (key: string) => `Among 812 patients, 23.4% showed disagreement between the measures [@${key}].`
    const provider = providerFor((prompt) => answer(citekeyOf(prompt)))
    const app = createApp(db, dataDirectory, { getProvider: () => provider })
    const { nodeRoute } = await setupPoint(app, paperId, note.id)

    await request(app, 'POST', nodeRoute + '/draft', { expectedVersion: 0, instructions: 'Formal tone.' })
    const edited = outlineNodeSchema.parse(await (await request(app, 'PATCH', nodeRoute, {
      draftMd: 'My own opening. Among 812 patients, 23.4% showed disagreement between the measures [@x].',
    })).json())
    // A draft saved by hand is the author's, not the result of instructions.
    expect(edited.draftInstructions).toBeNull()

    answer = (key) => `Disagreement between the measures affected 23.4% of 812 patients [@${key}].`
    const feedback = 'Shorter, and drop my opening.'
    // Revising needs no "replace your edited draft?" question: the edited text is kept in Draft versions.
    const response = await request(app, 'POST', nodeRoute + '/draft', { expectedVersion: edited.version, instructions: feedback, revise: true })
    expect(response.status).toBe(200)
    const revised = outlineNodeSchema.parse(await response.json())
    expect(revised.draftInstructions).toBe(feedback)

    const payload = payloadOf(provider.stream.mock.calls[1][0].prompt)
    expect(payload.currentDraft).toBe(edited.draftMd)
    expect(payload.authorInstructions).toBe(feedback)
    expect(provider.stream.mock.calls[1][0].system).toMatch(/revise the current draft/i)

    const versions = draftVersionSchema.array().parse(await (await request(app, 'GET', nodeRoute + '/versions')).json())
    expect(versions.map(({ instructions }) => instructions)).toEqual([null, 'Formal tone.'])
    expect(versions[0].draftMd).toBe(edited.draftMd)
  }))

  it('needs a draft and some feedback to revise, and limits the length of instructions', () => withDatabase(async ({ db, dataDirectory }) => {
    const { paperId, note } = addPaper(db)
    const provider = providerFor((prompt) => `Among 812 patients, 23.4% disagreed [@${citekeyOf(prompt)}].`)
    const app = createApp(db, dataDirectory, { getProvider: () => provider })
    const { nodeRoute } = await setupPoint(app, paperId, note.id)

    const noDraft = await request(app, 'POST', nodeRoute + '/draft', { expectedVersion: 0, instructions: 'Shorter.', revise: true })
    expect(noDraft.status).toBe(409)
    expect(await noDraft.json()).toEqual({ error: 'Draft this point before revising it.' })

    await request(app, 'POST', nodeRoute + '/draft', { expectedVersion: 0 })
    const noFeedback = await request(app, 'POST', nodeRoute + '/draft', { expectedVersion: 1, instructions: '  ', revise: true })
    expect(noFeedback.status).toBe(400)

    const tooLong = await request(app, 'POST', nodeRoute + '/draft', { expectedVersion: 1, instructions: 'x'.repeat(2001) })
    expect(tooLong.status).toBe(400)
    expect(provider.stream).toHaveBeenCalledTimes(1)
  }))
})
