import { describe, expect, it } from 'vitest'

import {
  checkHash,
  manuscriptSentences,
  sentenceHash,
  studySentences,
  verifyManuscript,
  verifyPolish,
  verifyProposal,
  type PaperEvidence,
} from '../../src/server/verify-manuscript'

const jones: PaperEvidence = { citekey: 'jones2020', texts: ['Jones found an HR of 1.45 in 900 adults.'], passages: [] }
const smith: PaperEvidence = { citekey: 'smith2021', texts: ['Smith followed 2,400 adults for 8 years.'], passages: [] }
const inker: PaperEvidence = { citekey: 'inker2021', texts: ['The CKD-EPI equation without race.'], passages: [] }
const papers = [jones, smith, inker]
const codes = (markdown: string, given = papers) => verifyManuscript(markdown, { papers: given }).map(({ code }) => code)

// The owner's M43 case, in neutral words: the passage's second sentence is the paper citing its reference 2.
const passage = [
  'Serum aldosterone reflects atrial function only in part.',
  'Its level also varies with factors that change muscle mass or turnover, among them diet, physical activity, smoking, obesity and inflammation.2',
  'Several cohorts have since reported that troponin C depends less on muscle mass and predicts cardiovascular events more closely.',
].join(' ')
const markers: PaperEvidence = { citekey: 'author2025markers', texts: [passage], passages: [passage] }

describe('M53 manuscript sentences', () => {
  it('keeps each sentence\'s place in the text after a heading and with accented letters', () => {
    const markdown = '## Introduction\n\nCafé owners drank more [@jones2020]. Risk rose.\n\n## Méthodes\n\nWe enrolled 5,000 adults.\n'
    const sentences = manuscriptSentences(markdown)
    expect(sentences.map(({ text, start, end }) => [text, markdown.slice(start, end)])).toEqual([
      ['Café owners drank more [@jones2020].', 'Café owners drank more [@jones2020].'],
      ['Risk rose.', 'Risk rose.'],
      ['We enrolled 5,000 adults.', 'We enrolled 5,000 adults.'],
    ])
    expect(sentences.map(({ section }) => section)).toEqual(['Introduction', 'Introduction', 'Méthodes'])
  })

  it('gives a third-level heading to the section above it, and treats the listed headings as the author\'s own study', () => {
    const markdown = [
      '# Title', 'Before any section.', '## 2. Materials and Methods', 'Text one.', '### Statistical analysis', 'Text two.',
      '## Results:', 'Text three.', '## Discussion', 'Text four.', '### Strengths', 'Text five.', '## Conclusions', 'Text six.',
    ].join('\n')
    expect(manuscriptSentences(markdown).map(({ section, kind }) => [section, kind])).toEqual([
      [null, 'literature'],
      ['2. Materials and Methods', 'methods'],
      ['2. Materials and Methods', 'methods'],
      ['Results:', 'results'],
      ['Discussion', 'literature'],
      ['Discussion', 'literature'],
      ['Conclusions', 'conclusion'],
    ])
    // Text pasted with Windows line endings keeps its headings.
    expect(manuscriptSentences('## Methods\r\nWe enrolled 5,000 adults.\r\n').map(({ kind }) => kind)).toEqual(['methods'])
  })
})

describe('M57 review: the owner\'s own sections fail closed', () => {
  const kinds = (markdown: string) => manuscriptSentences(markdown).map(({ text, kind }) => [text, kind])

  it('treats any heading about methods, results, statistics or the study design as the owner\'s own text', () => {
    for (const heading of ['Statistical methods', 'Material and methods', 'Methods and materials', 'Method', 'Study design', '3.1 Statistical Analysis Plan']) {
      expect(kinds(`## ${heading}\n\nWe enrolled 5,000 adults.\n`), heading).toEqual([['We enrolled 5,000 adults.', 'methods']])
    }
    for (const heading of ['Results and discussion', 'Main results']) {
      expect(kinds(`## ${heading}\n\nThe HR was 1.32.\n`), heading).toEqual([['The HR was 1.32.', 'results']])
    }
    for (const heading of ['Introduction', 'Background', 'Discussion', 'Limitations', 'Strengths and limitations']) {
      expect(kinds(`## ${heading}\n\nRisk rose.\n`), heading).toEqual([['Risk rose.', 'literature']])
    }
  })

  it('treats a bold-line heading and a first-level heading about the owner\'s study as theirs, until the next heading', () => {
    expect(kinds([
      '## Main text', 'Risk rose.', '**Methods**', 'We enrolled 5,000 adults.', '__Results:__', 'The HR was 1.32.',
      '**Discussion**', 'Others agree.', '# Methods', 'We used Cox models.', '## Discussion', 'Risk rose again.',
    ].join('\n'))).toEqual([
      ['Risk rose.', 'literature'],
      ['We enrolled 5,000 adults.', 'methods'],
      ['The HR was 1.32.', 'results'],
      ['Others agree.', 'literature'],
      ['We used Cox models.', 'methods'],
      ['Risk rose again.', 'literature'],
    ])
    // In a page built from bold lines, an ordinary bold sub-heading keeps the owner's text theirs; a literature section ends it.
    expect(kinds([
      '## Main text', '**Methods**', 'We enrolled 5,000 adults.', '**Outcomes**', 'Death was the outcome.',
      '**Results**', '**Baseline characteristics**', 'The HR was 1.32.', '### Subgroups', 'It held in women.', '**Grip strength**', 'It fell by 4.1 kg.',
      '**Limitations**', 'Our numbers were small.',
    ].join('\n'))).toEqual([
      ['We enrolled 5,000 adults.', 'methods'],
      ['Death was the outcome.', 'methods'],
      ['The HR was 1.32.', 'results'],
      ['It held in women.', 'results'],
      ['It fell by 4.1 kg.', 'results'],
      ['Our numbers were small.', 'literature'],
    ])
    // Emphasis inside a heading does not hide it.
    expect(kinds('## _Results_\n\nThe HR was 1.32.\n')).toEqual([['The HR was 1.32.', 'results']])
    // A sub-heading never turns the owner's own section into literature.
    expect(kinds('## Results\n\n**Key findings**\n\nThe HR was 1.32.\n\n### Sensitivity\n\nIt held.\n')).toEqual([
      ['The HR was 1.32.', 'results'],
      ['It held.', 'results'],
    ])
    // The section name is still the "## " heading's, so plans and prompts keep keying on it.
    expect(manuscriptSentences('## Main text\n**Methods**\nWe enrolled 5,000 adults.\n').map(({ section }) => section)).toEqual(['Main text'])
  })
})

describe('M53 manuscript checks', () => {
  it('asks no citation for the author\'s own Methods, and one for the same sentence in the Introduction', () => {
    expect(codes('## Methods\nWe enrolled 5,000 participants.')).toEqual([])
    expect(codes('## Introduction\nWe enrolled 5,000 participants.')).toContain('missing-citation')
  })

  it('checks a sentence about the author\'s study in the Discussion against their Results', () => {
    const results = '## Results\nThe HR was 1.32 (95% CI, 1.10-1.58).\n\n'
    expect(codes(results + '## Discussion\nIn our cohort, the HR was 1.32.')).toEqual([])
    const missing = verifyManuscript('## Results\nThe HR was 1.40.\n\n## Discussion\nIn our cohort, the HR was 1.32.', { papers })
    expect(missing).toEqual([expect.objectContaining({ code: 'not-in-your-results', text: '1.32' })])
    expect(codes('## Discussion\nOur understanding is that risk rises with age.')).toEqual(['missing-citation'])
  })

  it('accepts a number in the Discussion when the cited paper has it', () => {
    expect(codes('## Results\nThe HR was 1.40.\n\n## Discussion\nIn our cohort, as in Jones, the HR was 1.45 [@jones2020].')).toEqual([])
  })

  it('scopes numbers to the papers the sentence cites', () => {
    expect(codes('## Introduction\nThe HR was 1.45 [@jones2020].')).toEqual([])
    const issues = verifyManuscript('## Introduction\nThe HR was 1.45 [@smith2021].', { papers })
    expect(issues).toEqual([expect.objectContaining({ code: 'unsupported-number', text: '1.45' })])
  })

  it('flags a citation of a paper outside the project', () => {
    expect(verifyManuscript('## Introduction\nRisk rose [@x].', { papers })).toEqual([
      expect.objectContaining({ code: 'not-in-project', text: 'x', message: 'Citation @x is not a paper in this project.' }),
    ])
    expect(codes('## Methods\nWe used the method of [@x].')).toEqual(['not-in-project'])
  })

  it('leaves a cited method with a year in the Methods alone', () => {
    expect(codes('## Methods\nWe estimated atrial function with the 2021 CKD-EPI equation [@inker2021].')).toEqual([])
  })

  it('still warns about copied wording and a secondary citation, as in M43', () => {
    const copied = 'Serum aldosterone reflects atrial function only in part [@author2025markers].'
    expect(codes('## Introduction\n' + copied, [markers])).toEqual(['close-wording'])
    const secondary = 'Diet, physical activity, smoking, obesity and inflammation all act on muscle and so shift serum aldosterone [@author2025markers].'
    expect(codes('## Introduction\n' + secondary, [markers])).toEqual(['secondary-citation'])
    // Copied wording in the author's own sections is still copied wording.
    expect(codes('## Methods\n' + copied, [markers])).toEqual(['close-wording'])
  })

  it('compares wording only with the papers the sentence cites', () => {
    expect(codes('## Introduction\nSerum aldosterone reflects atrial function only in part [@jones2020].', [markers, jones])).toEqual([])
  })

  it('flags Abstract numbers that are not in the Methods or Results', () => {
    const markdown = '## Abstract\nAmong 5,000 adults, the HR was 1.32.\n\n## Methods\nWe enrolled 5,000 adults.\n\n## Results\nThe HR was 1.30.'
    expect(verifyManuscript(markdown, { papers })).toEqual([expect.objectContaining({ code: 'not-in-your-results', text: '1.32' })])
  })

  it('gives each warning its place in the text and a hash, and honours "I checked this" and "about my study"', () => {
    const markdown = '## Introduction\n\nRisk rose with age.\n\n## Discussion\n\nWe think risk rises with age.\n'
    const [first, second] = verifyManuscript(markdown, { papers })
    expect(markdown.slice(first.start, first.end)).toBe('Risk rose with age.')
    expect(markdown.slice(second.start, second.end)).toBe('We think risk rises with age.')
    expect(first.hash).toBe(checkHash('missing-citation', 'Risk rose with age.', 'Risk rose with age.'))
    expect(first.hash).toMatch(/^[a-f0-9]{64}$/u)
    expect(first.hash).not.toBe(second.hash)

    const checked = verifyManuscript(markdown, { papers, dismissed: new Set([first.hash]) })
    expect(checked.map(({ dismissed }) => dismissed)).toEqual([true, false])
    // Editing one word brings the warning back.
    expect(verifyManuscript(markdown.replace('rose', 'grew'), { papers, dismissed: new Set([first.hash]) })[0].dismissed).toBe(false)

    const own = new Map([[sentenceHash('We think risk rises with age.'), 'own' as const]])
    expect(verifyManuscript(markdown, { papers, overrides: own }).map(({ code, text }) => [code, text])).toEqual([
      ['missing-citation', 'Risk rose with age.'],
    ])
    const literature = new Map([[sentenceHash('In our cohort, the HR was 1.32.'), 'literature' as const]])
    expect(codes('## Results\nThe HR was 1.32.\n\n## Discussion\nIn our cohort, the HR was 1.32.')).toEqual([])
    expect(verifyManuscript('## Results\nThe HR was 1.32.\n\n## Discussion\nIn our cohort, the HR was 1.32.', { papers, overrides: literature })
      .map(({ code }) => code)).toEqual(['missing-citation', 'unsupported-number'])
  })
})

describe('M53 proposal checks', () => {
  it('flags a citation whose evidence was not sent with the request', () => {
    expect(verifyProposal('The HR was 1.45 [@jones2020].', { units: [jones] })).toEqual([])
    expect(verifyProposal('Adults were followed for 8 years [@smith2021].', { units: [jones] })).toEqual([
      expect.objectContaining({ code: 'unknown-citekey', text: 'smith2021' }),
      expect.objectContaining({ code: 'unsupported-number', text: '8' }),
    ])
  })

  it('lets a sentence about the author\'s study go uncited when its numbers are in their Results', () => {
    expect(verifyProposal('In our cohort, the HR was 1.32.', { units: [jones], ownText: 'The HR was 1.32.' })).toEqual([])
    expect(verifyProposal('In our cohort, the HR was 1.32.', { units: [jones] })).toEqual([
      expect.objectContaining({ code: 'not-in-your-results', text: '1.32' }),
    ])
  })
})

describe('M53 rewording guard', () => {
  it('flags a changed number and a dropped citation, and lets reordered words pass', () => {
    const before = 'The HR was 1.45 in 900 adults [@a; @b].'
    expect(verifyPolish(before, 'In 900 adults, the HR was 1.45 [@b; @a].')).toEqual([])
    expect(verifyPolish(before, 'The HR was 1.5 in 900 adults [@b].')).toEqual([
      expect.objectContaining({ code: 'changed-number', message: 'Changed a number: 1.45 → 1.5' }),
      expect.objectContaining({ code: 'changed-citation', text: 'a', message: 'Removed citation @a' }),
    ])
    expect(verifyPolish('Risk rose.', 'Risk rose by 12 [@c].').map(({ code, message }) => [code, message])).toEqual([
      ['changed-number', 'Added a number: 12'],
      ['changed-citation', 'Added citation @c'],
    ])
  })
})

describe('M56 checks on the page', () => {
  it('says whether each warning reads its sentence as about other papers or about the study, and gives no choice in the study\'s own sections', () => {
    const markdown = '## Abstract\nThe HR was 1.32.\n\n## Introduction\nRisk rose with age.\n\n## Methods\nWe enrolled 5,000 adults [@nobody2000].\n\n## Discussion\nIn our cohort, the HR was 1.40.\n'
    expect(verifyManuscript(markdown, { papers }).map(({ code, about }) => [code, about])).toEqual([
      ['not-in-your-results', null], ['missing-citation', 'papers'], ['not-in-project', null], ['not-in-your-results', 'study'],
    ])
  })

  it('applies "about my study" and "about other papers" only in sections about the literature', () => {
    const own = '## Methods\nWe think 5,000 adults took part.\n\n## Results\nThe HR was 1.32.\n\n## Abstract\nThe HR was 1.32.\n'
    const flipped = new Map(['We think 5,000 adults took part.', 'The HR was 1.32.'].map((text) => [sentenceHash(text), 'literature' as const]))
    expect(verifyManuscript(own, { papers, overrides: flipped })).toEqual([])
  })

  it('lists the sentences read as about the study, and those the author marked, by place and hash only', () => {
    const markdown = [
      '## Introduction', 'We think risk rises with age.', '',
      '## Methods', 'We found 5,000 adults.', '',
      '## Discussion', 'In our cohort, the HR was 1.32 [@jones2020]. Risk is higher in women [@jones2020]. The present study is small [@jones2020].', '',
    ].join('\n')
    const overrides = new Map([
      [sentenceHash('We think risk rises with age.'), 'own' as const],
      [sentenceHash('The present study is small [@jones2020].'), 'literature' as const],
    ])
    const listed = studySentences(markdown, overrides)
    expect(listed.map(({ start, end, about, override }) => [markdown.slice(start, end), about, override])).toEqual([
      ['We think risk rises with age.', 'study', 'own'],
      ['In our cohort, the HR was 1.32 [@jones2020].', 'study', null],
      ['The present study is small [@jones2020].', 'papers', 'literature'],
    ])
    for (const { start, end, sentenceHash: hash } of listed) expect(hash).toBe(sentenceHash(markdown.slice(start, end)))
    expect(Object.keys(listed[0]).sort()).toEqual(['about', 'end', 'override', 'sentenceHash', 'start'])
  })
})

describe('M58 unlinked references from an uploaded Word file', () => {
  it('flags "[unlinked reference N]" in every section, even a sentence marked "about my study", and never reads its numbers', () => {
    const markdown = [
      '## Abstract', 'Among 40 adults, the HR was 1.30.', '',
      '## Methods', 'We followed an earlier protocol [unlinked reference 12]. Prior work agrees.[unlinked reference 1-3]', '',
      '## Results', 'The HR was 1.30 in 40 adults.', '',
      '## Discussion', 'In our cohort, the HR was 1.30 [unlinked reference 3,4].', '',
    ].join('\n')
    const issues = verifyManuscript(markdown, { papers })
    expect(issues.map(({ code, text, section }) => [code, text, section])).toEqual([
      ['unlinked-reference', '[unlinked reference 12]', 'Methods'],
      ['unlinked-reference', '[unlinked reference 1-3]', 'Methods'],
      ['unlinked-reference', '[unlinked reference 3,4]', 'Discussion'],
    ])
    expect(markdown.slice(issues[0].start, issues[0].end)).toBe('We followed an earlier protocol [unlinked reference 12].')
    expect(issues[0].message).toBe('A numbered citation from the Word file, which pointed to its own reference list. Cite the paper it meant, then delete the marker.')

    const own = new Map([[sentenceHash('In our cohort, the HR was 1.30 [unlinked reference 3,4].'), 'own' as const]])
    expect(verifyManuscript(markdown, { papers, overrides: own }).map(({ text }) => text)).toContain('[unlinked reference 3,4]')
    // The 12 in the Methods marker does not vouch for a 12 in the Abstract.
    expect(codes('## Abstract\nThe HR was 12.\n\n## Methods\nWe followed a protocol [unlinked reference 12].')).toEqual([
      'not-in-your-results', 'unlinked-reference',
    ])
  })
})
