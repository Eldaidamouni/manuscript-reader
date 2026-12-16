import { citationNumbers, citationOrder, citekeysIn, clusterLabel, type CitationLook } from "../shared/citations";
import { citationSpans, type CitationSpan } from "./manuscriptMarks";

/** One change to the text, as CodeMirror takes it. */
export interface TextChange { from: number; to: number; insert: string }

const closing = /[.,;:!?]/u;
const wordCharacter = /[\p{L}\p{N}]/u;
const blank = /[ \t]/u;

/**
 * Cite `key` at the cursor. The citation goes before the sentence's closing punctuation, with one space before it.
 * A citation right next to that place takes the key into its group instead ("[@a; @b]"), keeping its page numbers;
 * a key already in that group changes nothing. The cursor stays after the punctuation it was after. A cursor inside
 * a citation (possible with citation keys shown) joins that citation.
 */
export function citeAt(text: string, at: number, key: string): { change: TextChange | null; cursor: number } {
  const spans = citationSpans(text);
  // With citation keys shown the cursor can sit inside a citation: the key joins that citation, never a second
  // bracket inside it, and the cursor goes after it.
  const inside = spans.find(({ from, to }) => from < at && at < to);
  if (inside) {
    if (inside.keys.includes(key)) return { change: null, cursor: at };
    const change = inside.bracketed
      ? { from: inside.to - 1, to: inside.to - 1, insert: `; @${key}` }
      : { from: inside.from, to: inside.to, insert: `[${text.slice(inside.from, inside.to)}; @${key}]` };
    return { change, cursor: inside.to + change.insert.length - (change.to - change.from) };
  }
  let place = at;
  // Inside a word, the end of the word.
  if (place > 0 && wordCharacter.test(text[place - 1] ?? "") && wordCharacter.test(text[place] ?? "")) {
    while (wordCharacter.test(text[place] ?? "")) place += 1;
  }
  while (place > 0 && closing.test(text[place - 1])) place -= 1;

  let left = place;
  while (left > 0 && blank.test(text[left - 1])) left -= 1;
  let right = place;
  while (right < text.length && blank.test(text[right])) right += 1;
  const next = spans.find(({ to }) => to === left) ?? spans.find(({ from }) => from === right);
  // Moved forward to the end of a word, the cursor follows the citation.
  const cursorAt = Math.max(at, place);
  const moved = (change: TextChange) => ({
    change, cursor: cursorAt >= change.to ? cursorAt + change.insert.length - (change.to - change.from) : cursorAt,
  });
  if (next) {
    if (next.keys.includes(key)) return { change: null, cursor: at };
    return moved(next.bracketed
      ? { from: next.to - 1, to: next.to - 1, insert: `; @${key}` }
      : { from: next.from, to: next.to, insert: `[${text.slice(next.from, next.to)}; @${key}]` });
  }
  const space = place > 0 && !/\s/u.test(text[place - 1]) ? " " : "";
  const change = { from: place, to: place, insert: `${space}[@${key}]` };
  return { change, cursor: cursorAt + change.insert.length };
}

/**
 * Where a citation is drawn: with the spaces before it, so one Backspace leaves no space behind. A raised number
 * hides them ("risk [@a]." reads "risk¹."); "(n)" draws one space. At a line's start nothing is taken.
 */
export function shownRange(text: string, span: Pick<CitationSpan, "from" | "to">) {
  let from = span.from;
  while (from > 0 && blank.test(text[from - 1])) from -= 1;
  if (from === 0 || text[from - 1] === "\n") from = span.from;
  return { from, to: span.to };
}

/**
 * Take one paper out of a citation as one change. Other papers keep their page numbers and words; when the last one
 * goes, the whole citation goes with the spaces before it.
 */
export function removeFromCitation(text: string, span: CitationSpan, key: string): TextChange {
  if (span.keys.every((each) => each === key)) {
    const { from } = shownRange(text, span);
    return { from, to: span.to, insert: "" };
  }
  const inner = text.slice(span.from + 1, span.to - 1);
  const kept = inner.split(";").filter((item) => !citekeysIn(item).includes(key)).map((item) => item.trim());
  return { from: span.from + 1, to: span.to - 1, insert: kept.join("; ") };
}

/**
 * Each citation's label as Word prints it in the project's style, from the same numbering as the References list.
 * A key with no reference shows as "?" and is listed in `unknown`.
 */
export function citationLabels(text: string, spans: CitationSpan[], projectKeys: Iterable<string>, look: CitationLook) {
  const numbers = citationNumbers(citationOrder(text, projectKeys));
  return spans.map(({ keys }) => {
    const unknown = keys.filter((key) => !numbers.has(key));
    const label = clusterLabel(keys.map((key) => numbers.get(key) ?? ""), look);
    return { label, unknown };
  });
}
