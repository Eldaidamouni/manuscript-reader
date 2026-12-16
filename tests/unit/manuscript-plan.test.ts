import Database from 'better-sqlite3'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { eq } from 'drizzle-orm'
import { ulid } from 'ulid'
import { describe, expect, it } from 'vitest'

import { assistProposalSchema } from '../../src/shared/manuscript-assist'
import { manuscriptPlanSchema, newPlanSchema, type ManuscriptPlan } from '../../src/shared/manuscript-plan'
import { manuscriptSchema, projectSchema } from '../../src/shared/projects'
import type { LlmProvider } from '../../src/server/adapters/llm'
import { fakeLlm } from '../../src/server/adapters/llm/fake'
import { createApp } from '../../src/server/app'
import { openDatabase, type ReaderAppDatabase, type ReaderDatabase } from '../../src/server/database'
import { saveNote } from '../../src/server/library-store'
import { verifyPlan } from '../../src/server/manuscript-plan'
import { manuscriptPlans, manuscriptVersions, papers } from '../../src/server/schema'
import { createLibraryArchive, restoreLibraryArchive } from '../../src/server/storage-archive'

type TestApp = ReturnType<typeof createApp>
const origin = 'http://127.0.0.1'

async function withDatabase(run: (db: ReaderAppDatabase, dataDirectory: string, root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'reader-m59-'))
  const database = openDatabase(join(root, 'library'))
  try {
    await run(database.db, database.dataDirectory, root)
  } finally {
    database.close()
    await rm(root, { recursive: true, force: true })
  }
}

function request(app: TestApp, method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, value?: unknown) {
  return app.request(origin + path, {
    method,
    headers: { 'Content-Type': 'application/json', Origin: origin },
    body: value === undefined ? undefined : JSON.stringify(value),
  })
}

/** The fake provider, recording every prompt. Its address can change, as when the owner switches providers. */
function recorder() {
  const prompts: string[] = []
  const base = fakeLlm('fixture', 4096)
  const current: { baseUrl: URL | null } = { baseUrl: null }
  const provider: LlmProvider = {
    ...base,
    get baseUrl() { return current.baseUrl },
    stream(input) {
      prompts.push(input.prompt)
      return base.stream(input)
    },
  }
  return { prompts, provider, current }
}

const payloadOf = (prompt: string) => JSON.parse(prompt.slice(prompt.indexOf('\n') + 1)) as Record<string, unknown>

function addPaper(db: ReaderDatabase, options: { author?: string; year?: number; abstract?: string | null; aiPolicy?: 'cloud_ok' | 'no_ai' } = {}) {
  const id = ulid()
  const now = new Date()
  db.insert(papers).values({
    id, title: 'Frailty and outcomes', authors: [options.author ?? 'Senior, Ann'], year: options.year ?? 2021,
    abstract: options.abstract === undefined ? null : options.abstract,
    aiPolicy: options.aiPolicy ?? 'cloud_ok', readStatus: 'reading', hasTextLayer: true, pageCount: 1, createdAt: now, updatedAt: now,
  }).run()
  return id
}

const note = (db: ReaderDatabase, paperId: string, bodyMd: string) => {
  const saved = saveNote(db, paperId, { noteType: 'paper', bodyMd })
  if (!saved) throw new Error('The note was not saved.')
  return saved.id
}

async function project(app: TestApp, paperIds: string[]) {
  const created = projectSchema.parse(await (await request(app, 'POST', '/api/projects', { name: 'Frailty project' })).json())
  const route = '/api/projects/' + created.id
  expect((await request(app, 'PUT', route + '/papers', { paperIds })).status).toBe(200)
  return route
}

const page = [
  '## Introduction', '', 'Frailty is common.', '',
  '## Methods', '', 'We enrolled 5,000 adults.', '',
  '## Results', '', 'The HR for death was 1.32 in frail adults.', '',
  '## Discussion', '', '',
].join('\n')

async function setPage(app: TestApp, route: string, markdown = page) {
  const start = manuscriptSchema.parse(await (await request(app, 'GET', route + '/manuscript')).json())
  const saved = await request(app, 'PUT', route + '/manuscript', { markdown, expectedVersion: start.version })
  expect(saved.status).toBe(200)
  return manuscriptSchema.parse(await saved.json())
}

/** Three papers, each with one note stating a finding. */
async function threePapers(db: ReaderAppDatabase, app: TestApp) {
  const ids = [
    addPaper(db, { author: 'Jones, Ann', year: 2020 }),
    addPaper(db, { author: 'Lee, Bo', year: 2019 }),
    addPaper(db, { author: 'Park, Cy', year: 2022 }),
  ]
  const notes = [
    note(db, ids[0], 'Frail adults had 12.5% mortality at 5 years.'),
    note(db, ids[1], 'Frailty predicted heart failure in 640 older patients.'),
    note(db, ids[2], 'Grip strength fell by 4.1 kg over follow-up.'),
  ]
  const route = await project(app, ids)
  return { ids, notes, route }
}

const plan = async (app: TestApp, route: string, body: Record<string, unknown>) => request(app, 'POST', route + '/manuscript/plans', body)
const plans = async (app: TestApp, route: string) => manuscriptPlanSchema.array().parse(await (await request(app, 'GET', route + '/manuscript/plans')).json())

describe('M59: Claude plans a section', () => {
  it('lists the paragraphs in order with the notes each uses, and the plan survives a reload', async () => {
    await withDatabase(async (db, dataDirectory) => {
      const { prompts, provider } = recorder()
      const app = createApp(db, dataDirectory, { getProvider: () => provider })
      const { notes, route } = await threePapers(db, app)
      const before = await setPage(app, route)
      const copies = db.select().from(manuscriptVersions).all().length

      const response = await plan(app, route, { section: 'Introduction', noteIds: notes })
      expect(response.status).toBe(200)
      const made = newPlanSchema.parse(await response.json())
      expect(made.section).toBe('Introduction')
      expect(made.dropped).toBe(0)
      expect(made.skippedPapers).toBe(0)
      expect(made.items.map(({ says, unitIds, comparisons, included, written }) => ({ says, unitIds, comparisons, included, written }))).toEqual([
        { says: 'Frail adults had 12.5% mortality at 5 years.', unitIds: [notes[0]], comparisons: [], included: true, written: false },
        { says: 'Frailty predicted heart failure in 640 older patients.', unitIds: [notes[1]], comparisons: [], included: true, written: false },
        { says: 'Grip strength fell by 4.1 kg over follow-up.', unitIds: [notes[2]], comparisons: [], included: true, written: false },
      ])

      // An Introduction plan sends no text of the owner's own sections.
      expect(prompts).toHaveLength(1)
      expect(prompts[0]).toMatch(/^TASK: MANUSCRIPT_PLAN\n/u)
      expect(prompts[0]).not.toContain('1.32')
      expect(prompts[0]).not.toContain('5,000')
      expect(payloadOf(prompts[0]).ownResults).toBeUndefined()

      // A plan is not part of the page.
      const after = manuscriptSchema.parse(await (await request(app, 'GET', route + '/manuscript')).json())
      expect(after.markdown).toBe(before.markdown)
      expect(after.version).toBe(before.version)
      expect(db.select().from(manuscriptVersions).all().length).toBe(copies)

      // Reload: a new server on the same library reads the same plan.
      const again = createApp(db, dataDirectory, { getProvider: () => provider })
      expect(await plans(again, route)).toEqual([manuscriptPlanSchema.parse(made)])
    })
  })

  it('drops a paragraph using a note never sent and one with a number in no note; keeps the rest of a mixed paragraph', async () => {
    await withDatabase(async (db, dataDirectory) => {
      const { provider } = recorder()
      const app = createApp(db, dataDirectory, { getProvider: () => provider })
      const paperId = addPaper(db)
      const bad = note(db, paperId, 'Mortality was 12.5% in frail adults. plan-bad-fixture')
      const route = await project(app, [paperId])
      await setPage(app, route)

      const made = newPlanSchema.parse(await (await plan(app, route, { section: 'Introduction', noteIds: [bad] })).json())
      expect(made.items).toHaveLength(1)
      expect(made.items[0].unitIds).toEqual([bad])
      expect(made.items.map(({ says }) => says).join(' ')).not.toContain('987654')
      expect(made.dropped).toBe(2)
      expect((await plans(app, route))[0].items).toHaveLength(1)
    })
  })

  it('compares a Discussion with your Results only with your permission, and checks each comparison', async () => {
    await withDatabase(async (db, dataDirectory) => {
      const { prompts, provider } = recorder()
      const app = createApp(db, dataDirectory, { getProvider: () => provider })
      const { ids, notes, route } = await threePapers(db, app)
      await setPage(app, route)

      const refused = await plan(app, route, { section: 'Discussion', noteIds: notes })
      expect(refused.status).toBe(403)
      expect(await refused.json()).toMatchObject({ code: 'own-text-consent' })
      expect(prompts).toHaveLength(0)

      expect((await request(app, 'PUT', route + '/own-text-consent', { allow: true })).status).toBe(200)
      const made = newPlanSchema.parse(await (await plan(app, route, { section: 'Discussion', noteIds: notes })).json())
      expect(made.items.map(({ comparisons }) => comparisons)).toEqual([
        [{ paperId: ids[0], relation: 'consistent', detail: '' }],
        [{ paperId: ids[1], relation: 'differs', detail: 'older patients' }],
        [{ paperId: ids[2], relation: 'consistent', detail: '' }],
      ])
      // The Results go out, the Methods do not.
      expect(payloadOf(prompts[0]).ownResults).toBe('The HR for death was 1.32 in frail adults.')
      expect(prompts[0]).not.toContain('5,000')

      // A comparison with a paper never sent, or with a number in neither that paper's notes nor the Results, is dropped.
      const paperId = addPaper(db)
      const bad = note(db, paperId, 'Mortality was 12.5% in frail adults. plan-bad-fixture')
      expect((await request(app, 'PUT', route + '/papers', { paperIds: [...ids, paperId] })).status).toBe(200)
      const checked = newPlanSchema.parse(await (await plan(app, route, { section: 'Discussion', noteIds: [bad] })).json())
      expect(checked.items[0].comparisons).toEqual([{ paperId, relation: 'consistent', detail: '' }])
      expect(checked.dropped).toBe(4)
      // Planning the same section again replaces its plan.
      expect((await plans(app, route)).map(({ section }) => section)).toEqual(['Discussion'])
    })
  })

  it('plans a Discussion without comparisons, and without asking, when the Results are empty', async () => {
    await withDatabase(async (db, dataDirectory) => {
      const { prompts, provider } = recorder()
      const app = createApp(db, dataDirectory, { getProvider: () => provider })
      const { notes, route } = await threePapers(db, app)
      await setPage(app, route, '## Introduction\n\n## Results\n\n## Discussion\n')
      const made = newPlanSchema.parse(await (await plan(app, route, { section: 'Discussion', noteIds: notes })).json())
      expect(made.items).toHaveLength(3)
      expect(made.items.every(({ comparisons }) => comparisons.length === 0)).toBe(true)
      expect(payloadOf(prompts[0]).ownResults).toBeUndefined()
    })
  })

  it('refuses the owner\'s own sections, papers the AI may not read, and notes with nothing to plan from', async () => {
    await withDatabase(async (db, dataDirectory) => {
      const { prompts, provider } = recorder()
      const app = createApp(db, dataDirectory, { getProvider: () => provider })
      const open = addPaper(db)
      const closed = addPaper(db, { aiPolicy: 'no_ai' })
      const reminder = note(db, open, 'Use later.')
      const finding = note(db, open, 'Frailty predicted death in 812 older adults.')
      const secret = note(db, closed, 'Closed paper found 77.7% survival.')
      const route = await project(app, [open, closed])
      await setPage(app, route)

      for (const section of ['Methods', 'Results', 'Abstract', 'Statistical methods', 'Results and discussion', 'Study design']) {
        // A note with a finding, so the refusal is for the section, not for having nothing to plan from.
        const own = await plan(app, route, { section, noteIds: [finding] })
        expect(own.status, section).toBe(422)
        expect((await own.json() as { error: string }).error, section).toMatch(/not for your Methods or Results/u)
      }
      expect((await plan(app, route, { section: 'Introduction', noteIds: [secret] })).status).toBe(403)
      const thin = await plan(app, route, { section: 'Introduction', noteIds: [reminder] })
      expect(thin.status).toBe(422)
      expect((await thin.json() as { error: string }).error).toMatch(/^Nothing to plan from yet/u)
      expect(prompts).toHaveLength(0)
    })
  })

  it('plans from the whole project when nothing is ticked, leaving out papers the AI may not read', async () => {
    await withDatabase(async (db, dataDirectory) => {
      const { prompts, provider } = recorder()
      const app = createApp(db, dataDirectory, { getProvider: () => provider })
      const open = addPaper(db, { abstract: 'Among 812 adults, frailty predicted death.' })
      const closed = addPaper(db, { aiPolicy: 'no_ai', abstract: 'Closed abstract with 55 people.' })
      const finding = note(db, open, 'Frail adults had 12.5% mortality at 5 years.')
      note(db, closed, 'Closed paper found 77.7% survival.')
      const route = await project(app, [open, closed])
      await setPage(app, route)

      const made = newPlanSchema.parse(await (await plan(app, route, { section: 'Introduction' })).json())
      expect(made.skippedPapers).toBe(1)
      expect(made.items.map(({ unitIds }) => unitIds)).toEqual([[finding], ['abstract:' + open]])
      expect(prompts[0]).not.toContain('77.7')
      expect(prompts[0]).not.toContain('Closed abstract')
    })
  })
})

describe('M59: the owner edits the plan', () => {
  it('reorders, unticks and deletes paragraphs, and cannot change their text', async () => {
    await withDatabase(async (db, dataDirectory) => {
      const { provider } = recorder()
      const app = createApp(db, dataDirectory, { getProvider: () => provider })
      const { notes, route } = await threePapers(db, app)
      await setPage(app, route)
      const made = newPlanSchema.parse(await (await plan(app, route, { section: 'Introduction', noteIds: notes })).json())
      const [first, second, third] = made.items
      const edit = (items: unknown[]) => request(app, 'PUT', `${route}/manuscript/plans/${made.id}`, { items })

      const edited = await edit([
        { id: third.id, included: true, written: false },
        { id: first.id, included: false, written: false },
      ])
      expect(edited.status).toBe(200)
      const saved = manuscriptPlanSchema.parse(await edited.json())
      expect(saved.items.map(({ id, says, included }) => ({ id, says, included }))).toEqual([
        { id: third.id, says: third.says, included: true },
        { id: first.id, says: first.says, included: false },
      ])
      expect((await plans(app, route))[0].items.map(({ id }) => id)).toEqual([third.id, first.id])

      // The deleted paragraph cannot come back, and text cannot be sent.
      expect((await edit([{ id: second.id, included: true, written: false }])).status).toBe(409)
      expect((await edit([{ id: third.id, included: true, written: false, says: 'Invented text with 987654.' }])).status).toBe(400)
      expect((await edit([{ id: third.id, included: true, written: false }, { id: third.id, included: true, written: false }])).status).toBe(400)
      expect((await plans(app, route))[0].items.map(({ says }) => says)).toEqual([third.says, first.says])

      expect((await request(app, 'DELETE', `${route}/manuscript/plans/${made.id}`)).status).toBe(204)
      expect(await plans(app, route)).toEqual([])
    })
  })
})

describe('M59: Write next', () => {
  it('gives one strict proposal per paragraph, from that paragraph\'s evidence only, and stores nothing', async () => {
    await withDatabase(async (db, dataDirectory) => {
      const { prompts, provider } = recorder()
      const app = createApp(db, dataDirectory, { getProvider: () => provider })
      const { ids, notes, route } = await threePapers(db, app)
      const before = await setPage(app, route)
      const made = newPlanSchema.parse(await (await plan(app, route, { section: 'Introduction', noteIds: notes })).json())

      const proposals = []
      for (const item of made.items) {
        const response = await request(app, 'POST', `${route}/manuscript/plans/${made.id}/items/${item.id}/draft`, {})
        expect(response.status).toBe(200)
        proposals.push(assistProposalSchema.parse(await response.json()))
      }
      const keys = ids.map((id) => db.select({ citekey: papers.citekey }).from(papers).where(eq(papers.id, id)).get()?.citekey)
      expect(keys.every(Boolean)).toBe(true)
      expect(proposals.map(({ mode, text, issues }) => ({ mode, text, issues }))).toEqual([
        { mode: 'draft', text: `Reported values included 12.5 and 5 [@${keys[0]}].`, issues: [] },
        { mode: 'draft', text: `Reported values included 640 [@${keys[1]}].`, issues: [] },
        { mode: 'draft', text: `Reported values included 4.1 [@${keys[2]}].`, issues: [] },
      ])
      // Each request sent its own paragraph's note and point, and nothing of the others.
      const drafts = prompts.slice(1)
      expect(drafts).toHaveLength(3)
      drafts.forEach((prompt, index) => {
        expect(prompt).toMatch(/^TASK: MANUSCRIPT_DRAFT\n/u)
        const payload = payloadOf(prompt) as { units: { unitId: string }[]; point: string; section: string }
        expect(payload.units.map(({ unitId }) => unitId)).toEqual([notes[index]])
        expect(payload.point).toBe(made.items[index].says)
        expect(payload.section).toBe('Introduction')
      })

      const after = manuscriptSchema.parse(await (await request(app, 'GET', route + '/manuscript')).json())
      expect(after.markdown).toBe(before.markdown)
      expect(after.version).toBe(before.version)
      expect((await plans(app, route))[0].items.every(({ written }) => !written)).toBe(true)
    })
  })

  it('checks the paragraph strictly: a citation or a number not in that paragraph\'s evidence is flagged', async () => {
    await withDatabase(async (db, dataDirectory) => {
      const { provider } = recorder()
      const app = createApp(db, dataDirectory, { getProvider: () => provider })
      const paperId = addPaper(db)
      const unsupported = note(db, paperId, 'Mortality was 12.5% in frail adults. unsupported-fixture')
      const route = await project(app, [paperId])
      await setPage(app, route)
      const made = newPlanSchema.parse(await (await plan(app, route, { section: 'Introduction', noteIds: [unsupported] })).json())
      const proposal = assistProposalSchema.parse(await (await request(app, 'POST', `${route}/manuscript/plans/${made.id}/items/${made.items[0].id}/draft`, {})).json())
      expect(proposal.issues.map(({ code }) => code).sort()).toEqual(['unknown-citekey', 'unsupported-number'])
    })
  })

  it('asks again for your Results after a switch to another AI provider, in Plan and in Write next', async () => {
    await withDatabase(async (db, dataDirectory) => {
      const { prompts, provider, current } = recorder()
      const app = createApp(db, dataDirectory, { getProvider: () => provider })
      const { notes, route } = await threePapers(db, app)
      await setPage(app, route)
      expect((await request(app, 'PUT', route + '/own-text-consent', { allow: true })).status).toBe(200)
      const made = newPlanSchema.parse(await (await plan(app, route, { section: 'Discussion', noteIds: notes })).json())
      const count = prompts.length

      current.baseUrl = new URL('https://models.example.test/v1')
      const replanned = await plan(app, route, { section: 'Discussion', noteIds: notes })
      expect(replanned.status).toBe(403)
      expect(await replanned.json()).toMatchObject({ code: 'own-text-consent' })
      const written = await request(app, 'POST', `${route}/manuscript/plans/${made.id}/items/${made.items[0].id}/draft`, {})
      expect(written.status).toBe(403)
      expect(await written.json()).toMatchObject({ code: 'own-text-consent' })
      expect(prompts).toHaveLength(count)
    })
  })

  it('refuses a paragraph whose notes left the project, and asks before sending your Results for a comparison', async () => {
    await withDatabase(async (db, dataDirectory) => {
      const { prompts, provider } = recorder()
      const app = createApp(db, dataDirectory, { getProvider: () => provider })
      const { ids, notes, route } = await threePapers(db, app)
      await setPage(app, route)
      expect((await request(app, 'PUT', route + '/own-text-consent', { allow: true })).status).toBe(200)
      const made = newPlanSchema.parse(await (await plan(app, route, { section: 'Discussion', noteIds: notes })).json())
      const draft = (itemId: string) => request(app, 'POST', `${route}/manuscript/plans/${made.id}/items/${itemId}/draft`, {})

      const compared = await draft(made.items[0].id)
      expect(compared.status).toBe(200)
      const sent = payloadOf(prompts.at(-1) ?? '') as { ownResults?: string; comparisons: { citekey: string; relation: string }[] }
      expect(sent.ownResults).toBe('The HR for death was 1.32 in frail adults.')
      expect(sent.comparisons).toEqual([{ citekey: expect.any(String) as string, relation: 'consistent', detail: '' }])

      expect((await request(app, 'PUT', route + '/own-text-consent', { allow: false })).status).toBe(200)
      const count = prompts.length
      const refused = await draft(made.items[1].id)
      expect(refused.status).toBe(403)
      expect(await refused.json()).toMatchObject({ code: 'own-text-consent' })

      expect((await request(app, 'PUT', route + '/papers', { paperIds: [ids[0], ids[1]] })).status).toBe(200)
      expect((await draft(made.items[2].id)).status).toBe(409)
      expect((await request(app, 'POST', `${route}/manuscript/plans/${made.id}/items/${ulid()}/draft`, {})).status).toBe(404)
      expect(prompts).toHaveLength(count)
    })
  })
})

describe('M59: Write next with evidence that changed', () => {
  it('refuses a paragraph whose abstract was cleared, instead of writing from less than was checked', async () => {
    await withDatabase(async (db, dataDirectory) => {
      const { prompts, provider } = recorder()
      const app = createApp(db, dataDirectory, { getProvider: () => provider })
      const paperId = addPaper(db, { abstract: 'Among 812 adults, frailty predicted death.' })
      const route = await project(app, [paperId])
      await setPage(app, route)
      const made = newPlanSchema.parse(await (await plan(app, route, { section: 'Introduction', paperIds: [paperId] })).json())
      expect(made.items.map(({ unitIds }) => unitIds)).toEqual([['abstract:' + paperId]])
      db.update(papers).set({ abstract: null }).where(eq(papers.id, paperId)).run()
      const count = prompts.length
      const refused = await request(app, 'POST', `${route}/manuscript/plans/${made.id}/items/${made.items[0].id}/draft`, {})
      expect(refused.status).toBe(409)
      expect(prompts).toHaveLength(count)
      expect(db.select({ citekey: papers.citekey }).from(papers).where(eq(papers.id, paperId)).get()?.citekey).toBeNull()
    })
  })
})

describe('M59: a plan that names a study by its year', () => {
  const units = [
    { unitId: 'n1', paperId: 'p1', citekey: '', kind: 'note' as const, text: 'Frailty predicted death, HR 1.45.' },
    { unitId: 'n2', paperId: 'p2', citekey: '', kind: 'note' as const, text: 'Frailty predicted falls.' },
  ]
  const years = new Map<string, number | null>([['p1', 2020], ['p2', null]])
  const check = (items: { says: string; unitIds: string[]; comparisons?: { paper: string; relation: string; detail?: string }[] }[]) =>
    verifyPlan({ items }, { units, years, ownResults: 'The HR was 1.32.', compare: true })

  it('keeps a paragraph and a comparison that give the paper\'s year, and still drops other numbers', () => {
    const kept = check([
      { says: 'Jones et al. (2020) found frailty predicted death.', unitIds: ['n1'], comparisons: [{ paper: 'p1', relation: 'consistent', detail: 'as in Jones 2020' }] },
      { says: 'Frailty predicted falls (Lee, 2020).', unitIds: ['n2'] },
      { says: 'Lee found frailty predicted falls in 987654 adults.', unitIds: ['n2'] },
      { says: 'Frailty predicted death in 2019.', unitIds: ['n1'] },
    ])
    expect(kept.items.map(({ says }) => says)).toEqual(['Jones et al. (2020) found frailty predicted death.'])
    expect(kept.items[0].comparisons).toEqual([{ paperId: 'p1', relation: 'consistent', detail: 'as in Jones 2020' }])
    // The year of a paper the paragraph does not use, a paper without a year, and an invented count are still dropped.
    expect(kept.dropped).toBe(3)
  })
})

describe('M59: plans are kept safely', () => {
  it('keeps plans through a backup and restore, skips a damaged plan, and removes plans with their project', async () => {
    await withDatabase(async (db, dataDirectory, root) => {
      const { provider } = recorder()
      const app = createApp(db, dataDirectory, { getProvider: () => provider })
      const { notes, route } = await threePapers(db, app)
      await setPage(app, route)
      const made = newPlanSchema.parse(await (await plan(app, route, { section: 'Introduction', noteIds: notes })).json())
      const expected: ManuscriptPlan[] = await plans(app, route)
      expect(expected.map(({ id }) => id)).toEqual([made.id])

      const archive = await createLibraryArchive(db.$client, dataDirectory)
      const target = openDatabase(join(root, 'restored'))
      try {
        await restoreLibraryArchive(target.db.$client, target.dataDirectory, new File([await readFile(archive.path)], 'library.gz'))
        expect(await plans(createApp(target.db, target.dataDirectory), route)).toEqual(expected)
      } finally {
        await archive.cleanup()
        target.close()
      }

      // A damaged row is left out instead of breaking the page.
      const projectId = route.split('/').at(-1) ?? ''
      db.insert(manuscriptPlans).values({ id: ulid(), projectId, section: 'Discussion', items: '{not json', createdAt: new Date(), updatedAt: new Date() }).run()
      expect((await plans(app, route)).map(({ section }) => section)).toEqual(['Introduction'])

      db.$client.prepare('DELETE FROM projects WHERE id = ?').run(projectId)
      expect(db.select().from(manuscriptPlans).all()).toEqual([])
    })
  })

  it('upgrades a library made before M59 and keeps its projects and pages', async () => {
    await withDatabase(async (_db, _dataDirectory, root) => {
      const folder = join(root, 'old-migrations')
      await cp('drizzle', folder, { recursive: true })
      const journalPath = join(folder, 'meta/_journal.json')
      const journal = JSON.parse(await readFile(journalPath, 'utf8')) as { entries: { tag: string }[] }
      journal.entries = journal.entries.filter(({ tag }) => tag < '0021')
      await writeFile(journalPath, JSON.stringify(journal))
      const oldDirectory = join(root, 'old')
      await mkdir(oldDirectory)
      const old = new Database(join(oldDirectory, 'library.sqlite'))
      migrate(drizzle(old), { migrationsFolder: folder })
      const projectId = ulid()
      old.prepare('INSERT INTO projects (id, name, csl_style, manuscript_md, manuscript_version, created_at, updated_at) VALUES (?, ?, ?, ?, 4, 1, 1)')
        .run(projectId, 'Old project', 'ama', '## Introduction\n\nAn old paragraph.\n')
      old.close()

      const upgraded = openDatabase(oldDirectory)
      try {
        const app = createApp(upgraded.db, upgraded.dataDirectory)
        const kept = manuscriptSchema.parse(await (await request(app, 'GET', `/api/projects/${projectId}/manuscript`)).json())
        expect(kept).toMatchObject({ markdown: '## Introduction\n\nAn old paragraph.\n', version: 4 })
        expect(await plans(app, `/api/projects/${projectId}`)).toEqual([])
      } finally {
        upgraded.close()
      }
    })
  })
})
