const segmenter = new Intl.Segmenter('en', { granularity: 'sentence' })
const abbreviation = /(?:\b(?:et al|vs|cf|e\.g|i\.e|approx|ca|Fig|Figs|Tab|Eq|Ref|Refs|Dr|Prof|No|Suppl|St)|\b\p{Lu})\.["”')\]*_]*\s+$/u

/** Split text into sentences without ending one at “et al.”, “vs.”, or an initial. */
export function splitSentences(text: string) {
  const result: { segment: string; index: number }[] = []
  for (const { segment, index } of segmenter.segment(text)) {
    const previous = result.at(-1)
    if (previous && abbreviation.test(previous.segment) && !/\n\s*$/.test(previous.segment)) previous.segment += segment
    else result.push({ segment, index })
  }
  return result
}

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
