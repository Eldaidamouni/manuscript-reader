import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { ulid } from 'ulid'
import { describe, expect, it, vi } from 'vitest'

import { aiAnswerSchema, aiSettingsSchema } from '../../src/shared/ai'
import { noteSchema, type AiPolicy } from '../../src/shared/library'
import type { LlmProvider } from '../../src/server/adapters/llm'
import { reserveAiAnswer, settleAbandonedAnswers } from '../../src/server/ai-store'
import { createApp } from '../../src/server/app'
import { openDatabase, type ReaderDatabase } from '../../src/server/database'
import { pages, papers } from '../../src/server/schema'

type TestApp = ReturnType<typeof createApp>
const origin = 'http://127.0.0.1'
const firstQuote = 'the verified first-page finding'
const otherQuote = 'a separate passage on the same page'
const secondQuote = 'the second-page finding'

function seedPaper(db: ReaderDatabase, aiPolicy: AiPolicy, hasTextLayer = true) {
  const id = ulid()
  const now = new Date()
  const timestamps = { createdAt: now, updatedAt: now }
  db.insert(papers).values({
    id, title: 'AI fixture', authors: [], readStatus: 'reading', aiPolicy, hasTextLayer, pageCount: 2,
    ...timestamps,
  }).run()
  db.insert(pages).values([
    { id: ulid(), paperId: id, pageNumber: 1, text: firstQuote + ' and ' + otherQuote, ...timestamps },
    { id: ulid(), paperId: id, pageNumber: 2, text: secondQuote, ...timestamps },
  ]).run()
  return id
}

async function withDatabase(run: (database: ReturnType<typeof openDatabase>) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), 'reader-m2-'))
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

function ask(app: TestApp, paperId: string, value: unknown = { question: 'What was reported?', scope: 'paper' }) {
  return request(app, 'POST', '/api/papers/' + paperId + '/ask', value)
}

function sseEvents(source: string) {
  return source.trim().split('\n\n').map((block) => {
    const event = block.match(/^event: (.+)$/m)?.[1]
    const data = [...block.matchAll(/^data: (.*)$/gm)].map((line) => line[1]).join('\n')
    return { event, data: JSON.parse(data) as unknown }
  })
}

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => { resolve = done })
  return { promise, resolve }
}

function stub(text: string, baseUrl: URL | null = null) {
  const stream = vi.fn<LlmProvider['stream']>(async function* () {
    yield { type: 'text' as const, text }
    yield { type: 'usage' as const, inputTokens: 33, outputTokens: 12 }
  })
  const provider: LlmProvider = { name: baseUrl ? 'test-provider' : 'fake', model: 'fixture', baseUrl, stream }
  return { provider, stream }
}

describe('M2 paper AI API', () => {
  it('blocks no-AI, nonlocal providers, and scans before starting any provider stream', () => withDatabase(async ({ db, dataDirectory }) => {
    const denied = seedPaper(db, 'no_ai')
    const localOnly = seedPaper(db, 'local_only')
    const scanned = seedPaper(db, 'cloud_ok', false)
    const { provider, stream } = stub('Unexpected.', new URL('http://localhost.example.invalid/v1'))
    const getProvider = vi.fn(() => provider)
    const app = createApp(db, dataDirectory, { getProvider })

    expect((await ask(app, denied)).status).toBe(403)
    expect(getProvider).not.toHaveBeenCalled()
    expect((await ask(app, localOnly)).status).toBe(403)
    expect((await ask(app, scanned)).status).toBe(422)
    expect(stream).not.toHaveBeenCalled()
    expect(await (await request(app, 'GET', '/api/papers/' + denied + '/ask')).json()).toEqual([])
  }))

  it('rechecks the latest policy before calling a provider and releases unused reservations', () => withDatabase(async ({ db, dataDirectory }) => {
    const id = seedPaper(db, 'cloud_ok')
    const { provider, stream } = stub('Unexpected.')
    const getProvider = () => {
      db.update(papers).set({ aiPolicy: 'no_ai' }).where(eq(papers.id, id)).run()
      return provider
    }
    const app = createApp(db, dataDirectory, { getProvider })
    const response = await ask(app, id)
    expect(response.status).toBe(200)
    const events = sseEvents(await response.text())
    expect(events.map(({ event }) => event)).toEqual(['progress', 'error'])
    expect(events.at(-1)?.data).toEqual({ error: 'AI is disabled for this paper.' })
    expect(stream).not.toHaveBeenCalled()
    const settings = aiSettingsSchema.parse(await (await request(app, 'GET', '/api/ai/settings')).json())
    expect(settings).toMatchObject({ usedTokens: 0, estimated: false })
  }))

  it('sends page-marked full text, logs usage, and makes verified answers available in local history', () => withDatabase(async ({ db, dataDirectory }) => {
    const id = seedPaper(db, 'local_only')
    const { provider, stream } = stub('The paper reports "' + firstQuote + '" [p.1].', new URL('http://127.0.0.1:11434/v1'))
    const app = createApp(db, dataDirectory, { getProvider: () => provider })
    const response = await ask(app, id)
    expect(response.headers.get('content-type')).toMatch(/text\/event-stream/)
    const events = sseEvents(await response.text())
    expect(events.map(({ event }) => event)).toEqual(['progress', 'answer'])
    const answer = aiAnswerSchema.parse(events.at(-1)?.data)
    expect(answer).toMatchObject({ issues: [], provider: 'test-provider', inputTokens: 33, outputTokens: 12, estimated: false })
    const prompt = stream.mock.calls[0][0].context
    expect(prompt).toContain('[p.1]\n' + firstQuote)
    expect(prompt).toContain('[p.2]\n' + secondQuote)
    expect(await (await request(app, 'GET', '/api/papers/' + id + '/ask')).json()).toEqual([answer])
    const settings = aiSettingsSchema.parse(await (await request(app, 'GET', '/api/ai/settings')).json())
    expect(settings).toMatchObject({ usedTokens: 45, estimated: false, local: true, monthlyCap: null })
  }))

  it('accepts a selection that continues on the next page, and only there', () => withDatabase(async ({ db, dataDirectory }) => {
    const id = seedPaper(db, 'local_only')
    const { provider, stream } = stub('An answer [p.1].')
    const app = createApp(db, dataDirectory, { getProvider: () => provider })
    const select = (text: string, pageNumber: number) => ask(app, id, { question: 'This?', scope: 'selection', selection: { text, pageNumber } })
    expect((await select(otherQuote + ' something invented', 1)).status).toBe(400)
    expect((await select(secondQuote + ' ' + firstQuote, 2)).status).toBe(400)
    expect(stream).not.toHaveBeenCalled()
    await (await select(otherQuote + ' ' + secondQuote, 1)).text()
    const { context } = stream.mock.calls[0][0]
    expect(context).toContain(otherQuote)
    expect(context).toContain(secondQuote)
    expect(context).not.toContain(firstQuote)
  }))

  it('checks a selection against its own range and preserves verification flags in an AI-written note', () => withDatabase(async ({ db, dataDirectory }) => {
    const id = seedPaper(db, 'local_only')
    const { provider, stream } = stub('The paper reports "' + otherQuote + '" [p.1].')
    const app = createApp(db, dataDirectory, { getProvider: () => provider })
    const unrelated = await ask(app, id, {
      question: 'Can you explain this?', scope: 'selection', selection: { text: 'text from another paper', pageNumber: 1 },
    })
    expect(unrelated.status).toBe(400)
    expect(stream).not.toHaveBeenCalled()

    const response = await ask(app, id, {
      question: 'Can you explain this?', scope: 'selection', selection: { text: firstQuote, pageNumber: 1 },
    })
    const first = sseEvents(await response.text()).at(-1)
    expect(first?.event).toBe('answer')
    const answer = aiAnswerSchema.parse(first?.data)
    expect(answer.issues).toMatchObject([{ code: 'quote-not-found', pageNumber: 1 }])
    const prompt = stream.mock.calls[0][0].context
    expect(prompt).toContain(firstQuote)
    expect(prompt).not.toContain(otherQuote)
    expect(prompt).not.toContain(secondQuote)

    const path = '/api/ai/messages/' + answer.id + '/note'
    const saved = await request(app, 'POST', path)
    expect(saved.status).toBe(201)
    const note = noteSchema.parse(await saved.json())
    expect(note).toMatchObject({ paperId: id, aiWritten: true })
    expect(note.bodyMd).toContain('Quote not found on p.1.')
    const again = await request(app, 'POST', path)
    expect(again.status).toBe(200)
    expect(await again.json()).toEqual(note)
  }))

  it('finishes on the server after the page that asked has gone', () => withDatabase(async ({ db, dataDirectory }) => {
    const id = seedPaper(db, 'local_only')
    const pending = deferred()
    const stream = vi.fn<LlmProvider['stream']>(async function* ({ signal }) {
      await pending.promise
      if (signal?.aborted) throw new Error('The answer was canceled.')
      yield { type: 'text' as const, text: 'The paper reports "' + firstQuote + '" [p.1].' }
      yield { type: 'usage' as const, inputTokens: 10, outputTokens: 12 }
    })
    const app = createApp(db, dataDirectory, { getProvider: () => ({ name: 'fake', model: 'fixture', baseUrl: null, stream }) })
    const answers = async () => aiAnswerSchema.array().parse(await (await request(app, 'GET', '/api/papers/' + id + '/ask')).json())
    const response = await ask(app, id)
    const reader = response.body?.getReader()
    await reader?.read()
    await reader?.cancel()
    expect(await answers()).toMatchObject([{ state: 'pending', question: 'What was reported?' }])
    expect(await (await request(app, 'GET', '/api/ai/activity')).json()).toMatchObject([{ paperId: id, paperTitle: 'AI fixture', state: 'pending' }])
    pending.resolve()
    await vi.waitFor(async () => expect(await answers()).toMatchObject([{ state: 'complete', issues: [] }]))
    expect(await (await request(app, 'GET', '/api/ai/activity')).json()).toMatchObject([{ state: 'complete' }])
  }))

  it('stops an answer on request and explains it in the conversation', () => withDatabase(async ({ db, dataDirectory }) => {
    const id = seedPaper(db, 'local_only')
    const stream = vi.fn<LlmProvider['stream']>(async function* ({ signal }) {
      yield { type: 'text' as const, text: 'Started' }
      await new Promise((_, reject) => signal?.addEventListener('abort', () => reject(new Error('aborted'))))
    })
    const app = createApp(db, dataDirectory, { getProvider: () => ({ name: 'fake', model: 'fixture', baseUrl: null, stream }) })
    const running = (await ask(app, id)).text()
    const list = async () => aiAnswerSchema.array().parse(await (await request(app, 'GET', '/api/papers/' + id + '/ask')).json())
    const [waiting] = await list()
    const again = await ask(app, id, { question: 'Another?', scope: 'paper', conversationId: waiting.conversationId })
    expect(again.status).toBe(409)
    expect((await request(app, 'POST', '/api/ai/messages/' + waiting.id + '/stop')).status).toBe(204)
    expect(sseEvents(await running).at(-1)).toEqual({ event: 'error', data: { error: 'Stopped before the answer was finished.' } })
    expect(await list()).toMatchObject([{ state: 'failed', text: 'Stopped before the answer was finished.' }])
    expect((await request(app, 'POST', '/api/ai/messages/' + waiting.id + '/stop')).status).toBe(404)
  }))

  it('sends earlier exchanges only within the same conversation', () => withDatabase(async ({ db, dataDirectory }) => {
    const id = seedPaper(db, 'local_only')
    const { provider, stream } = stub('It was reported [p.1].')
    const app = createApp(db, dataDirectory, { getProvider: () => provider })
    const first = aiAnswerSchema.parse(sseEvents(await (await ask(app, id)).text()).at(-1)?.data)
    await (await ask(app, id, { question: 'Why?', scope: 'paper', conversationId: first.conversationId })).text()
    await (await ask(app, id, { question: 'Unrelated?', scope: 'paper' })).text()
    const [one, two, three] = stream.mock.calls.map(([input]) => input)
    expect(one.history).toEqual([])
    expect(two.history).toEqual([{ question: 'What was reported?', answer: 'It was reported [p.1].' }])
    expect(two.context).toBe(one.context)
    expect(three.history).toEqual([])

    const selection = { text: otherQuote, pageNumber: 1 }
    await (await ask(app, id, { question: 'This?', scope: 'selection', selection, conversationId: first.conversationId })).text()
    const four = stream.mock.calls[3][0]
    expect(four.context).toBe(one.context)
    expect(four.prompt).toContain(otherQuote)
    expect(four.history).toHaveLength(2)
  }))

  it('closes answers that a crash left unfinished', () => withDatabase(async ({ db, dataDirectory }) => {
    const id = seedPaper(db, 'local_only')
    const provider: LlmProvider = { name: 'anthropic', model: 'claude-opus-5-5', baseUrl: null, stream: vi.fn() }
    reserveAiAnswer(db, id, { question: 'Lost?', scope: 'paper' }, provider, 4000, 8000)
    expect(settleAbandonedAnswers(db)).toBe(1)
    const app = createApp(db, dataDirectory, { getProvider: () => provider })
    expect(await (await request(app, 'GET', '/api/papers/' + id + '/ask')).json())
      .toMatchObject([{ state: 'failed', inputTokens: 1000, outputTokens: 0, costMicros: 4000, estimated: true }])
    expect(settleAbandonedAnswers(db)).toBe(0)
  }))

  it('reserves usage before streaming so concurrent requests respect the monthly cap', () => withDatabase(async ({ db, dataDirectory }) => {
    const id = seedPaper(db, 'local_only')
    const pending = deferred()
    const entered = deferred()
    const stream = vi.fn<LlmProvider['stream']>(async function* () {
      entered.resolve()
      await pending.promise
      yield { type: 'text' as const, text: 'The paper reports "' + firstQuote + '" [p.1].' }
      yield { type: 'usage' as const, inputTokens: 10, outputTokens: 12 }
    })
    const provider: LlmProvider = { name: 'fake', model: 'fixture', baseUrl: null, maxOutputTokens: 2000, stream }
    const app = createApp(db, dataDirectory, { getProvider: () => provider })
    const changed = await request(app, 'PATCH', '/api/ai/settings', { monthlyCap: 3500 })
    expect(changed.status).toBe(200)
    const first = (await ask(app, id)).text()
    try {
      await entered.promise
      const waiting = aiSettingsSchema.parse(await (await request(app, 'GET', '/api/ai/settings')).json())
      expect(waiting).toMatchObject({ estimated: true, monthlyCap: 3500 })
      expect(waiting.usedTokens).toBeGreaterThan(2000)
      expect((await ask(app, id)).status).toBe(429)
      expect(stream).toHaveBeenCalledTimes(1)
    } finally {
      pending.resolve()
      await first
    }

    const finished = aiSettingsSchema.parse(await (await request(app, 'GET', '/api/ai/settings')).json())
    expect(finished).toMatchObject({ usedTokens: 22, estimated: false, monthlyCap: 3500 })
  }))
})
