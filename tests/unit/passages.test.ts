import { expect, it } from 'vitest'

import { quotation } from '../../src/shared/passages'

const paper = { title: 'HDL', authors: ['G. Silbernagel', 'B. Schottker', 'S. Appelbaum'], year: 2013 }
const page = (text: string) => [{ pageNumber: 5, text }]

it('quotes a passage with its study and the printed page number', () => {
  expect(quotation(paper, 'A plain  sentence.', 5, '3567', page('A plain sentence.')))
    .toEqual({ text: '“A plain sentence.” (Silbernagel et al. 2013, p. 3567)', corrected: false })
  expect(quotation({ ...paper, authors: [], year: null }, 'Text', 5, undefined, []).text).toBe('“Text” (HDL, PDF p. 5)')
  expect(quotation(paper, 'called “good” cholesterol', 5, '1', []).text).toContain("“called 'good' cholesterol”")
})

it('joins split words, keeps real compounds, and reports corrected symbols', () => {
  const text = 'The evi-\ndence was self-\nreported. Other evidence agreed.'
  expect(quotation(paper, 'The evi- dence was self- reported.', 5, '1', page(text)).text).toContain('“The evidence was self- reported.”')
  const misread = 'interaction (P ¼ 0.007) and P , 0.05 in 62.6 + 10.6 years'
  expect(quotation(paper, misread, 5, '1', page(misread))).toEqual({
    text: '“interaction (P = 0.007) and P < 0.05 in 62.6 ± 10.6 years” (Silbernagel et al. 2013, p. 1)', corrected: true,
  })
  expect(quotation(paper, 'no symbols here', 5, '1', page(misread)).corrected).toBe(false)
})
