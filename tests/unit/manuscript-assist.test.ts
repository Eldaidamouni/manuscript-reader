import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { ulid } from 'ulid'
import { describe, expect, it } from 'vitest'

import { assistProposalSchema, ownTextConsentSchema, paperProjectSchema } from '../../src/shared/manuscript-assist'
import { manuscriptSchema, projectAnswerSchema, projectSchema } from '../../src/shared/projects'
import type { LlmProvider } from '../../src/server/adapters/llm'
import { fakeLlm } from '../../src/server/adapters/llm/fake'
import { createApp } from '../../src/server/app'
import { openDatabase, type ReaderAppDatabase, type ReaderDatabase } from '../../src/server/database'
import { saveNote } from '../../src/server/library-store'
import { manuscriptVersions, papers, projects } from '../../src/server/schema'

type TestApp = ReturnType<typeof createApp>
const origin = 'http://127.0.0.1'

async function withDatabase(run: (db: ReaderAppDatabase, dataDirectory: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'reader-m57-'))
  const database = openDatabase(join(root, 'library'))
  try {
    await run(database.db, database.dataDirectory)
  } finally {
    database.close()
    await rm(root, { recursive: true, force: true })
  }
}

function request(app: TestApp, method: 'GET' | 'POST' | 'PUT', path: string, value?: unknown) {
  return app.request(origin + path, {
    method,
    headers: { 'Content-Type': 'application/json', Origin: origin },
    body: value === undefined ? undefined : JSON.stringify(value),
  })
}

/** The fake provider, recording every prompt it is sent. Its name can change, as when the owner switches providers. */
function recorder() {
  const prompts: string[] = []
  const base = fakeLlm('fixture', 2048)
  const current: { name: string; baseUrl: URL | null } = { name: 'fake', baseUrl: null }
  const provider: LlmProvider = {
    ...base,
    get name() { return current.name },
    get baseUrl() { return current.baseUrl },
    stream(input) {
      prompts.push(input.prompt)
      return base.stream(input)
    },
  }
  return { prompts, provider, current }
}

function addPaper(db: ReaderDatabase, options: { citekey?: string | null; abstract?: string | null; aiPolicy?: 'cloud_ok' | 'no_ai' } = {}) {
  const id = ulid()
  const now = new Date()
  db.insert(papers).values({
    id, title: 'Frailty and outcomes', authors: ['Senior, Ann'], year: 2021,
    abstract: options.abstract === undefined ? 'Among 812 adults, frailty predicted death.' : options.abstract,
    citekey: options.citekey === undefined ? null : options.citekey,
    aiPolicy: options.aiPolicy ?? 'cloud_ok', readStatus: 'reading', hasTextLayer: true, pageCount: 1, createdAt: now, updatedAt: now,
  }).run()
  return id
}

async function project(app: TestApp, paperIds: string[], name = 'Frailty project') {
  const created = projectSchema.parse(await (await request(app, 'POST', '/api/projects', { name })).json())
  const route = '/api/projects/' + created.id
  expect((await request(app, 'PUT', route + '/papers', { paperIds })).status).toBe(200)
  return { id: created.id, route }
}

const manuscript = async (app: TestApp, route: string) => manuscriptSchema.parse(await (await request(app, 'GET', route + '/manuscript')).json())
const versionRows = (db: ReaderDatabase) => db.select().from(manuscriptVersions).all().length
const citekeyOf = (db: ReaderDatabase, id: string) => db.select({ citekey: papers.citekey }).from(papers).where(eq(papers.id, id)).get()?.citekey

describe('M57: Claude drafts a paragraph as a proposal', () => {
  it('drafts from a ticked note, gives the note\'s paper a citation key, and stores nothing', async () => {
    await withDatabase(async (db, dataDirectory) => {
      const { prompts, provider } = recorder()
      const app = createApp(db, dataDirectory, { getProvider: () => provider })
      const paperId = addPaper(db)
      const note = saveNote(db, paperId, { noteType: 'paper', bodyMd: 'Mortality was 12.5% at 5 years in frail adults.' })
      const { route } = await project(app, [paperId])
      const before = await manuscript(app, route)
      const copies = versionRows(db)
      expect(citekeyOf(db, paperId)).toBeNull()

      const response = await request(app, 'POST', route + '/manuscript/draft', { section: 'Discussion', noteIds: [note?.id] })
      expect(response.status).toBe(200)
      const proposal = assistProposalSchema.parse(await response.json())
      const key = citekeyOf(db, paperId)
      expect(key).toBeTruthy()
      expect(proposal.mode).toBe('draft')
      expect(proposal.text).toContain(`[@${key}]`)
      expect(proposal.text).toContain('12.5')
      expect(proposal.issues).toEqual([])
      expect(proposal.sources).toEqual([{ citekey: key, authors: ['Senior, Ann'], year: 2021 }])

      // A proposal is not part of the text: the page, its version and History are as they were.
      const after = await manuscript(app, route)
      expect(after.markdown).toBe(before.markdown)
      expect(after.version).toBe(before.version)
      expect(versionRows(db)).toBe(copies)

      expect(prompts).toHaveLength(1)
      expect(prompts[0]).toMatch(/^TASK: MANUSCRIPT_DRAFT\n/u)
      const payload = JSON.parse(prompts[0].slice(prompts[0].indexOf('\n') + 1)) as Record<string, unknown>
      expect(payload.section).toBe('Discussion')
      expect(JSON.stringify(payload.units)).toContain('Mortality was 12.5% at 5 years in frail adults.')
      // The owner's own sections are never part of a draft request.
      expect(prompts[0]).not.toContain('## ')
    })
  })

  it('refuses in order: nothing ticked, then the paper\'s AI setting, then nothing to draft; a NO_FINDING reply is refused too', async () => {
    await withDatabase(async (db, dataDirectory) => {
      const { prompts, provider } = recorder()
      const app = createApp(db, dataDirectory, { getProvider: () => provider })
      const open = addPaper(db, { abstract: null })
      const closed = addPaper(db, { aiPolicy: 'no_ai', abstract: null })
      const reminder = saveNote(db, open, { noteType: 'paper', bodyMd: 'Use later.' })
      const closedReminder = saveNote(db, closed, { noteType: 'paper', bodyMd: 'Use later.' })
      const empty = saveNote(db, open, { noteType: 'paper', bodyMd: 'no-finding-fixture: this note states nothing to write about.' })
      const { route } = await project(app, [open, closed])

      const nothing = await request(app, 'POST', route + '/manuscript/draft', { section: 'Introduction' })
      expect(nothing.status).toBe(422)
      expect((await nothing.json() as { error: string }).error).toMatch(/Tick a note or a paper/u)

      const policy = await request(app, 'POST', route + '/manuscript/draft', { section: 'Introduction', noteIds: [closedReminder?.id] })
      expect(policy.status).toBe(403)

      const thin = await request(app, 'POST', route + '/manuscript/draft', { section: 'Introduction', noteIds: [reminder?.id] })
      expect(thin.status).toBe(422)
      expect((await thin.json() as { error: string }).error).toMatch(/^Nothing to draft from yet/u)
      expect(prompts).toHaveLength(0)

      const noFinding = await request(app, 'POST', route + '/manuscript/draft', { section: 'Introduction', noteIds: [empty?.id] })
      expect(noFinding.status).toBe(422)
      expect((await noFinding.json() as { error: string }).error).toMatch(/^Nothing to draft from yet/u)
      expect(prompts).toHaveLength(1)

      const stranger = await request(app, 'POST', route + '/manuscript/draft', { section: 'Introduction', paperIds: [addPaper(db)] })
      expect(stranger.status).toBe(409)
      expect(prompts).toHaveLength(1)
    })
  })

  it('checks the proposal: a citation not sent is unknown, and an uncited sentence offers the papers it was drafted from', async () => {
    await withDatabase(async (db, dataDirectory) => {
      const app = createApp(db, dataDirectory, { getProvider: () => recorder().provider })
      const paperId = addPaper(db, { citekey: 'senior2021frailty' })
      const bad = saveNote(db, paperId, { noteType: 'paper', bodyMd: 'unsupported-fixture: risk rose in frail adults.' })
      const uncited = saveNote(db, paperId, { noteType: 'paper', bodyMd: 'uncited-fixture: mortality was 4 percent in frail adults.' })
      const { route } = await project(app, [paperId])

      const fabricated = assistProposalSchema.parse(await (await request(app, 'POST', route + '/manuscript/draft', { section: 'Introduction', noteIds: [bad?.id] })).json())
      expect(fabricated.text).toBe('The reported estimate was 987654 [@unassigned-fixture].')
      expect(fabricated.issues.map(({ code, text }) => [code, text])).toEqual(expect.arrayContaining([
        ['unknown-citekey', 'unassigned-fixture'], ['unsupported-number', '987654'],
      ]))

      const proposal = assistProposalSchema.parse(await (await request(app, 'POST', route + '/manuscript/draft', { section: 'Introduction', noteIds: [uncited?.id] })).json())
      const missing = proposal.issues.find(({ code }) => code === 'missing-citation')
      expect(missing?.suggestedKeys).toEqual(['senior2021frailty'])
      // Nothing is cited for the owner: the text is as Claude wrote it.
      expect(proposal.text).toBe('Reported values included 4 [@senior2021frailty]. An uncited claim followed.')
    })
  })

  it('sends a ticked paper\'s abstract, labelled as an abstract, and sends the earlier paragraph and the owner\'s words on Try again', async () => {
    await withDatabase(async (db, dataDirectory) => {
      const { prompts, provider } = recorder()
      const app = createApp(db, dataDirectory, { getProvider: () => provider })
      const paperId = addPaper(db, { citekey: 'senior2021frailty' })
      const { route } = await project(app, [paperId])

      const first = assistProposalSchema.parse(await (await request(app, 'POST', route + '/manuscript/draft', { section: 'Introduction', paperIds: [paperId] })).json())
      expect(first.text).toBe('Reported values included 812 [@senior2021frailty].')
      expect(prompts[0]).toContain('"kind":"abstract"')
      expect(prompts[0]).toContain('Among 812 adults, frailty predicted death.')

      const again = assistProposalSchema.parse(await (await request(app, 'POST', route + '/manuscript/draft', {
        section: 'Introduction', paperIds: [paperId], previous: first.text, instructions: 'Make it shorter.',
      })).json())
      expect(again.text).toMatch(/^In brief, /u)
      expect(prompts[1]).toContain('Make it shorter.')
      expect(prompts[1]).toContain(JSON.stringify(first.text))
    })
  })
})

const page = [
  '## Introduction', '', 'Risk rose with frailty [@senior2021frailty]. Heart failure is common.', '',
  '## Methods', '', 'We enrolled 5,000 adults. Atrial function used the 2021 equation [@senior2021frailty].', '',
  '## Results', '', 'The HR was 1.32.', '',
  '## Discussion', '', 'In our cohort, the HR was 1.32 [@senior2021frailty]. Our numbers were small.', '',
].join('\n')

async function withPage(run: (context: {
  app: TestApp; db: ReaderAppDatabase; route: string; prompts: string[]; current: { name: string; baseUrl: URL | null }; markdown: string; version: number; paperId: string
}) => Promise<void>) {
  await withDatabase(async (db, dataDirectory) => {
    const { prompts, provider, current } = recorder()
    const app = createApp(db, dataDirectory, { getProvider: () => provider })
    const paperId = addPaper(db, { citekey: 'senior2021frailty' })
    const { route } = await project(app, [paperId])
    const start = await manuscript(app, route)
    const saved = await request(app, 'PUT', route + '/manuscript', { markdown: page, expectedVersion: start.version })
    expect(saved.status).toBe(200)
    const { version } = manuscriptSchema.parse(await saved.json())
    await run({ app, db, route, prompts, current, markdown: page, version, paperId })
  })
}

const revise = (app: TestApp, route: string, selection: string, extra: Record<string, unknown> = {}) =>
  request(app, 'POST', route + '/manuscript/revise', { from: page.indexOf(selection), selection, ...extra })

describe('M57: revising a selection, and the owner\'s permission for their own text', () => {
  it('asks permission before sending the owner\'s Methods, Results or a sentence about their study, with no call to Claude', async () => {
    await withPage(async ({ app, route, prompts }) => {
      for (const selection of ['In our cohort, the HR was 1.32 [@senior2021frailty].', 'We enrolled 5,000 adults.', 'The HR was 1.32.']) {
        const refused = await revise(app, route, selection)
        expect(refused.status).toBe(403)
        expect(await refused.json()).toMatchObject({ code: 'own-text-consent' })
      }
      expect(prompts).toHaveLength(0)

      // A sentence about other papers needs no permission.
      const literature = await revise(app, route, 'Risk rose with frailty [@senior2021frailty].')
      expect(literature.status).toBe(200)
      expect(assistProposalSchema.parse(await literature.json()).mode).toBe('evidence')
      expect(prompts).toHaveLength(1)
    })
  })

  it('treats a sentence the owner marked "about my study" as their own', async () => {
    await withPage(async ({ app, route, prompts }) => {
      const sentence = 'Our numbers were small.'
      const issue = (await manuscript(app, route)).issues.find(({ text }) => text === sentence)
      expect(issue).toBeDefined()
      expect((await request(app, 'PUT', route + '/manuscript/checks/' + issue?.sentenceHash, { kind: 'own' })).status).toBe(204)
      const refused = await revise(app, route, sentence)
      expect(refused.status).toBe(403)
      expect(prompts).toHaveLength(0)
    })
  })

  it('sends the owner\'s text once allowed, and asks again after a switch to another provider', async () => {
    await withPage(async ({ app, route, prompts, current, paperId }) => {
      expect(ownTextConsentSchema.parse(await (await request(app, 'GET', route + '/own-text-consent')).json())).toMatchObject({ allowed: false, provider: 'fake' })
      expect((await request(app, 'PUT', route + '/own-text-consent', { allow: true })).status).toBe(200)
      expect(ownTextConsentSchema.parse(await (await request(app, 'GET', route + '/own-text-consent')).json())).toMatchObject({ allowed: true, provider: 'fake' })

      const methods = await revise(app, route, 'We enrolled 5,000 adults.')
      expect(methods.status).toBe(200)
      expect(assistProposalSchema.parse(await methods.json())).toMatchObject({ mode: 'reword', text: 'Put simply, we enrolled 5,000 adults.', issues: [] })
      expect(prompts.at(-1)).toContain('We enrolled 5,000 adults.')
      expect(prompts.at(-1)).toMatch(/^TASK: MANUSCRIPT_REVISE\n/u)

      current.name = 'anthropic'
      expect(ownTextConsentSchema.parse(await (await request(app, 'GET', route + '/own-text-consent')).json())).toMatchObject({ allowed: false, provider: 'anthropic' })
      const calls = prompts.length
      expect((await revise(app, route, 'We enrolled 5,000 adults.')).status).toBe(403)
      expect(prompts).toHaveLength(calls)

      // Turning it off stops it again.
      current.name = 'fake'
      expect((await request(app, 'PUT', route + '/own-text-consent', { allow: false })).status).toBe(200)
      expect((await revise(app, route, 'The HR was 1.32.')).status).toBe(403)
      expect(prompts).toHaveLength(calls)

      // A draft never carries the owner's Methods or Results, so it needs no permission with any provider.
      current.name = 'anthropic'
      expect((await request(app, 'POST', route + '/manuscript/draft', { section: 'Discussion', noteIds: [], paperIds: [paperId] })).status).not.toBe(403)
      expect(prompts).toHaveLength(calls + 1)
      for (const own of ['We enrolled 5,000 adults.', 'The HR was 1.32.', 'In our cohort']) expect(prompts.at(-1)).not.toContain(own)
    })
  })

  it('asks again when the same kind of provider points to another address, as a local model moved to a remote one', async () => {
    await withPage(async ({ app, route, prompts, current }) => {
      current.name = 'openai_compatible'
      current.baseUrl = new URL('http://127.0.0.1:11434/v1')
      expect((await request(app, 'PUT', route + '/own-text-consent', { allow: true })).status).toBe(200)
      expect((await revise(app, route, 'We enrolled 5,000 adults.')).status).toBe(200)
      const calls = prompts.length
      current.baseUrl = new URL('https://models.example.test/v1')
      expect(ownTextConsentSchema.parse(await (await request(app, 'GET', route + '/own-text-consent')).json()).allowed).toBe(false)
      expect((await revise(app, route, 'We enrolled 5,000 adults.')).status).toBe(403)
      expect(prompts).toHaveLength(calls)
    })
  })

  it('rewords the owner\'s own sections only, and reports a changed number or a dropped citation', async () => {
    await withPage(async ({ app, route }) => {
      await request(app, 'PUT', route + '/own-text-consent', { allow: true })
      const changed = assistProposalSchema.parse(await (await revise(app, route, 'The HR was 1.32.', { instructions: 'round the numbers' })).json())
      expect(changed.mode).toBe('reword')
      expect(changed.text).toBe('The HR was 1.3.')
      expect(changed.issues.map(({ message }) => message)).toEqual(['Changed a number: 1.32 → 1.3'])

      // A citation in the Methods does not turn the request into new writing: still wording only.
      const dropped = assistProposalSchema.parse(await (await revise(app, route, 'Atrial function used the 2021 equation [@senior2021frailty].', { instructions: 'round the numbers' })).json())
      expect(dropped.mode).toBe('reword')
      expect(dropped.issues.map(({ message }) => message)).toEqual(['Removed citation @senior2021frailty'])
    })
  })

  it('revises a cited sentence from the cited paper\'s evidence, and an uncited one for wording only', async () => {
    await withPage(async ({ app, route, prompts, markdown, version }) => {
      const cited = assistProposalSchema.parse(await (await revise(app, route, 'Risk rose with frailty [@senior2021frailty].')).json())
      expect(cited.mode).toBe('evidence')
      expect(cited.text).toBe('Risk rose with frailty [@senior2021frailty]. This held across studies [@senior2021frailty].')
      expect(prompts.at(-1)).toContain('Among 812 adults, frailty predicted death.')

      const fabricated = assistProposalSchema.parse(await (await revise(app, route, 'Risk rose with frailty [@senior2021frailty].', { instructions: 'unsupported-fixture' })).json())
      expect(fabricated.issues.map(({ code }) => code)).toEqual(expect.arrayContaining(['unknown-citekey', 'unsupported-number']))

      const plain = assistProposalSchema.parse(await (await revise(app, route, 'Heart failure is common.')).json())
      expect(plain.mode).toBe('reword')
      expect(prompts.at(-1)).not.toContain('Among 812 adults')

      const after = await manuscript(app, route)
      expect(after.markdown).toBe(markdown)
      expect(after.version).toBe(version)
    })
  })

  it('asks permission for Methods and Results under other headings, and only rewords them once allowed', async () => {
    await withPage(async ({ app, route, prompts }) => {
      const other = [
        '## Introduction', '', 'Risk rose with frailty [@senior2021frailty].', '',
        '## Statistical methods', '', 'We used Cox models [@senior2021frailty].', '',
        '## Results and discussion', '', 'The HR for frailty was 1.32 (95% CI 1.10-1.58) [@senior2021frailty].', '',
        '## Main text', '', '**Methods**', '', 'We enrolled 5,000 adults [@senior2021frailty].', '',
        '**Results**', '', '**Baseline characteristics**', '', 'Frail adults were older [@senior2021frailty].', '',
      ].join('\n')
      const start = await manuscript(app, route)
      expect((await request(app, 'PUT', route + '/manuscript', { markdown: other, expectedVersion: start.version })).status).toBe(200)
      const ask = (selection: string) => request(app, 'POST', route + '/manuscript/revise', { from: other.indexOf(selection), selection })
      const own = ['We used Cox models [@senior2021frailty].', 'The HR for frailty was 1.32 (95% CI 1.10-1.58) [@senior2021frailty].', 'We enrolled 5,000 adults [@senior2021frailty].', 'Frail adults were older [@senior2021frailty].']
      for (const selection of own) {
        const refused = await ask(selection)
        expect(refused.status, selection).toBe(403)
        expect(await refused.json()).toMatchObject({ code: 'own-text-consent' })
      }
      expect(prompts).toHaveLength(0)

      expect((await request(app, 'PUT', route + '/own-text-consent', { allow: true })).status).toBe(200)
      for (const selection of own) {
        expect(assistProposalSchema.parse(await (await ask(selection)).json()).mode, selection).toBe('reword')
      }
      expect(prompts.join(' ')).not.toContain('Among 812 adults')
    })
  })

  it('refuses a selection that is not in the saved page', async () => {
    await withPage(async ({ app, route, prompts }) => {
      const moved = await request(app, 'POST', route + '/manuscript/revise', { from: 0, selection: 'Heart failure is common.' })
      expect(moved.status).toBe(409)
      const heading = await request(app, 'POST', route + '/manuscript/revise', { from: page.indexOf('## Methods'), selection: '## Methods' })
      expect(heading.status).toBe(422)
      expect(prompts).toHaveLength(0)
    })
  })
})

describe('M57: citations from notes and Ask AI', () => {
  it('turns an Ask AI answer\'s note links into citations of the notes\' papers', async () => {
    await withDatabase(async (db, dataDirectory) => {
      const app = createApp(db, dataDirectory, { getProvider: () => recorder().provider })
      const paperId = addPaper(db)
      saveNote(db, paperId, { noteType: 'paper', bodyMd: 'Follow-up lasted 8 years.' })
      const { route } = await project(app, [paperId])
      const answer = projectAnswerSchema.parse(await (await request(app, 'POST', route + '/ask', { question: 'How long was follow-up?' })).json())
      expect(answer.text).toMatch(/\[note:[0-9A-Z]{26}\]/u)

      const response = await request(app, 'POST', route + '/ask/' + answer.id + '/proposal')
      expect(response.status).toBe(200)
      const proposal = assistProposalSchema.parse(await response.json())
      const key = citekeyOf(db, paperId)
      expect(proposal.mode).toBe('answer')
      expect(proposal.text).toBe(`A project note supplies evidence about follow-up [@${key}].`)
      expect(proposal.text).not.toContain('[note:')
    })
  })

  it('lists the projects of a paper with their headings, without opening an unopened project\'s page', async () => {
    await withDatabase(async (db, dataDirectory) => {
      const app = createApp(db, dataDirectory, { getProvider: () => recorder().provider })
      const paperId = addPaper(db)
      const fresh = await project(app, [paperId], 'Fresh')
      const opened = await project(app, [paperId], 'Opened')
      const start = await manuscript(app, opened.route)
      await request(app, 'PUT', opened.route + '/manuscript', { markdown: '## Background\n\nText.\n\n## Discussion\n', expectedVersion: start.version })
      await project(app, [], 'Elsewhere')

      const listed = paperProjectSchema.array().parse(await (await request(app, 'GET', '/api/papers/' + paperId + '/projects')).json())
      expect(listed.map(({ name, sections }) => [name, sections]).sort()).toEqual([
        ['Fresh', ['Introduction', 'Methods', 'Results', 'Discussion']],
        ['Opened', ['Background', 'Discussion']],
      ])
      expect(db.select({ markdown: projects.manuscriptMd }).from(projects).where(eq(projects.id, fresh.id)).get()?.markdown).toBeNull()
    })
  })
})
