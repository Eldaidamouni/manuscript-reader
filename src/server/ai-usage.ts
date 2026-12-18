import { and, eq, gte, lt } from 'drizzle-orm'

import type { AiUsage, UsageGroup } from '../shared/ai'
import { claudeConfig } from './ai-prices'
import { monthRange } from './ai-store'
import type { ReaderDatabase } from './database'
import { aiMessages, aiOperations, aiThreads, papers } from './schema'

const featureLabels: Record<string, string> = {
  ask: 'Ask about a paper',
  paper_summary: 'Paper summaries',
  paper_quotes: 'Finding missing quotes',
  'pubmed-query': 'PubMed query suggestions',
  'pubmed-abstract-summary': 'Abstract summaries',
  'manuscript-paragraph': 'Draft paragraphs',
  'manuscript-revision': 'Revise with Claude',
  'manuscript-plan': 'Plan a section',
  'outline-placement': 'Note placement',
  'project-question': 'Ask about a project',
  'project-synthesis': 'Comparisons across papers',
  'review-plan': 'Review: planning themes',
  'review-section': 'Review: writing sections',
  'review-critique': 'Review: second reading',
  'review-summary': 'Review: bottom line',
  rank_articles: 'Ranking articles for a project',
  rank_citations: 'Ranking cited papers',
  read_references: 'Reading reference lists',
  evidence_query: 'Stronger-evidence searches',
  rank_stronger_evidence: 'Ranking stronger evidence',
  read_citations: 'Reading pasted citations',
}

type UsageRow = AiUsage['recent'][number]

const localDay = (date: Date) => [date.getFullYear(), date.getMonth() + 1, date.getDate()]
  .map((part) => String(part).padStart(2, '0')).join('-')

function emptyTotals() {
  return { costMicros: 0, unknownCostRequests: 0, inputTokens: 0, outputTokens: 0, requests: 0 }
}

function add(totals: ReturnType<typeof emptyTotals>, row: UsageRow) {
  totals.requests += 1
  totals.inputTokens += row.inputTokens
  totals.outputTokens += row.outputTokens
  if (row.costMicros === null) totals.unknownCostRequests += 1
  else totals.costMicros += row.costMicros
}

function group(rows: UsageRow[], identify: (row: UsageRow) => { key: string; label: string }) {
  const groups = new Map<string, UsageGroup>()
  for (const row of rows) {
    const { key, label } = identify(row)
    const current = groups.get(key) ?? { key, label, ...emptyTotals() }
    add(current, row)
    groups.set(key, current)
  }
  return [...groups.values()]
}

const byCost = (a: UsageGroup, b: UsageGroup) => b.costMicros - a.costMicros
  || b.inputTokens + b.outputTokens - a.inputTokens - a.outputTokens || a.label.localeCompare(b.label)

export function usageReport(db: ReaderDatabase, month: Date): AiUsage {
  const { start, end } = monthRange(month)
  const answers = db.select({
    id: aiMessages.id, createdAt: aiMessages.createdAt, paperId: aiThreads.paperId, paperTitle: papers.title,
    model: aiMessages.model, inputTokens: aiMessages.inputTokens, outputTokens: aiMessages.outputTokens,
    costMicros: aiMessages.costMicros, estimated: aiMessages.estimated,
  }).from(aiMessages).innerJoin(aiThreads, eq(aiThreads.id, aiMessages.threadId))
    .leftJoin(papers, eq(papers.id, aiThreads.paperId))
    .where(and(eq(aiMessages.role, 'assistant'), gte(aiMessages.createdAt, start), lt(aiMessages.createdAt, end)))
    .all().map((row) => ({ ...row, feature: 'ask' }))
  const operations = db.select({
    id: aiOperations.id, createdAt: aiOperations.createdAt, paperId: aiOperations.paperId, paperTitle: papers.title,
    model: aiOperations.model, inputTokens: aiOperations.inputTokens, outputTokens: aiOperations.outputTokens,
    costMicros: aiOperations.costMicros, estimated: aiOperations.estimated, feature: aiOperations.task,
  }).from(aiOperations).leftJoin(papers, eq(papers.id, aiOperations.paperId))
    .where(and(gte(aiOperations.createdAt, start), lt(aiOperations.createdAt, end))).all()

  // Rejected requests settle at zero tokens and are not usage.
  const rows: (UsageRow & { day: string })[] = [...answers, ...operations]
    .filter((row) => row.inputTokens + row.outputTokens > 0)
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id.localeCompare(a.id))
    .map((row) => ({
      ...row, model: row.model ?? 'unknown', day: localDay(row.createdAt), createdAt: row.createdAt.toISOString(),
      feature: featureLabels[row.feature] ?? row.feature,
    }))
  const keys = new Map(Object.entries(featureLabels).map(([key, label]) => [label, key]))
  const totals = emptyTotals()
  rows.forEach((row) => add(totals, row))

  return {
    month: localDay(start).slice(0, 7),
    estimated: rows.some((row) => row.estimated),
    ...totals,
    days: group(rows, (row) => {
      const day = (row as UsageRow & { day: string }).day
      return { key: day, label: day }
    }).sort((a, b) => a.key.localeCompare(b.key)),
    features: group(rows, ({ feature }) => ({ key: keys.get(feature) ?? feature, label: feature })).sort(byCost),
    papers: group(rows.filter(({ paperId }) => paperId), (row) => ({
      key: row.paperId ?? '', label: row.paperTitle ?? 'Removed paper',
    })).sort(byCost),
    models: group(rows, ({ model }) => ({
      key: model, label: claudeConfig.models.find(({ id }) => id === model)?.name ?? model,
    })).sort(byCost),
    recent: rows.slice(0, 50).map(({ id, createdAt, feature, paperId, paperTitle, model, inputTokens, outputTokens, costMicros, estimated }) => (
      { id, createdAt, feature, paperId, paperTitle, model, inputTokens, outputTokens, costMicros, estimated }
    )),
  }
}
