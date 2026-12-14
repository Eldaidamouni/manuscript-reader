import { readFile } from 'node:fs/promises'
import type { PDFDocumentProxy } from 'pdfjs-dist'
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs'
import { expect, it } from 'vitest'

import { captionsIn, findCaptions, linkAt, readPageLinks, referenceAt } from '../../src/client/pdfPlaces'

type Piece = Parameters<typeof captionsIn>[0][number]
const line = (str: string, y: number, { font = 'body', height = 9, hasEOL = true } = {}): Piece =>
  ({ str, fontName: font, height, hasEOL, transform: [height, 0, 0, height, 40, y] })
const labels = (items: Piece[], linked = false) => captionsIn(items, () => linked).map(({ label, title }) => [label, title])

it('tells captions from sentences that mention a table', () => {
  expect(labels([line('Results follow.', 700), line('Table 2 Cardiovascular mortality by tertile', 680, { font: 'bold' })]))
    .toEqual([['Table 2', 'Cardiovascular mortality by tertile']])
  // In the body type, only a link to the place makes it a caption.
  const same = [line('Results follow.', 700), line('Fig. 3. Survival by group', 680)]
  expect(labels(same)).toEqual([])
  expect(labels(same, true)).toEqual([['Figure 3', 'Survival by group']])
  for (const text of ['Table 1). Moreover, HDL was lower', 'Table 2 shows the baseline data', 'Table S2.', 'Tables were reviewed']) {
    expect(labels([line('as shown in (', 700), line(text, 690, { font: 'bold' })]), text).toEqual([])
  }
  expect(labels([line('see (', 700, { hasEOL: false }), line('Table 1 in bold', 700, { font: 'bold' })])).toEqual([])
})

it('reads a label above its title and stops before the table itself', () => {
  expect(labels([line('FIGURE 1', 300), line('Flowchart of the study.', 290), line('Hu et al.', 200)])).toEqual([['Figure 1', 'Flowchart of the study.']])
  expect(labels([line('Table 4 Mortality in both', 300, { font: 'bold' }), line('cohorts', 289, { font: 'bold' }), line('No CAD Stable CAD', 262)]))
    .toEqual([['Table 4', 'Mortality in both cohorts']])
  expect(labels([line('Supplementary Table S3 Extra models', 300, { font: 'bold' })])).toEqual([['Supplementary Table S3', 'Extra models']])
})

it('finds every figure, table, and link in a real paper', async () => {
  const data = new Uint8Array(await readFile(new URL('../fixtures/cardiology.pdf', import.meta.url)))
  const pdf = await getDocument({ data, verbosity: 0 }).promise as unknown as PDFDocumentProxy
  const captions = await findCaptions(pdf, (page) => readPageLinks(pdf, page))
  expect(captions.map(({ label, place }) => [label, place.pageNumber])).toEqual([
    ['Figure 1', 2], ['Table 1', 4], ['Figure 2', 5], ['Table 2', 6], ['Table 3', 7], ['Table 4', 7], ['Figure 3', 7], ['Figure 4', 8],
  ])
  const links = await readPageLinks(pdf, 2)
  const figure = links.find(({ place }) => place?.pageNumber === 2)
  expect(figure?.place?.region.bottom).toBeGreaterThan(0.9)
  const reference = links.find(({ place }) => place?.pageNumber === 10)
  if (!reference) throw new Error('No link to a reference was found.')
  const { left, right, top, bottom } = reference.region
  expect(linkAt(links, (left + right) / 2, (top + bottom) / 2)).toBe(reference)
  // Each link shows the reference with the number it is printed with, and only that one.
  expect(links.flatMap(({ place }) => place?.label ?? []).slice(0, 4)).toEqual(['Reference 1', 'Reference 2', 'Reference 3', 'Reference 4'])
  const third = links.find(({ place }) => place?.label === 'Reference 3')?.place
  expect(third && third.region.bottom - third.region.top).toBeLessThan(0.06)
  expect(linkAt(links, 0.5, 0.001)).toBeUndefined()
  expect(links.every(({ url }) => !url || /^https?:/.test(url))).toBe(true)
})

it('names a reference only when it is certain', () => {
  const at = { left: 0, right: 0.45, top: 0.2 }
  const printed = (text: string, top: number, left = 0.1) => ({ text, left, right: left + 0.35, top, bottom: top + 0.012 })
  const list = [printed('3. Tsao CW. Heart disease.', 0.2), printed('Circulation. 2023.', 0.215), printed('4. Chen Y. 2018.', 0.23)]
  expect(referenceAt(list, at)).toMatchObject({ number: 3 })
  expect(referenceAt(list, at)?.region.bottom).toBeLessThan(0.232)
  // A link between two entries follows the number in its name.
  expect(referenceAt(list, { ...at, top: 0.21 })).toMatchObject({ number: 3 })
  expect(referenceAt([...list, printed('5. Yasa E. 2019.', 0.245)], { ...at, top: 0.21, named: 4 })).toMatchObject({ number: 4 })
  expect(referenceAt([printed('10.1001/jama.2017.2914', 0.2), printed('11. Text 2017.', 0.215)], at)).toBeUndefined()
  // The other column, a section heading, and a lone number are not the reference.
  expect(referenceAt(list.map((line) => ({ ...line, left: 0.55, right: 0.9 })), at)).toBeUndefined()
  expect(referenceAt([printed('3 Results', 0.2), printed('Text follows.', 0.22), printed('4 Discussion', 0.5)], at)).toBeUndefined()
  expect(referenceAt([printed('12 months after 2010, risk was higher', 0.2)], at)).toBeUndefined()
})
