import type { AiAnswer } from '../shared/ai'

export type AnswerResult = { answer: AiAnswer } | { error: string }

const running = new Map<string, { controller: AbortController; result: Promise<unknown> }>()

/** Start work that belongs to the server. It continues when the page that asked for it closes. */
export function startAnswer<Result = AnswerResult>(id: string, work: (signal: AbortSignal) => Promise<Result>) {
  const controller = new AbortController()
  const result = work(controller.signal).finally(() => running.delete(id))
  running.set(id, { controller, result })
  return result
}

export async function stopAnswer(id: string) {
  const job = running.get(id)
  if (!job) return false
  job.controller.abort()
  await job.result
  return true
}

export const hasRunningAnswers = () => running.size > 0

/** Stop every answer before the database closes. */
export async function stopAllAnswers() {
  await Promise.allSettled([...running.keys()].map(stopAnswer))
}
