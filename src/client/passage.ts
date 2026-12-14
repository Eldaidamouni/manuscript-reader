import { closestHits, findWords } from "../shared/search";
import { supportsMarks } from "./findMarks";

const markName = "reader-passage";

/** What to point out on a page: the words an answer quotes, the numbers it states, or the words of a search. */
export interface Passage { quotes: string[]; numbers: string[]; /** Words of a library search. */ words?: string[] }

const numberToken = /(?<![\d.])\d+(?:,\d{3})*(?:\.\d+)?/gu;
const plainNumber = (number: string) => number.replaceAll(",", "");

/** The claim before a page reference, up to the start of its line or the reference before it. */
export function claimBefore(text: string, reference: number): Passage {
  const line = text.slice(text.lastIndexOf("\n", reference - 1) + 1, reference);
  const claim = line.split(/\[p\.\d{1,8}\]/iu).findLast((part) => /\d|\p{L}{4}/u.test(part)) ?? "";
  const quotes = [...claim.matchAll(/"([^"]+)"|“([^”]+)”/gu)].map((match) => match[1] ?? match[2]);
  const stated = claim.replace(/^\s*\d{1,3}[.)]\s/u, "").replace(/\b95\s?%/gu, "");
  const numbers = [...stated.matchAll(numberToken)].map(([number]) => plainNumber(number)).filter((number) => number.length > 1);
  return { quotes, numbers: [...new Set(numbers)] };
}

type Position = { node: Text; offset: number };

function readLayer(layer: Element) {
  let text = "";
  const positions: Position[] = [];
  const walker = document.createTreeWalker(layer, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    for (let offset = 0; offset <= node.length; offset += 1) {
      text += node.data[offset] ?? " ";
      positions.push({ node, offset });
    }
  }
  return { text, positions };
}

/** Letters and digits only. Spacing, hyphens, ligatures, and quote styles differ between a PDF and a quotation of it. */
function lettersOf(text: string) {
  let letters = "";
  const at: number[] = [];
  for (let index = 0; index < text.length; index += 1) {
    // Some journal fonts store "=" as "¼".
    if (text[index] === "¼") continue;
    for (const letter of text[index].normalize("NFKC").toLowerCase()) {
      if (!/[\p{L}\p{N}]/u.test(letter)) continue;
      letters += letter;
      for (let unit = 0; unit < letter.length; unit += 1) at.push(index);
    }
  }
  return { letters, at };
}

/** Where a quotation is in a page's text, as start and end positions. Its first or last words are enough when a printed note number interrupts it. */
export function locateQuote(text: string, quote: string): [number, number][] {
  const page = lettersOf(text);
  const found: [number, number][] = [];
  let from = 0;
  for (const part of quote.split(/\[\s*(?:\.{3}|…)\s*\]|\.{3,}|…/u)) {
    const { letters } = lettersOf(part);
    if (!letters) continue;
    const tries = letters.length > 60 ? [letters, letters.slice(0, 40), letters.slice(-40)] : [letters];
    for (const words of tries) {
      const start = page.letters.indexOf(words, from);
      if (start < 0) continue;
      from = start + words.length;
      found.push([page.at[start], page.at[from - 1] + 1]);
      break;
    }
  }
  return found;
}

/** The closest group of the stated numbers. One whole number alone could be anywhere, so it is not enough. */
export function locateNumbers(text: string, numbers: string[]): [number, number][] {
  const hits = [...text.matchAll(numberToken)].map((match) => ({ number: plainNumber(match[0]), start: match.index, end: match.index + match[0].length }))
    .filter(({ number }) => numbers.includes(number));
  const span = (group: typeof hits) => group.length ? group[group.length - 1].end - group[0].start : Infinity;
  let best: typeof hits = [];
  for (const [index, first] of hits.entries()) {
    const group: typeof hits = [];
    for (const hit of hits.slice(index)) {
      if (hit.start > first.start + 400) break;
      if (!group.some(({ number }) => number === hit.number)) group.push(hit);
    }
    if (group.length > best.length || (group.length === best.length && span(group) < span(best))) best = group;
  }
  if (best.length < 2 && !best[0]?.number.includes(".")) return [];
  return best.map(({ start, end }) => [start, end]);
}

export function clearPassage() {
  if (supportsMarks()) CSS.highlights.delete(markName);
}

/** Mark a passage on a drawn page without changing its elements. Returns where it starts. */
export function markPassage(page: Element, { quotes, numbers, words = [] }: Passage) {
  const layer = page.querySelector(".textLayer");
  if (!layer) return undefined;
  const { text, positions } = readLayer(layer);
  const quoted = quotes.flatMap((quote) => locateQuote(text, quote));
  const searched = words.length ? closestHits(findWords(text, words), 220).map(({ start, end }): [number, number] => [start, end]) : [];
  const places = quoted.length ? quoted : searched.length ? searched : locateNumbers(text, numbers);
  if (!places.length) return undefined;
  const ranges = places.map(([start, end]) => {
    const range = document.createRange();
    range.setStart(positions[start].node, positions[start].offset);
    range.setEnd(positions[end - 1].node, positions[end - 1].offset + 1);
    return range;
  });
  if (supportsMarks()) CSS.highlights.set(markName, new Highlight(...ranges));
  return { range: ranges[0], kind: quoted.length ? "quote" as const : searched.length ? "words" as const : "numbers" as const };
}
