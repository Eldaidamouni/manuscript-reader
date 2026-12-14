import { z } from "zod";

/** The words of a search, without punctuation or operators. */
export const searchTerms = (query: string) => query.match(/[\p{L}\p{N}\p{M}]+/gu)?.slice(0, 50) ?? [];

/** Longer words also match words that begin with them. Short words and numbers would match too much. */
export const matchesBeginnings = (term: string) => term.length >= 3 && /^\p{L}/u.test(term);

/** Lower case without accents, with one character for each in the original, so that positions stay the same. */
export function foldText(text: string) {
  return Array.from({ length: text.length }, (_, index) => {
    const plain = text[index].normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
    return plain.length === 1 ? plain : text[index];
  }).join("");
}

export interface WordHit { start: number; end: number; term: number; exact: boolean }

/** Every word that a search term matches. A word broken by a hyphen at a line end counts as one. */
export function findWords(text: string, terms: string[]): WordHit[] {
  const wanted = terms.map(foldText);
  const folded = foldText(text);
  const hits: WordHit[] = [];
  const words = [...folded.matchAll(/[\p{L}\p{N}]+/gu)].map((word) => ({ word: word[0], start: word.index, end: word.index + word[0].length }));
  const add = (word: string, start: number, end: number) => {
    const exact = wanted.indexOf(word);
    const term = exact >= 0 ? exact : wanted.findIndex((item) => matchesBeginnings(item) && word.startsWith(item));
    if (term >= 0) hits.push({ start, end, term, exact: exact >= 0 });
    return term >= 0;
  };
  for (const [index, { word, start, end }] of words.entries()) {
    const next = words[index + 1];
    const broken = next && /^[-‐­]\s+$/u.test(folded.slice(end, next.start));
    if (broken && add(word + next.word, start, next.end)) continue;
    add(word, start, end);
  }
  return hits;
}

/** The closest group of hits with the most different terms, exact words first. */
export function closestHits(hits: WordHit[], within: number) {
  let best: WordHit[] = [];
  let score = 0;
  for (const [index, first] of hits.entries()) {
    const group: WordHit[] = [];
    for (const hit of hits.slice(index)) {
      if (hit.start > first.start + within) break;
      group.push(hit);
    }
    const value = new Set(group.map(({ term }) => term)).size * 10 + (group.some(({ exact }) => exact) ? 1 : 0);
    if (value > score) [best, score] = [group, value];
  }
  return best;
}

/** A phrase as Find looks for it: spacing can vary, and a line end can break a word or follow a hyphen. */
export function findPattern(query: string) {
  const phrase = query.replace(/\s+/gu, " ").trim();
  if (!phrase) return null;
  let previous = "";
  const source = Array.from(phrase, (character) => {
    const part = character === " " ? "\\s+" : /[-‐‑–]/u.test(character) ? "[-‐‑–]\\s*"
      : character.replace(/[\\^$.*+?()[\]{}|/]/u, "\\$&");
    const inside = /\p{L}/u.test(previous) && /\p{L}/u.test(character);
    previous = character;
    return (inside ? "(?:[-‐]\\s+)?" : "") + part;
  }).join("");
  return new RegExp(source, "giu");
}

export const paperMatchesSchema = z.array(z.object({
  paperId: z.ulid(),
  /** Pages and notes with a match. */
  pages: z.number().int().nonnegative(),
  notes: z.number().int().nonnegative(),
  places: z.array(z.object({
    kind: z.enum(["page", "note"]),
    pageNumber: z.number().int().positive().nullable(),
    highlightId: z.ulid().nullable(),
    parts: z.array(z.object({ text: z.string(), hit: z.boolean() })),
  })),
}));
export type PaperMatches = z.infer<typeof paperMatchesSchema>[number];
export type MatchPlace = PaperMatches["places"][number];
