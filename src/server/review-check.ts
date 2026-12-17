import { ulid } from 'ulid'

import type { ReviewCite, ReviewIssue, ReviewSentence } from '../shared/review'
import { evidenceKey, pageContains, type EvidencePage } from './evidence'
import { numberSource, statedNumbers, statesNumber, type NumberSource } from './find-number'

/** What Reader checks a cited paper's sentences against: its pages, its abstract, its design and its table values with their quotes. */
export interface ReviewSource {
  paperId: string
  /** The table's Design value, when there is one. */
  design: string | null
  pages: EvidencePage[]
  abstract: EvidencePage | null
  /** The table's values, their short forms and their quotes. */
  values: string[]
  observational: boolean
}

/** Designs that can support a causal reading. Anything else, or no design, is observational. */
const causalDesign = /mendelian|randomi[sz]|\btrials?\b|\bRCTs?\b/iu
const causalWords = /\b(?:caus(?:e|es|ed|ing|al|ally|ation)|leads? to|led to|results? in|resulted in|prevent(?:s|ed|ing)?|protects? against|protected against|drives?|drove|driven by|is responsible for|are responsible for)\b/iu

export function reviewSource({ paperId, design, pages, abstract, values }: {
  paperId: string; design: string | null; pages: EvidencePage[]; abstract: string | null; values: string[]
}): ReviewSource {
  return {
    paperId, design, pages, values,
    abstract: abstract?.trim() ? { pageNumber: 0, versions: [evidenceKey(abstract)] } : null,
    // A study without a stated design is not taken as causal evidence.
    observational: !design || !causalDesign.test(design),
  }
}

/** A sentence as Claude wrote it: tokens `[@key]` in its text, and for each token, in order, the paper's key and quotes. */
export interface ReviewReplySentence { text: string; cites: { paper: string; quotes: string[] }[] }

const token = /\s?\[@([0-9A-Za-z_-]+)\]/gu
const short = (text: string) => text.length > 90 ? `${text.slice(0, 87)}…` : text

/**
 * Reader's checks of one sentence, with nothing dropped: each failure is an issue the page shows.
 * Tokens for papers that were not sent are removed. Quotes are looked up on the paper's pages, then in its abstract.
 * Numbers are checked against everything the sentence cites: its quotes that were found and the cited papers' table values.
 */
export function verifyReviewSentence(reply: ReviewReplySentence, sources: Map<string, ReviewSource>): ReviewSentence {
  const issues: ReviewIssue[] = []
  const add = (issue: ReviewIssue) => { if (!issues.some(({ code, message }) => code === issue.code && message === issue.message)) issues.push(issue) }
  const cites: ReviewCite[] = []
  const cited: ReviewSource[] = []
  let index = 0
  let unknown = false
  const text = reply.text.replace(token, (whole, key: string) => {
    const cite = reply.cites[index]
    index += 1
    const source = cite && cite.paper === key ? sources.get(key) : undefined
    if (!cite || !source) {
      unknown = true
      return ''
    }
    const quotes = cite.quotes.map((quote) => quote.trim()).filter(Boolean).map((quote) => {
      const page = source.pages.find((candidate) => pageContains(candidate, quote))
      if (page) return { text: quote, pageNumber: page.pageNumber, found: true }
      const found = !!source.abstract && pageContains(source.abstract, quote)
      if (!found) add({ code: 'quote-not-found', message: `Quote not found in the paper: “${short(quote)}”` })
      return { text: quote, pageNumber: null, found }
    })
    if (!quotes.length) add({ code: 'no-quote', message: 'A citation has no quote from its paper.' })
    cites.push({ paperId: source.paperId, quotes })
    cited.push(source)
    return whole.replace(`[@${key}]`, `[@${source.paperId}]`)
  }).replace(/\s+([.,;:])/gu, '$1')
  // Cites without a token, or for a paper that was not sent, are left out too.
  if (unknown || reply.cites.length > index) {
    add({ code: 'unknown-paper', message: 'Cites a paper that was not sent. Reader removed the citation.' })
  }

  const numbers = statedNumbers(text).map(({ value }) => value)
  if (!cites.length) {
    for (const number of numbers) add({ code: 'uncited-number', message: `States ${number} without a citation.` })
  } else if (numbers.length) {
    const quoted = cites.flatMap(({ quotes }) => quotes.filter(({ found }) => found).map(({ text: quote }) => quote))
    const values = cited.flatMap(({ values: texts }) => texts)
    const source: NumberSource = numberSource([...quoted, ...values])
    for (const number of numbers) {
      if (!statesNumber(source, number, values.length ? [...values, ...quoted] : quoted)) {
        add({ code: 'number-not-found', message: `${number} is not in the cited quotes or the table.` })
      }
    }
  }
  if (cited.length && cited.every(({ observational }) => observational) && causalWords.test(text.replace(token, ''))) {
    add({ code: 'causal-wording', message: 'Causal wording for observational studies. Say “associated with”.' })
  }
  return { id: ulid(), text, cites, issues, concerns: [] }
}
