import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { expect, it } from 'vitest'

import { paperSchema } from '../../src/shared/library'
import { createApp } from '../../src/server/app'
import { openDatabase } from '../../src/server/database'
import { labelLineNumberedManuscripts } from '../../src/server/pdf-library'
import { lineNumbered } from '../../src/server/pdf'
import { pages, papers } from '../../src/server/schema'
import { textPdf } from './text-pdf'

// The first pages of a submitted manuscript as Reader stores them: each line ends (or starts) with its number,
// numbering goes on across pages, and blank numbered lines are left as the number alone.
const manuscript = [
  ['1', 'Blood Pressure versus Heart Rate as Markers of Risk 1', '2', 'Ann Zed, MSc a, Bo Yi, PhD a,b 3', 'Mia Lee, MD a 4', '5', '6',
    'a Centre for Prevention, Department of Medicine, 7', 'University Health Centre, 1001 Main Street 8', 'b School of Public Health, 9', '10', '11',
    'Short title: Blood pressure 12', 'Word count: 3141 13', ...Array.from({ length: 10 }, (_, index) => `Corresponding author line ${index + 1} ${index + 14}`)].join('\n'),
  ['2', 'Clinical Perspective: 24', 'Blood pressure is a strong predictor of risk. However, 25', 'few data compare the two for this purpose. 26',
    'Moreover, the risk has been attributed to 27', 'other causes, which we examine here. 28', '29', 'Methods 30', 'We followed 924 adults. 31'].join('\n'),
]
// The same numbering at the start of each line.
const leading = Array.from({ length: 20 }, (_, index) => `${index + 1} A line of the manuscript text that goes on.`).join('\n')
// A typeset journal page: numbers here and there, a numbered reference list, a table, but no run of line numbers.
const journal = [
  'Effect of blood pressure on long-term outcomes in 924 older adults', 'Original Research PUBLISHED 12 April 2024',
  'In 2010, 263 of 924 patients had the condition 1', 'and 412 died 2', 'over 7 years 5', 'Table 1 Characteristics 3',
  'Age 72 4', 'Men 600 6', '1. Zed A. A trial. J Example. 2020;3:10-19.', '2. Lee M. A cohort. Age. 2018;1:1-9.',
  '3. Yi B. A registry. Heart. 2016;5:1-9.', '4. Fox E. A study. Heart. 2015;2:3-4.', 'Volume 11 | Article 1342379',
].join('\n')

it('recognises a manuscript by its line numbers, running on across pages, at either end of the line (M69)', () => {
  expect(lineNumbered(manuscript)).toBe(true)
  expect(lineNumbered([leading])).toBe(true)
  expect(lineNumbered([journal, journal])).toBe(false)
  // A long numbered list of affiliations: its numbers run on, but the lines an affiliation wraps onto carry none.
  const affiliations = Array.from({ length: 20 }, (_, index) => `${index + 1} Department of Medicine, University Hospital number ${index + 1},\nCity, Country`).join('\n')
  expect(lineNumbered([affiliations])).toBe(false)
  // Too few numbered lines to tell.
  expect(lineNumbered([manuscript[0].split('\n').slice(0, 8).join('\n')])).toBe(false)
  expect(lineNumbered([])).toBe(false)
  // Only the first three pages are read.
  expect(lineNumbered([journal, journal, journal, leading])).toBe(false)
})

it('labels a line-numbered PDF on import, and the line-numbered papers already in the library when Reader starts (M69)', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'reader-m69-'))
  const { db, close } = openDatabase(directory)
  try {
    const app = createApp(db, directory)
    const origin = 'http://127.0.0.1'
    const upload = async (lines: string[]) => {
      const form = new FormData()
      form.append('file', new File([new Uint8Array(textPdf(lines))], 'paper.pdf', { type: 'application/pdf' }))
      return paperSchema.parse(await (await app.request(origin + '/api/papers/import', { method: 'POST', headers: { Origin: origin }, body: form })).json())
    }
    const numbered = await upload(leading.split('\n'))
    expect(numbered.acceptedManuscript).toBe(true)
    const typeset = await upload(journal.split('\n'))
    expect(typeset.acceptedManuscript).toBe(false)

    // A paper imported before M69: its stored text is line-numbered, but it was not labelled.
    db.update(papers).set({ acceptedManuscript: false }).where(eq(papers.id, numbered.id)).run()
    expect(labelLineNumberedManuscripts(db)).toBe(1)
    const flag = (id: string) => db.select({ flag: papers.acceptedManuscript }).from(papers).where(eq(papers.id, id)).get()?.flag
    expect(flag(numbered.id)).toBe(true)
    expect(flag(typeset.id)).toBe(false)
    // Run again, nothing changes.
    expect(labelLineNumberedManuscripts(db)).toBe(0)
    expect(db.select().from(pages).all().length).toBeGreaterThan(0)
  } finally {
    close()
    await rm(directory, { recursive: true, force: true })
  }
})
