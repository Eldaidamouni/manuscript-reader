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
/**
 * A causal claim: a verb of causing (its base form only after a modal or "to", so "the result in" or "establish cause" is not
 * one), or causal(ly) naming a role or effect. Nouns of method and measure ("all-cause", "reverse causation") are not claims.
 */
const causalClaim = new RegExp([
  String.raw`\b(?:may|might|can|could|would|will|to|does|do|did|shall|should|must)\s+(?:cause|lead\s+to|result\s+in|prevent|protect\s+against|drive)\b`,
  String.raw`\b(?:causes|caused|causing)\b(?!\s+of\s+death)`,
  String.raw`\b(?:leads\s+to|led\s+to|results\s+in|resulted\s+in|prevents|prevented|preventing|protects\s+against|protected\s+against|drives|drove|driven\s+by|(?:is|are|was|were)\s+responsible\s+for)\b`,
  String.raw`\bcausal(?:ly)?\s+(?:role|effect|effects|relationship|relation|link|factor|associat\w*|contribut\w*|determinant)\b`,
].join('|'), 'giu')
/** Words in the same clause as a claim, before or after it, that deny or doubt it. */
const doubt = /\b(?:not|no|nor|never|little|cannot|can't|without|neither|whether|if|rather\s+than|unable|unclear|uncertain|unproven|possible|insufficient|needed|before|against)\b/iu
const measureNouns = /\ball[-‐‑\s]cause\b|\bcause[-‐‑\s]specific\b|\bcauses?\s+of\s+death\b/giu

/** True when the text makes a causal claim that no word in its clause denies or doubts. */
function claimsCause(text: string): boolean {
  const plain = text.replace(token, '').replace(measureNouns, ' ')
  const marks = [',', ';', ':', '(', ')', '—', '–', '. ']
  for (const match of plain.matchAll(causalClaim)) {
    const before = plain.slice(0, match.index)
    const after = plain.slice(match.index + match[0].length)
    const ends = marks.map((mark) => after.indexOf(mark)).filter((index) => index >= 0)
    const clause = before.slice(Math.max(...marks.map((mark) => before.lastIndexOf(mark))) + 1) + ' ' + after.slice(0, ends.length ? Math.min(...ends) : undefined)
    if (!doubt.test(clause)) return true
  }
  return false
}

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

/**
 * A sentence as Claude wrote it: tokens `[@key]` in its text, and its cites, each a paper's key and quotes. Claude is asked
 * for one cite per token in order; Reader pairs them by key and places a cite without a token at the end of the sentence.
 */
export interface ReviewReplySentence { text: string; cites: { paper: string; quotes: string[] }[] }

const token = /\s?\[@([0-9A-Za-z_-]+)\]/gu
/** A study key as Reader writes it, p03, also from P3 or p003. */
const keyOf = (written: string) => {
  const number = /^p0*(\d+)$/iu.exec(written)?.[1]
  return number ? `p${number.padStart(2, '0')}` : written
}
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
  // The reply's cites are the citations: the answer format allows only keys of papers that were sent. A token in the text
  // only places one; it is paired with an unused cite of the same paper, whatever their order.
  const pending = reply.cites.map((cite) => ({ ...cite, used: false }))
  let unknown = false
  const accept = (key: string, quotes: string[]) => {
    const source = sources.get(key)!
    const checked = quotes.map((quote) => quote.trim()).filter(Boolean).map((quote) => {
      const page = source.pages.find((candidate) => pageContains(candidate, quote))
      if (page) return { text: quote, pageNumber: page.pageNumber, found: true }
      const found = !!source.abstract && pageContains(source.abstract, quote)
      if (!found) add({ code: 'quote-not-found', message: `Quote not found in the paper: “${short(quote)}”` })
      return { text: quote, pageNumber: null, found }
    })
    const earlier = cites.find(({ paperId }) => paperId === source.paperId)
    if (earlier) {
      earlier.quotes.push(...checked)
      return null
    }
    if (!checked.length) add({ code: 'no-quote', message: 'A citation has no quote from its paper.' })
    cites.push({ paperId: source.paperId, quotes: checked })
    cited.push(source)
    return `[@${source.paperId}]`
  }
  let text = reply.text.replace(token, (whole, written: string) => {
    const key = keyOf(written)
    if (!sources.has(key)) {
      unknown = true
      return ''
    }
    // A token for a sent paper with no cite stays a citation, without quotes, and says so.
    const cite = pending.find((candidate) => !candidate.used && keyOf(candidate.paper) === key)
    if (cite) cite.used = true
    const placed = accept(key, cite?.quotes ?? [])
    return placed ? whole.replace(`[@${written}]`, placed) : ''
  })
  // A cite whose token Claude left out is placed at the end of the sentence; one for a paper that was not sent is dropped.
  const left = pending.filter(({ used, paper }) => !used && sources.has(keyOf(paper))).map(({ paper, quotes }) => accept(keyOf(paper), quotes)).filter(Boolean)
  if (left.length) text = text.replace(/\s*([.!?;:]?)\s*$/u, ` ${left.join(' ')}$1`)
  text = text.replace(/\s+([.,;:])/gu, '$1')
  if (unknown || pending.some(({ used, paper }) => !used && !sources.has(keyOf(paper)))) {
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
  if (cited.length && cited.every(({ observational }) => observational) && claimsCause(text)) {
    add({ code: 'causal-wording', message: 'Causal wording for observational studies. Say “associated with”.' })
  }
  return { id: ulid(), text, cites, issues, concerns: [] }
}
