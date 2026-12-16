import { createHash } from 'node:crypto'

import type { AiPolicy } from '../shared/library'
import { studyLabel } from '../shared/passages'
import { notInAbstract, type SummaryFieldKey } from '../shared/projects'
import { capsuleKeys, type Capsule } from '../shared/synthesis'
import type { ReaderDatabase } from './database'
import { tablePapers } from './project-store'
import { readPaperSummary, summaryKeys } from './summary-store'

/** A value in the table as a study fact: what Claude or the reader wrote, its short form, and the quotes behind it. */
export interface StudyFact {
  key: SummaryFieldKey
  text: string
  brief?: string
  status: 'ai_suggested' | 'confirmed'
  source?: 'pdf' | 'abstract'
  quotes: string[]
}

export interface PaperFacts {
  paperId: string
  study: string
  aiPolicy: AiPolicy
  fields: Partial<Record<SummaryFieldKey, StudyFact>>
}

export interface ProjectFacts {
  /** The table's papers, by study name. */
  papers: PaperFacts[]
  /** Columns whose value is "Not reported", with the papers that say so. */
  gaps: Partial<Record<SummaryFieldKey, string[]>>
}

const isNotReported = (text: string) => text.trim().toLowerCase() === 'not reported'

/**
 * The study facts of a project's evidence table: its papers that are not deleted or left out, and their values that
 * are not removed or blank. Relevance is the reader's own judgment, not a fact about the study, so it is left out.
 * "Not reported" is a gap, not a fact. "Not in the abstract" is neither: the full paper may report it.
 */
export function projectStudyFacts(db: ReaderDatabase, projectId: string): ProjectFacts {
  const read = tablePapers(db, projectId).map((paper) => {
    const { fields } = readPaperSummary(db, paper.id)
    const facts: PaperFacts['fields'] = {}
    const missing: SummaryFieldKey[] = []
    for (const key of summaryKeys) {
      const field = fields[key]
      if (key === 'relevance' || !field || (field.status !== 'ai_suggested' && field.status !== 'confirmed') || !field.text.trim()) continue
      if (isNotReported(field.text)) {
        missing.push(key)
        continue
      }
      if (field.source === 'abstract' && field.text.trim() === notInAbstract) continue
      facts[key] = {
        key, text: field.text, status: field.status, quotes: field.evidence?.map(({ quote }) => quote) ?? [],
        ...(field.brief ? { brief: field.brief } : {}), ...(field.source ? { source: field.source } : {}),
      }
    }
    return { paper: { paperId: paper.id, study: studyLabel(paper), aiPolicy: paper.aiPolicy, fields: facts }, missing }
  })
  read.sort(({ paper: left }, { paper: right }) => left.study.localeCompare(right.study, 'en') || left.paperId.localeCompare(right.paperId))
  // Gaps list papers in the same order as the papers.
  const gaps: ProjectFacts['gaps'] = {}
  for (const { paper, missing } of read) for (const key of missing) gaps[key] = [...gaps[key] ?? [], paper.paperId]
  return { papers: read.map(({ paper }) => paper), gaps }
}

/** Each paper in one line, from the table alone: no AI, no cost. */
export function paperCapsules(facts: ProjectFacts): Capsule[] {
  // A paper whose only values are "Not reported" has still been read.
  const reported = new Set(Object.values(facts.gaps).flat())
  return facts.papers.map(({ paperId, study, fields }) => {
    const parts = capsuleKeys.flatMap((key) => fields[key] ? [fields[key]] : [])
    return {
      paperId, study,
      parts: parts.map(({ key, text, brief }) => ({ key, text: brief ?? text })),
      read: Object.keys(fields).length > 0 || reported.has(paperId),
      checked: parts.length > 0 && parts.every(({ status }) => status === 'confirmed'),
      abstractOnly: parts.some(({ source }) => source === 'abstract'),
    }
  })
}

/**
 * A fingerprint of what a comparison is built from: the papers, their AI access, and each value's wording, source and quotes.
 * Whether a value is checked is not part of it, so checking a value does not make a comparison out of date.
 */
export function factsHash(facts: ProjectFacts) {
  const papers = [...facts.papers].sort((left, right) => left.paperId.localeCompare(right.paperId)).map(({ paperId, aiPolicy, fields }) => [
    paperId, aiPolicy, summaryKeys.flatMap((key) => {
      const field = fields[key]
      return field ? [[key, field.text, field.source ?? null, field.quotes]] : []
    }),
  ])
  return createHash('sha256').update(JSON.stringify(papers)).digest('hex')
}
