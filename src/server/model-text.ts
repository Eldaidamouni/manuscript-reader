// Sentences are split in shared code, so the page finds the same sentences as the checks.
export { splitSentences } from '../shared/sentences'

/** Read the JSON object in a model's reply. Models sometimes wrap it in a code block or add a remark around it. */
export function parseModelJson(text: string): unknown {
  const fenced = [...text.matchAll(/```(?:json)?[^\S\n]*\n([\s\S]*?)\n\s*```/giu)].map((match) => match[1])
  const start = text.indexOf('{')
  for (const candidate of [text, ...fenced, start < 0 ? '' : text.slice(start, text.lastIndexOf('}') + 1)]) {
    try {
      const value: unknown = JSON.parse(candidate)
      if (value && typeof value === 'object') return value
    } catch {
      // Try the next form.
    }
  }
  throw new Error('The reply contains no JSON object.')
}
