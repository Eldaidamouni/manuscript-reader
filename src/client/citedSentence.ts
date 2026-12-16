import type { Paper } from "../shared/library";
import { sentenceAt } from "../shared/sentences";
import { citationSpans } from "./manuscriptMarks";

/** A sentence of the page that cites at least one paper, as "Find stronger evidence" sends it. */
export interface CitedSentence {
  from: number;
  to: number;
  /** The sentence as written, citations included; the server takes its numbers and citations out. */
  sentence: string;
  /** The keys it cites, each once, as written. */
  keys: string[];
  /** The project papers among them: the current sources, which the lists leave out. */
  sourcePaperIds: string[];
}

/** The sentence at a place in the page, when it cites something; otherwise null. */
export function citedSentenceAt(markdown: string, position: number, papers: Pick<Paper, "id" | "citekey">[]): CitedSentence | null {
  const found = sentenceAt(markdown, position);
  if (!found) return null;
  const keys: string[] = [];
  for (const key of citationSpans(found.text).flatMap((span) => span.keys)) {
    if (!keys.some((known) => known.toLowerCase() === key.toLowerCase())) keys.push(key);
  }
  if (!keys.length) return null;
  const sourcePaperIds = keys.flatMap((key) => papers.find(({ citekey }) => citekey?.toLowerCase() === key.toLowerCase())?.id ?? []);
  return { from: found.from, to: found.to, sentence: found.text, keys, sourcePaperIds: [...new Set(sourcePaperIds)].slice(0, 20) };
}
