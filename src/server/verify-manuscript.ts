import { createHash } from 'node:crypto'

import type { ManuscriptCheckKind, ManuscriptIssue, StudySentence } from '../shared/projects'
import { splitSentences } from './model-text'
import { draftCitekeys, joinedNumbers, passageEvidence, sentenceWording, sourceNumbers, unlinkedReference } from './verify-draft'

/** What a project paper offers the checks: every text that can support a number, and the paper's own words. */
export type PaperEvidence = {
  citekey: string
  /** Notes, highlighted passages, confirmed summary values and the abstract: a number in any of them is supported. */
  texts: string[]
  /** The paper's own words (highlighted passages and the abstract), compared for copied wording and secondary citations. */
  passages: string[]
}

export type SectionKind = 'abstract' | 'methods' | 'results' | 'conclusion' | 'literature'

export type ManuscriptSentence = { text: string; start: number; end: number; section: string | null; kind: SectionKind }

const atxHeading = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t\r]*$/u
const boldLine = /^\s*(\*\*|__)((?:(?!\1).)+)\1[.:]?\s*$/u

/** Headings about the author's own study, matched whole. A heading naming methods, results, statistics or the design is too. */
const ownHeadings: Record<string, SectionKind> = {
  abstract: 'abstract',
  methods: 'methods',
  'materials and methods': 'methods',
  'patients and methods': 'methods',
  participants: 'methods',
  'study population': 'methods',
  'statistical analysis': 'methods',
  'statistical analyses': 'methods',
  results: 'results',
  conclusion: 'conclusion',
  conclusions: 'conclusion',
}

export function sectionKind(title: string | null): SectionKind {
  if (title === null) return 'literature'
  const plain = title.toLowerCase().replace(/^(?:\d+(?:\.\d+)*|[ivx]+)[.)]?\s+/u, '').replace(/&/gu, 'and')
    .replace(/[\s:.]+$/u, '').replace(/\s+/gu, ' ').trim()
  // Fail closed: "Statistical methods" or "Results and discussion" decide what is sent to a provider, so any wording counts.
  if (ownHeadings[plain]) return ownHeadings[plain]
  // No word boundaries: "_Results_" or "**Methods**" in a heading must still count.
  if (/result/u.test(plain)) return 'results'
  if (/method|statistic|study design|participants|study population/u.test(plain)) return 'methods'
  return 'literature'
}

/** The kind a sub-heading gives the text under it: only the owner's own kinds, so it never makes their section literature. */
const ownKind = (title: string) => {
  const kind = sectionKind(title)
  return kind === 'literature' ? null : kind
}

/** Sub-headings that end a run of the owner's own text. Any other ("**Outcomes**", "**Baseline characteristics**") keeps it. */
const literatureHeading = /\b(?:introduction|background|discussion|limitations?|references|acknowledg\w*|funding|conflicts? of interest|disclosures?)\b/u

/** The own kind after a "# ", deeper or bold-line heading, given the run before it (within one "## " section). */
function subKind(title: string, before: SectionKind | null) {
  const own = ownKind(title)
  if (own) return own
  return literatureHeading.test(title.toLowerCase().replace(/[*_]/gu, ' ')) ? null : before
}

/**
 * The sentences of a manuscript with their place in the stored text. Heading lines are blanked with spaces of the same
 * length instead of being removed, so every offset points into the text as saved. A "## " heading starts a section;
 * a deeper heading belongs to the section above it, and a "# " title ends the section. A "# ", deeper or bold-line
 * heading about the owner's study ("**Methods**") makes the text under it theirs until the next "## " or "# " heading,
 * or a sub-heading naming a literature section ("**Discussion**"). Fail closed: this decides what is sent to a provider.
 */
export function manuscriptSentences(markdown: string): ManuscriptSentence[] {
  const lines = markdown.split('\n')
  const boundaries: { offset: number; section: string | null; sub: SectionKind | null }[] = []
  let blanked = ''
  let offset = 0
  let section: string | null = null
  let sub: SectionKind | null = null
  for (const [index, line] of lines.entries()) {
    const heading = atxHeading.exec(line)
    const bold = heading ? null : boldLine.exec(line)
    if (heading) {
      const level = heading[1].length
      const title = (heading[2] ?? '').trim()
      if (level === 1) section = null
      else if (level === 2) section = title
      sub = level === 1 ? ownKind(title) : level === 2 ? null : subKind(title, sub)
      boundaries.push({ offset, section, sub })
    } else if (bold) {
      sub = subKind(bold[2], sub)
      boundaries.push({ offset, section, sub })
    }
    blanked += heading || bold ? ' '.repeat(line.length) : line
    if (index < lines.length - 1) blanked += '\n'
    offset += line.length + 1
  }

  const sentences: ManuscriptSentence[] = []
  for (const { segment, index } of splitSentences(blanked)) {
    const text = segment.trim()
    if (!/[\p{L}\p{N}]/u.test(text)) continue
    const start = index + segment.length - segment.trimStart().length
    let current: string | null = null
    let sub: SectionKind | null = null
    for (const boundary of boundaries) {
      if (boundary.offset > start) break
      current = boundary.section
      sub = boundary.sub
    }
    const kind = sectionKind(current)
    sentences.push({ text, start, end: start + text.length, section: current, kind: kind === 'literature' ? sub ?? kind : kind })
  }
  return sentences
}

const normalized = (text: string) => text.normalize('NFC').replace(/\s+/gu, ' ').trim()
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')

/** The sentence alone: "This is about my study" and "about other papers" are stored as this hash, never as text. */
export const sentenceHash = (sentence: string) => sha256('sentence\u0000' + normalized(sentence))
/** One check on one sentence: "I checked this" is stored as this hash, so editing the sentence brings the warning back. */
export const checkHash = (code: string, text: string, sentence: string) => sha256(code + '\u0000' + text + '\u0000' + normalized(sentence))

/** Sentences about the author's own study in a section about the literature (D4). A bare "we" or "our" is not enough. */
const ownPhrases = /\b(?:in (?:our|this) (?:cohort|study|analysis|sample|population)|the (?:present|current) (?:study|analysis)|we (?:found|observed|showed|report(?:ed)?)|our (?:findings|results|data))\b/iu

export type SentenceRole = 'own-section' | 'abstract' | 'own-sentence' | 'literature'
type Overrides = ReadonlyMap<string, Exclude<ManuscriptCheckKind, 'checked'>>

/**
 * How a sentence is read: the author's own sections, the Abstract, a sentence about the author's study in a section
 * about the literature, or the literature. The author's choice ("about my study" or "about other papers") applies only
 * in sections about the literature: their own sections never need a citation, whatever the same sentence elsewhere was
 * marked.
 */
export function sentenceRole({ text, kind }: Pick<ManuscriptSentence, 'text' | 'kind'>, override?: Exclude<ManuscriptCheckKind, 'checked'>): SentenceRole {
  if (kind === 'abstract') return 'abstract'
  if (kind !== 'literature') return 'own-section'
  if (override) return override === 'own' ? 'own-sentence' : 'literature'
  return ownPhrases.test(text) ? 'own-sentence' : 'literature'
}

function numbersOf(texts: string[]) {
  // A gap between digits, as in "2.0 9", could be two numbers, so it is not joined.
  return new Set(texts.flatMap((text) => [...sourceNumbers(text), ...sourceNumbers(joinedNumbers(text))]))
}

type Checked = { numbers: Set<string>; wording: ReturnType<typeof passageEvidence>[] }

type CheckContext = {
  papers: ReadonlyMap<string, PaperEvidence>
  ownNumbers: Set<string>
  unknownKey: (key: string) => { code: ManuscriptIssue['code']; message: string }
  overrides?: Overrides
  dismissed?: ReadonlySet<string>
}

function checkSentences(sentences: ManuscriptSentence[], context: CheckContext): ManuscriptIssue[] {
  const prepared = new Map<string, Checked>()
  const evidence = (key: string) => {
    let found = prepared.get(key)
    const paper = context.papers.get(key)
    if (!found && paper) {
      found = { numbers: numbersOf(paper.texts), wording: paper.passages.map((quote) => passageEvidence(key, quote)) }
      prepared.set(key, found)
    }
    return found
  }

  const issues: ManuscriptIssue[] = []
  for (const sentence of sentences) {
    const { text, start, end, section } = sentence
    const ownHash = sentenceHash(text)
    const role = sentenceRole(sentence, context.overrides?.get(ownHash))
    const about = role === 'literature' ? 'papers' : role === 'own-sentence' ? 'study' : null

    const add = (code: ManuscriptIssue['code'], value: string, message: string) => {
      const hash = checkHash(code, value, text)
      issues.push({ code, text: value, message, start, end, hash, sentenceHash: ownHash, section, about, dismissed: context.dismissed?.has(hash) ?? false })
    }
    const keys = new Set(draftCitekeys(text))
    const cited = [...keys].flatMap((key) => evidence(key) ?? [])

    if (role === 'literature' && keys.size === 0) add('missing-citation', text, 'This sentence needs a citation.')
    // A number from an uploaded Word file's own reference list points at no paper here, in any section (M58).
    for (const [marker] of text.matchAll(unlinkedReference)) {
      add('unlinked-reference', marker, 'A numbered citation from the Word file, which pointed to its own reference list. Cite the paper it meant, then delete the marker.')
    }
    for (const key of keys) {
      if (!context.papers.has(key)) {
        const { code, message } = context.unknownKey(key)
        add(code, key, message)
      }
    }
    if (role !== 'own-section') {
      const allowed = new Set([
        ...(role === 'literature' ? [] : context.ownNumbers),
        ...(role === 'abstract' ? [] : cited.flatMap(({ numbers }) => [...numbers])),
      ])
      for (const value of new Set(sourceNumbers(text))) {
        if (allowed.has(value)) continue
        if (role === 'literature') add('unsupported-number', value, `The cited papers' evidence does not contain ${value}.`)
        else add('not-in-your-results', value, `Your Methods and Results do not contain ${value}.`)
      }
    }
    const wording = sentenceWording(text)
    const passages = cited.flatMap(({ wording: quotes }) => quotes)
    if (passages.some((passage) => [...wording.runs].some((run) => passage.runs.has(run)))) {
      add('close-wording', text, 'Close to the paper\'s wording. Rephrase before using.')
    }
    if ((role === 'literature' || role === 'own-sentence') && passages.some((passage) => wording.drawnFrom(passage.parts))) {
      add('secondary-citation', text, 'The paper cites another source for this. Cite the original if you use it.')
    }
  }
  return issues
}

/** Numbers in the author's Methods and Results, which a sentence about their own study must match. */
function ownNumbers(sentences: ManuscriptSentence[]) {
  return new Set(sentences.filter(({ kind }) => kind === 'methods' || kind === 'results').flatMap(({ text }) => sourceNumbers(text)))
}

/**
 * Checks on the saved manuscript (D3 to D5). Sentences about the literature need a citation of a project paper, and
 * their numbers must be in the evidence of the papers they cite. The author's own sections need no citation. A sentence
 * about the author's study elsewhere needs none either, but its numbers must be in their Methods or Results, or in a
 * paper it cites; the Abstract's numbers must be in the Methods or Results.
 */
export function verifyManuscript(markdown: string, context: {
  papers: PaperEvidence[]
  overrides?: Overrides
  dismissed?: ReadonlySet<string>
}): ManuscriptIssue[] {
  const sentences = manuscriptSentences(markdown)
  return checkSentences(sentences, {
    papers: new Map(context.papers.map((paper) => [paper.citekey, paper])),
    ownNumbers: ownNumbers(sentences),
    unknownKey: (key) => ({ code: 'not-in-project', message: `Citation @${key} is not a paper in this project.` }),
    overrides: context.overrides,
    dismissed: context.dismissed,
  })
}

/**
 * The sentences in sections about the literature that are read as about the author's study, by their wording or by the
 * author's choice, and those the author marked as about other papers: the page tints the first, and both can be taken
 * back. Places and hashes only.
 */
export function studySentences(markdown: string, overrides?: Overrides): StudySentence[] {
  return manuscriptSentences(markdown).flatMap((sentence) => {
    if (sentence.kind !== 'literature') return []
    const hash = sentenceHash(sentence.text)
    const override = overrides?.get(hash) ?? null
    const about = sentenceRole(sentence, override ?? undefined) === 'own-sentence' ? 'study' : 'papers'
    return about === 'study' || override ? [{ start: sentence.start, end: sentence.end, sentenceHash: hash, about, override }] : []
  })
}

/**
 * Checks on text Claude proposes for a literature section. Stricter than the saved manuscript: citations and numbers
 * may come only from the evidence sent with that request, and a sentence about the author's study may use only
 * numbers from the author's text sent with it.
 */
export function verifyProposal(text: string, context: { units: PaperEvidence[]; ownText?: string }): ManuscriptIssue[] {
  const sentences = manuscriptSentences(text).map((sentence) => ({ ...sentence, section: null, kind: 'literature' as const }))
  const papers = new Map<string, PaperEvidence>()
  for (const unit of context.units) {
    const known = papers.get(unit.citekey)
    papers.set(unit.citekey, known
      ? { citekey: unit.citekey, texts: [...known.texts, ...unit.texts], passages: [...known.passages, ...unit.passages] }
      : unit)
  }
  return checkSentences(sentences, {
    papers,
    ownNumbers: new Set(context.ownText ? sourceNumbers(context.ownText) : []),
    unknownKey: (key) => ({ code: 'unknown-citekey', message: `Citation @${key} was not in the evidence sent to Claude.` }),
  })
}

function without(values: string[], taken: string[]) {
  const left = [...values]
  for (const value of taken) {
    const index = left.indexOf(value)
    if (index >= 0) left.splice(index, 1)
  }
  return left
}

/**
 * The rewording guard for the author's own sections: a reworded text may move words but must keep every number and
 * every citation. Each change is reported so Replace can stay off.
 */
export function verifyPolish(before: string, after: string): ManuscriptIssue[] {
  const issues: ManuscriptIssue[] = []
  const add = (code: ManuscriptIssue['code'], value: string, message: string) => issues.push({
    code, text: value, message, start: 0, end: after.length, hash: checkHash(code, value, after),
    sentenceHash: sentenceHash(after), section: null, about: null, dismissed: false,
  })
  const oldNumbers = sourceNumbers(before)
  const newNumbers = sourceNumbers(after)
  const removed = without(oldNumbers, newNumbers)
  const added = without(newNumbers, oldNumbers)
  for (let index = 0; index < Math.max(removed.length, added.length); index += 1) {
    const [from, to] = [removed[index], added[index]]
    if (from !== undefined && to !== undefined) add('changed-number', to, `Changed a number: ${from} → ${to}`)
    else if (from !== undefined) add('changed-number', from, `Removed a number: ${from}`)
    else add('changed-number', to, `Added a number: ${to}`)
  }
  const oldKeys = new Set(draftCitekeys(before))
  const newKeys = new Set(draftCitekeys(after))
  for (const key of oldKeys) if (!newKeys.has(key)) add('changed-citation', key, `Removed citation @${key}`)
  for (const key of newKeys) if (!oldKeys.has(key)) add('changed-citation', key, `Added citation @${key}`)
  return issues
}
