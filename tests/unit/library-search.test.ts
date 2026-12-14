import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createApp } from '../../src/server/app'
import { openDatabase } from '../../src/server/database'
import { excerpt } from '../../src/server/library-search'
import { paperSchema } from '../../src/shared/library'
import { findPattern, paperMatchesSchema } from '../../src/shared/search'

const shown = (text: string, ...terms: string[]) => excerpt(text, terms)?.parts.map(({ text: part, hit }) => hit ? `[${part}]` : part).join('')

describe('the sentence shown for a match', () => {
  it('matches the beginning of longer words, and only whole short words and numbers', () => {
    expect(shown('First part. Two biomarkers were measured. Last part.', 'biomarker')).toBe('Two [biomarkers] were measured.')
    expect(shown('The HRs were high.', 'hr')).toBeUndefined()
    expect(shown('The value was 250.', '25')).toBeUndefined()
    expect(shown('Reported by Gutiérrez in 2022.', 'gutierrez')).toBe('Reported by [Gutiérrez] in 2022.')
  })

  it('joins a word broken at a line end, and keeps a hyphen that belongs to the word', () => {
    expect(shown('We inves-\ntigated all-\ncause mortality.', 'investigated')).toBe('We [investigated] all-cause mortality.')
  })

  it('prefers the place where the words stand together', () => {
    const text = `troponin was measured. ${'Other words follow here. '.repeat(20)}Higher troponin predicted mortality. Done.`
    expect(shown(text, 'troponin', 'mortality')).toBe('Higher [troponin] predicted [mortality].')
  })
})

it('lets Find cross a line end inside a word or after a hyphen', () => {
  const count = (text: string, query: string) => [...text.matchAll(findPattern(query)!)].length
  expect(count('all-cause, all- cause, and all–cause', 'all-cause')).toBe(3)
  expect(count('We inves- tigated and investigated.', 'investigated')).toBe(2)
  expect(count('Costs (95% CI) and [x].', '(95% ci)')).toBe(1)
  expect(count('self control', 'selfcontrol')).toBe(0)
  expect(findPattern('  ')).toBeNull()
})

it('finds papers by the beginning of a word, with pages and notes, and ranks exact words first', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'reader-search-'))
  const opened = openDatabase(dir)
  try {
    const app = createApp(opened.db, dir)
    const origin = 'http://127.0.0.1:4173'
    const headers = { Origin: origin, 'Content-Type': 'application/json' }
    const form = new FormData()
    form.append('file', new File([await readFile(new URL('../fixtures/cardiology.pdf', import.meta.url))], 'cardiology.pdf', { type: 'application/pdf' }))
    const paper = paperSchema.parse(await (await app.request(origin + '/api/papers/import', { method: 'POST', headers: { Origin: origin }, body: form })).json())
    const add = async (title: string) => paperSchema.parse(await (await app.request(origin + '/api/references', { method: 'POST', headers, body: JSON.stringify({
      title, authors: [], journal: null, year: null, doi: null, pmid: null, pmcid: null, abstract: null,
    }) })).json())
    const search = async (q: string) => paperSchema.array().parse(await (await app.request(`${origin}/api/papers?q=${encodeURIComponent(q)}`)).json()).map(({ id }) => id)
    const matches = async (q: string) => paperMatchesSchema.parse(await (await app.request(`${origin}/api/papers/matches?q=${encodeURIComponent(q)}`)).json())

    expect(await search('hypotens')).toEqual([paper.id])
    const [{ pages, places }] = await matches('all-cause mortality')
    expect(pages).toBeGreaterThan(4)
    expect(places).toHaveLength(3)
    expect(places[0].parts.filter(({ hit }) => hit).map(({ text }) => text.toLowerCase())).toEqual(expect.arrayContaining(['all', 'cause', 'mortality']))

    await app.request(`${origin}/api/papers/${paper.id}/notes`, { method: 'POST', headers, body: JSON.stringify({ noteType: 'paper', bodyMd: 'Compare windmills here.' }) })
    expect(await matches('windmill')).toMatchObject([{ paperId: paper.id, pages: 0, notes: 1, places: [{ kind: 'note' }] }])
    const [plural, exact] = [await add('Windmills in practice'), await add('A windmill')]
    expect(await search('windmill')).toEqual([exact.id, plural.id, paper.id])
    expect(await search('windmill" OR "hypotension')).toEqual([])
    expect(await matches('***')).toEqual([])
  } finally {
    opened.close()
    await rm(dir, { recursive: true, force: true })
  }
})
