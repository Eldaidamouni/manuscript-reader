import { and, asc, desc, eq, gte, isNull, lt, ne, or, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/sqlite-core'
import { ulid } from 'ulid'

import type { AiActivity, AiAnswer, AskInput } from '../shared/ai'
import type { Page } from '../shared/library'
import type { LlmProvider } from './adapters/llm'
import type { ReaderDatabase } from './database'
import { costMicros } from './ai-prices'
import { findNote, readPages, saveNote } from './library-store'
import { aiMessages, aiOperations, aiSettings, aiThreads, papers } from './schema'
import { verifyAnswer } from './verify-ai'

const userMessage = alias(aiMessages, 'user_message')

export class AiBudgetError extends Error {}

export function monthRange(now = new Date()) {
  return {
    start: new Date(now.getFullYear(), now.getMonth(), 1),
    end: new Date(now.getFullYear(), now.getMonth() + 1, 1),
  }
}

/** Reserve the largest plausible request so concurrent requests cannot pass a limit together. */
export function reserveBudget(
  tx: ReaderDatabase, provider: LlmProvider, inputTokens: number, visibleOutputTokens: number, now: Date,
) {
  const outputTokens = visibleOutputTokens + (provider.thinkingTokens ?? 0)
  const cost = costMicros(provider, inputTokens, outputTokens, provider.cachesContext ? { cacheWriteTokens: inputTokens } : {})
  const { usedTokens, monthlyCap, costMicros: spent, monthlyCostCapMicros } = monthlyUsage(tx, now)
  if (monthlyCap !== null && usedTokens + inputTokens + outputTokens > monthlyCap) {
    throw new AiBudgetError('This request would exceed the monthly AI token cap.')
  }
  if (monthlyCostCapMicros !== null) {
    if (cost === null) throw new AiBudgetError('Reader has no price for this model, so it cannot apply your monthly dollar limit.')
    if (spent + cost > monthlyCostCapMicros) {
      throw new AiBudgetError('This request could exceed your monthly dollar limit. Raise the limit in Settings, under AI and usage, to continue.')
    }
  }
  return { inputTokens, outputTokens, costMicros: cost }
}

export function monthlyUsage(db: ReaderDatabase, now = new Date()) {
  const { start: monthStart, end: nextMonthStart } = monthRange(now)
  const month = String(now.getFullYear()) + '-' + String(now.getMonth() + 1).padStart(2, '0')
  const { usedTokens, estimated, costMicros: messageCost } = db.select({
    usedTokens: sql<number>`coalesce(sum(${aiMessages.inputTokens} + ${aiMessages.outputTokens}), 0)`,
    estimated: sql<number>`coalesce(max(${aiMessages.estimated}), 0)`,
    costMicros: sql<number>`coalesce(sum(${aiMessages.costMicros}), 0)`,
  }).from(aiMessages).where(and(
    eq(aiMessages.role, 'assistant'),
    gte(aiMessages.createdAt, monthStart),
    lt(aiMessages.createdAt, nextMonthStart),
  )).get() ?? { usedTokens: 0, estimated: 0, costMicros: 0 }
  const operations = db.select({
    usedTokens: sql<number>`coalesce(sum(${aiOperations.inputTokens} + ${aiOperations.outputTokens}), 0)`,
    estimated: sql<number>`coalesce(max(${aiOperations.estimated}), 0)`,
    costMicros: sql<number>`coalesce(sum(${aiOperations.costMicros}), 0)`,
  }).from(aiOperations).where(and(
    gte(aiOperations.createdAt, monthStart),
    lt(aiOperations.createdAt, nextMonthStart),
  )).get()
  const preference = db.select({ monthlyCap: aiSettings.monthlyCap, monthlyCostCapMicros: aiSettings.monthlyCostCapMicros })
    .from(aiSettings).where(eq(aiSettings.scope, 'reader')).get()
  return {
    month,
    usedTokens: usedTokens + (operations?.usedTokens ?? 0),
    estimated: estimated === 1 || operations?.estimated === 1,
    costMicros: messageCost + (operations?.costMicros ?? 0),
    monthlyCap: preference?.monthlyCap ?? null,
    monthlyCostCapMicros: preference?.monthlyCostCapMicros ?? null,
  }
}

export function setLimits(db: ReaderDatabase, limits: { monthlyCap?: number | null; monthlyCostCapMicros?: number | null }) {
  const now = new Date()
  db.insert(aiSettings).values({ scope: 'reader', ...limits, createdAt: now, updatedAt: now })
    .onConflictDoUpdate({ target: aiSettings.scope, set: { ...limits, updatedAt: now } }).run()
}

/** The conversation's complete exchanges, newest kept first when they exceed the limits. */
export function conversationHistory(db: ReaderDatabase, paperId: string, conversationId: string) {
  const rows = db.select({ question: userMessage.content, answer: aiMessages.content, scope: aiMessages.scope }).from(aiMessages)
    .innerJoin(aiThreads, eq(aiThreads.id, aiMessages.threadId))
    .innerJoin(userMessage, eq(userMessage.id, aiMessages.questionId))
    .where(and(eq(aiThreads.paperId, paperId), eq(aiMessages.conversationId, conversationId),
      eq(aiMessages.role, 'assistant'), eq(aiMessages.state, 'complete')))
    .orderBy(desc(aiMessages.createdAt), desc(aiMessages.id)).limit(12).all()
  let length = 0
  const kept = rows.filter(({ question, answer }) => (length += question.length + answer.length) <= 60_000).reverse()
  return {
    history: kept.map(({ question, answer }) => ({ question, answer })),
    // Once a conversation covers the whole paper, a passage selected later is discussed in that light.
    wholePaper: kept.some(({ scope }) => scope === 'paper'),
  }
}

export class ConversationBusyError extends Error {}

export function reserveAiAnswer(
  db: ReaderDatabase,
  paperId: string,
  input: AskInput,
  provider: LlmProvider,
  inputTokens: number,
  maxOutputTokens: number,
) {
  return db.transaction((tx) => {
    const now = new Date()
    const budget = {
      ...reserveBudget(tx, provider, inputTokens, maxOutputTokens, now), provider: provider.name, model: provider.model,
    }

    let thread = tx.select({ id: aiThreads.id }).from(aiThreads)
      .where(eq(aiThreads.paperId, paperId)).get()
    if (!thread) {
      thread = tx.insert(aiThreads).values({ id: ulid(), paperId, createdAt: now, updatedAt: now })
        .returning({ id: aiThreads.id }).get()
    } else {
      tx.update(aiThreads).set({ updatedAt: now }).where(eq(aiThreads.id, thread.id)).run()
    }

    const conversationId = input.conversationId ?? ulid()
    const busy = tx.select({ id: aiMessages.id }).from(aiMessages)
      .where(and(eq(aiMessages.conversationId, conversationId), eq(aiMessages.state, 'pending'))).get()
    if (busy) throw new ConversationBusyError('Wait for the current answer, or stop it, before asking the next question.')

    const questionId = ulid()
    const answerId = ulid()
    const fields = { threadId: thread.id, conversationId, scope: input.scope, createdAt: now, updatedAt: now }
    tx.insert(aiMessages).values({
      ...fields, id: questionId, role: 'user', state: 'complete', content: input.question,
    }).run()
    tx.insert(aiMessages).values({
      ...fields, ...budget, id: answerId, questionId, role: 'assistant',
      state: 'pending', content: '', estimated: true,
    }).run()
    return { answerId, conversationId, createdAt: now.toISOString() }
  }, { behavior: 'immediate' })
}

export function finishAiAnswer(db: ReaderDatabase, answer: AiAnswer) {
  db.update(aiMessages).set({
    state: 'complete',
    content: answer.text,
    verification: answer.issues,
    inputTokens: answer.inputTokens,
    outputTokens: answer.outputTokens,
    estimated: answer.estimated,
    costMicros: answer.costMicros,
    updatedAt: new Date(),
  }).where(and(eq(aiMessages.id, answer.id), eq(aiMessages.state, 'pending'))).run()
}

export function failAiAnswer(
  db: ReaderDatabase,
  answerId: string,
  usage: Pick<AiAnswer, 'inputTokens' | 'outputTokens' | 'costMicros'> | undefined,
  message: string,
  estimated = false,
) {
  db.update(aiMessages).set({
    ...(usage ? { ...usage, estimated } : {}),
    state: 'failed',
    content: message,
    updatedAt: new Date(),
  }).where(and(eq(aiMessages.id, answerId), eq(aiMessages.state, 'pending'))).run()
}

const answerFields = {
  id: aiMessages.id,
  conversationId: aiMessages.conversationId,
  threadId: aiMessages.threadId,
  state: aiMessages.state,
  question: userMessage.content,
  scope: aiMessages.scope,
  text: aiMessages.content,
  issues: aiMessages.verification,
  provider: aiMessages.provider,
  model: aiMessages.model,
  inputTokens: aiMessages.inputTokens,
  outputTokens: aiMessages.outputTokens,
  estimated: aiMessages.estimated,
  costMicros: aiMessages.costMicros,
  createdAt: aiMessages.createdAt,
}

type StoredAnswer = Omit<AiAnswer, 'createdAt' | 'provider' | 'model' | 'conversationId'> & {
  conversationId: string | null
  threadId: string
  createdAt: Date
  provider: string | null
  model: string | null
}

function toAnswer({ threadId, ...row }: StoredAnswer): AiAnswer {
  if (!row.provider || !row.model) throw new Error('AI answer is missing its provider.')
  return { ...row, conversationId: row.conversationId ?? threadId, provider: row.provider, model: row.model, createdAt: row.createdAt.toISOString() }
}

/** Recheck stored whole-paper answers so improvements to the checks also reach earlier answers. */
function currentIssues(pages: Page[], answer: Pick<AiAnswer, 'question' | 'scope' | 'text' | 'issues'>) {
  return answer.scope === 'paper' && pages.length ? verifyAnswer(answer.text, pages, answer.question) : answer.issues
}

export function listAiAnswers(db: ReaderDatabase, paperId: string) {
  const pages = readPages(db, paperId)
  return db.select(answerFields).from(aiMessages)
    .innerJoin(aiThreads, eq(aiThreads.id, aiMessages.threadId))
    .innerJoin(userMessage, eq(userMessage.id, aiMessages.questionId))
    .where(and(eq(aiThreads.paperId, paperId), eq(aiMessages.role, 'assistant'),
      // Failures recorded by earlier versions have no explanation to show.
      or(ne(aiMessages.state, 'failed'), ne(aiMessages.content, ''))))
    .orderBy(asc(aiMessages.createdAt), asc(aiMessages.id)).all().map(toAnswer)
    .map((answer) => answer.state === 'complete' ? { ...answer, issues: currentIssues(pages, answer) } : answer)
}

/** Recent questions on any paper, so every screen can show what is running and what just finished. */
export function recentActivity(db: ReaderDatabase, now = new Date()): AiActivity {
  return db.select({
    id: aiMessages.id, paperId: papers.id, paperTitle: papers.title, question: userMessage.content, state: aiMessages.state,
  }).from(aiMessages)
    .innerJoin(aiThreads, eq(aiThreads.id, aiMessages.threadId))
    .innerJoin(papers, eq(papers.id, aiThreads.paperId))
    .innerJoin(userMessage, eq(userMessage.id, aiMessages.questionId))
    .where(and(eq(aiMessages.role, 'assistant'), isNull(papers.deletedAt), gte(aiMessages.createdAt, new Date(now.getTime() - 60 * 60 * 1000))))
    .orderBy(desc(aiMessages.createdAt)).limit(20).all()
}

/** Close answers that a crash left unfinished. Their reservation assumed the longest possible request. */
export function settleAbandonedAnswers(db: ReaderDatabase) {
  const rows = db.select({ id: aiMessages.id, provider: aiMessages.provider, model: aiMessages.model, inputTokens: aiMessages.inputTokens })
    .from(aiMessages).where(and(eq(aiMessages.role, 'assistant'), eq(aiMessages.state, 'pending'))).all()
  for (const { id, provider, model, inputTokens: reserved } of rows) {
    // The reservation counts bytes. English prose averages about four bytes per token.
    const inputTokens = Math.ceil(reserved / 4)
    const cost = costMicros({ name: provider ?? '', model: model ?? '', baseUrl: null }, inputTokens, 0)
    failAiAnswer(db, id, { inputTokens, outputTokens: 0, costMicros: cost }, 'Reader closed before this answer finished. Ask again to get an answer.', true)
  }
  return rows.length
}

export function saveAiAnswerAsNote(db: ReaderDatabase, answerId: string) {
  return db.transaction((tx) => {
    const answer = tx.select({
      ...answerFields,
      paperId: aiThreads.paperId,
      savedNoteId: aiMessages.savedNoteId,
    }).from(aiMessages)
      .innerJoin(aiThreads, eq(aiThreads.id, aiMessages.threadId))
      .innerJoin(userMessage, eq(userMessage.id, aiMessages.questionId))
      .where(and(eq(aiMessages.id, answerId), eq(aiMessages.role, 'assistant'), eq(aiMessages.state, 'complete'))).get()
    if (!answer?.paperId) return null

    const existing = answer.savedNoteId && findNote(tx, answer.savedNoteId)
    if (existing) return { note: existing, created: false }

    const issues = currentIssues(readPages(tx, answer.paperId), answer)
    const verification = issues.length
      ? ['### Verification flags', ...issues.map((issue) => '- ' + issue.message)].join('\n')
      : ''
    const bodyMd = [
      '> AI-written answer. Review the source before using this text.',
      '**Question** ' + answer.question,
      answer.text,
      verification,
    ].filter(Boolean).join('\n\n')
    const note = saveNote(tx, answer.paperId, { noteType: 'paper', bodyMd }, { aiWritten: true })
    if (!note) throw new Error('AI note was not saved.')
    tx.update(aiMessages).set({ savedNoteId: note.id, updatedAt: new Date() })
      .where(eq(aiMessages.id, answerId)).run()
    return { note, created: true }
  }, { behavior: 'immediate' })
}
