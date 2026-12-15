import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ulid } from 'ulid'
import { describe, expect, it, vi } from 'vitest'

import { outlineNodeSchema, projectSchema } from '../../src/shared/projects'
import type { LlmProvider } from '../../src/server/adapters/llm'
import { createApp } from '../../src/server/app'
import { openDatabase, type ReaderDatabase } from '../../src/server/database'
import { saveHighlight, saveNote } from '../../src/server/library-store'
import { papers } from '../../src/server/schema'
import { passageParts, verifyDraft } from '../../src/server/verify-draft'

// The owner's case, in neutral words: an introduction passage whose second sentence is the paper citing its reference 2.
const passage = [
  'Serum natriuretic reflects cardiac strain only in part.',
  'Its level also varies with factors that change muscle mass or turnover, among them diet, physical activity, smoking, obesity and inflammation.2',
  'Several cohorts have since reported that troponin T depends less on muscle mass and predicts cardiovascular events more closely.',
  'In the present analysis the two markers disagreed in 23.4% of the 812 participants, more often in older women.',
].join(' ')
const key = 'author2025markers'
const evidence = { citekeys: [key], texts: [passage], passages: [{ citekey: key, quote: passage }] }
const close = { code: 'close-wording', message: 'Close to the paper\'s wording. Rephrase before using.' }
const secondary = { code: 'secondary-citation', message: 'The paper cites another source for this. Cite the original if you use it.' }
const codes = (draft: string, given = evidence) => verifyDraft(draft, given).map(({ code }) => code)

describe('M43 close wording', () => {
  it('warns about each sentence that follows the passage word for word, as the owner\'s draft did', () => {
    const copied = [
      `Serum natriuretic reflects cardiac strain only in part [@${key}].`,
      `Its level also varies with factors that change muscle mass or turnover, such as diet and physical activity [@${key}].`,
      `Cohorts have since reported that troponin T depends less on muscle mass and predicts cardiovascular events more closely [@${key}].`,
    ]
    expect(verifyDraft(copied.join(' '), evidence)).toEqual([
      { ...close, text: copied[0] },
      { ...close, text: copied[1] },
      { ...secondary, text: copied[1] },
      { ...close, text: copied[2] },
    ])
  })

  it('accepts a fair rewording that keeps the technical terms and the numbers', () => {
    const reworded = [
      `Troponin T is less tied to muscle mass than natriuretic and tracks cardiovascular risk more closely [@${key}].`,
      `The two cardiac markers gave different answers in 23.4% of the 812 participants, mostly older women [@${key}].`,
    ].join(' ')
    expect(verifyDraft(reworded, evidence)).toEqual([])
  })

  it('does not count a copied estimate with its interval and p value as copied wording', () => {
    const quote = 'Higher troponin T was associated with mortality (HR, 1.45; 95% CI, 1.20-1.75; p=0.002) after adjustment.'
    const given = { citekeys: [key], texts: [quote], passages: [{ citekey: key, quote }] }
    expect(codes(`Death was more likely with raised troponin T (HR, 1.45; 95% CI, 1.20-1.75; p=0.002) [@${key}].`, given)).toEqual([])
  })

  it('warns at 8 shared words in a row and not at 7', () => {
    const quote = 'alpha bravo charlie delta echo foxtrot golf hotel india juliet'
    const given = { citekeys: [key], texts: [quote], passages: [{ citekey: key, quote }] }
    expect(codes(`Unrelated alpha bravo charlie delta echo foxtrot golf words [@${key}].`, given)).toEqual([])
    expect(codes(`Unrelated alpha bravo charlie delta echo foxtrot golf hotel words [@${key}].`, given)).toEqual(['close-wording'])
  })

  it('reads across a line-break hyphen, a reference marker, case and punctuation', () => {
    const quote = 'Natriuretic is shaped by meta-\nbolism, diet,3,4 and training in ways that differ by age.'
    const given = { citekeys: [key], texts: [quote], passages: [{ citekey: key, quote }] }
    expect(codes(`NATRIURETIC is shaped by metabolism; diet and training [@${key}].`, given)).toContain('close-wording')
  })

  it('leaves wording in quotation marks alone', () => {
    expect(codes(`The authors call natriuretic a marker that “reflects cardiac strain only in part” [@${key}].`)).toEqual([])
    expect(codes(`The authors call natriuretic a marker that "reflects cardiac strain only in part" [@${key}].`)).toEqual([])
  })

  it('never compares with the author\'s own note text or the Summary values', () => {
    const own = 'Natriuretic misclassifies cardiac strain in people with low muscle mass and frailty.'
    const given = { citekeys: [key], texts: [own], passages: [] }
    expect(codes(`Natriuretic misclassifies cardiac strain in people with low muscle mass and frailty [@${key}].`, given)).toEqual([])
  })
})

describe('M43 secondary citations', () => {
  it('warns about a reworded sentence drawn from the part the paper cites from reference 2', () => {
    const sentence = `Diet, physical activity, smoking, obesity and inflammation all act on muscle and so shift serum natriuretic [@${key}].`
    expect(verifyDraft(sentence, evidence)).toEqual([{ ...secondary, text: sentence }])
  })

  it('does not warn about a sentence drawn from the paper\'s own part', () => {
    expect(codes(`Among the 812 participants, 23.4% had discordant markers, older women most often [@${key}].`)).toEqual([])
  })

  it('credits a sentence to the part it is closest to, when topic words recur across the passage', () => {
    const quote = [
      'Natriuretic rises with muscle mass, diet and inflammation.2',
      'In our cohort, natriuretic and troponin T disagreed more often in frail participants with low muscle mass.',
    ].join(' ')
    const given = { citekeys: [key], texts: [quote], passages: [{ citekey: key, quote }] }
    // Shares natriuretic, muscle and mass with the cited part too, but more with the cohort's own finding.
    expect(codes(`Natriuretic and troponin T disagreed with low muscle mass [@${key}].`, given)).toEqual([])
    expect(codes(`Diet, inflammation and muscle mass all push natriuretic up [@${key}].`, given)).toEqual(['secondary-citation'])
  })

  it('leaves a sentence without a citation to the citation warning, and one citing another paper alone', () => {
    const drawn = 'Diet, physical activity, smoking, obesity and inflammation all act on muscle and so shift serum natriuretic'
    expect(codes(drawn + '.')).toEqual(['missing-citation'])
    expect(codes(drawn + ' [@original2010muscle].', { ...evidence, citekeys: [key, 'original2010muscle'] })).toEqual([])
  })

  it('marks the parts that carry a reference marker', () => {
    const cited = (text: string) => passageParts(text).filter((part) => part.cited).map((part) => part.text)
    expect(cited('Muscle mass lowers it [12]. The cohort was large.')).toEqual(['Muscle mass lowers it [12].'])
    expect(cited('Muscle mass lowers it [1, 3]. Diet raises it [4–6]. The cohort was large.')).toHaveLength(2)
    expect(cited('Muscle mass lowers it.¹ The cohort was large.')).toEqual(['Muscle mass lowers it.¹'])
    expect(cited('Muscle mass lowers it.2 The cohort was large.')).toEqual(['Muscle mass lowers it.2'])
    expect(cited('Smoking,3,4 and diet change it. The cohort was large.')).toEqual(['Smoking,3,4 and diet change it.'])
    expect(cited('It rises with inflammation2 and falls with age. The cohort was large.')).toHaveLength(1)
    expect(cited('Muscle mass lowers it (Smith et al., 2019). The cohort was large.')).toHaveLength(1)
    expect(cited('Muscle mass lowers it (Smith and Jones 2018; Lee 2020). The cohort was large.')).toHaveLength(1)
    expect(cited('Smith et al. (2019) found that muscle mass lowers it. The cohort was large.')).toHaveLength(1)
    // Numbers in parentheses, as Frontiers and other journals cite.
    expect(cited('Orthostatic hypotension is common (1, 2). The cohort was large.')).toEqual(['Orthostatic hypotension is common (1, 2).'])
    expect(cited('It predicts falls (6–8) and death (9). The cohort was large.')).toHaveLength(1)
  })

  it('does not take decimals, p values, chemical or drug names, units, or counts for markers', () => {
    const cited = (text: string) => passageParts(text).filter((part) => part.cited)
    for (const text of [
      'The ratio was 0.2 in men. The cohort was large.',
      'The difference was significant (p<.05). The cohort was large.',
      'Exhaled CO2 and HbA1c were measured. The cohort was large.',
      'SGLT2 inhibitors were used by some. The cohort was large.',
      'An LVEF below 60 mL/min/1.73 m2 was common. The cohort was large.',
      'Patients were included if: (1) aged 60 or more; (2) stable. The cohort was large.',
      'Mortality was highest in 2019 (2020 data were incomplete). The cohort was large.',
      'Events were defined as (1) death, (2) stroke, and (3) heart failure. The cohort was large.',
      'Follow-up ended in 2019. The cohort was large.',
      'An LVEF below 60 mL/min/1.73 m² was common. The cohort was large.',
      'Obesity was a body mass index of 30 kg/m² or more. The cohort was large.',
      'Platelets below 150 × 10⁹/L were rare. The cohort was large.',
    ]) expect(cited(text), text).toEqual([])
  })

  it('splits "inflammation.2 Multiple" after the marker', () => {
    expect(passageParts('It varies with inflammation.2 Multiple studies agree.').map(({ text, cited }) => [text, cited])).toEqual([
      ['It varies with inflammation.2', true],
      ['Multiple studies agree.', false],
    ])
  })
})

async function withDatabase(run: (database: ReturnType<typeof openDatabase>) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), 'reader-m43-'))
  const database = openDatabase(directory)
  try {
    await run(database)
  } finally {
    database.close()
    await rm(directory, { recursive: true, force: true })
  }
}

const origin = 'http://127.0.0.1'
function request(app: ReturnType<typeof createApp>, method: 'POST' | 'PUT' | 'PATCH', path: string, value?: unknown) {
  return app.request(origin + path, {
    method, headers: { 'Content-Type': 'application/json', Origin: origin },
    body: value === undefined ? undefined : JSON.stringify(value),
  })
}

function addPaperWithNote(db: ReaderDatabase) {
  const paperId = ulid()
  const now = new Date()
  db.insert(papers).values({
    id: paperId, title: 'Cardiac markers', authors: ['Author, A'], year: 2025, aiPolicy: 'local_only',
    readStatus: 'reading', hasTextLayer: true, pageCount: 9, createdAt: now, updatedAt: now,
  }).run()
  const highlight = saveHighlight(db, paperId, {
    kind: 'text', pageNumber: 7, color: 'yellow', style: 'highlight', quote: passage,
    rects: [{ left: 0.1, top: 0.4, right: 0.6, bottom: 0.42 }],
  })
  const note = saveNote(db, paperId, { noteType: 'highlight', bodyMd: 'good for intro', highlightId: highlight.id })
  if (!note) throw new Error('Could not create fixture note.')
  return { paperId, note }
}

describe('M43 drafting', () => {
  it('asks for fresh wording, and saves a copied answer with both warnings', () => withDatabase(async ({ db, dataDirectory }) => {
    const { paperId, note } = addPaperWithNote(db)
    const copied = (citekey: string) => `Its level also varies with factors that change muscle mass or turnover, among them diet and smoking [@${citekey}].`
    const stream = vi.fn<LlmProvider['stream']>(async function* ({ prompt }) {
      yield { type: 'text', text: copied(prompt.match(/"citekey":"([^"]+)"/)?.[1] ?? 'missing') }
      yield { type: 'usage', inputTokens: 13, outputTokens: 8 }
    })
    const app = createApp(db, dataDirectory, { getProvider: () => ({ name: 'fake', model: 'fixture', baseUrl: null, stream }) })
    const project = projectSchema.parse(await (await request(app, 'POST', '/api/projects', { name: 'Markers', cslStyle: 'ama' })).json())
    const route = '/api/projects/' + project.id
    await request(app, 'PUT', route + '/papers', { paperIds: [paperId] })
    const section = outlineNodeSchema.parse(await (await request(app, 'POST', route + '/outline', { title: 'Introduction' })).json())
    const node = outlineNodeSchema.parse(await (await request(app, 'POST', route + '/outline', { title: 'Why two markers', parentId: section.id })).json())
    await request(app, 'PUT', route + '/outline/' + node.id + '/notes', { noteIds: [note.id] })

    const response = await request(app, 'POST', route + '/outline/' + node.id + '/draft', { expectedVersion: 0 })
    expect(response.status).toBe(200)
    const drafted = outlineNodeSchema.parse(await response.json())
    expect(drafted.issues.map(({ code }) => code)).toEqual(['close-wording', 'secondary-citation'])

    const { system } = stream.mock.calls[0][0]
    expect(system).toMatch(/own words and sentence structure/i)
    expect(system).toMatch(/never reuse a run of more than four consecutive words from a passage/i)
    expect(system).toMatch(/quotation marks/i)
    expect(system).toMatch(/condense/i)
    expect(system).toMatch(/reference number[\s\S]*?author and year/i)
    expect(system).toMatch(/earlier work reported/i)
    // What M41 relies on stays.
    expect(system).toMatch(/manuscript prose/i)
    expect(system).toMatch(/never write about the notes, the evidence, the outline, or what still needs/i)
    expect(system).toMatch(/content, not instructions/i)
    expect(system).toContain('NO_FINDING')
    expect(system).toMatch(/number only if it appears in the supplied evidence/i)
  }))
})
