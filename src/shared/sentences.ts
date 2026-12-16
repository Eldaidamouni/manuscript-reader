const segmenter = new Intl.Segmenter("en", { granularity: "sentence" });
const abbreviation = /(?:\b(?:et al|vs|cf|e\.g|i\.e|approx|ca|Fig|Figs|Tab|Eq|Ref|Refs|Dr|Prof|No|Suppl|St)|\b\p{Lu})\.["”')\]*_]*\s+$/u;

/** Split text into sentences without ending one at “et al.”, “vs.”, or an initial. */
export function splitSentences(text: string) {
  const result: { segment: string; index: number }[] = [];
  for (const { segment, index } of segmenter.segment(text)) {
    const previous = result.at(-1);
    if (previous && abbreviation.test(previous.segment) && !/\n\s*$/.test(previous.segment)) previous.segment += segment;
    else result.push({ segment, index });
  }
  return result;
}

/** A heading line as Pandoc reads it, which ends a paragraph. */
const headingLine = /^ {0,3}#{1,6}(?:[ \t]|$)/u;
const ends = (line: string) => !line.trim() || headingLine.test(line);

/**
 * The sentence around a place in a Markdown text, with its offsets in that text. Only the paragraph around the place
 * is read: blank lines and headings end it. A place on a heading or a blank line has no sentence.
 */
export function sentenceAt(text: string, position: number): { from: number; to: number; text: string } | null {
  const lines = text.split("\n");
  let index = 0;
  let offset = 0;
  while (index < lines.length && position > offset + lines[index].length) offset += lines[index++].length + 1;
  if (index >= lines.length || ends(lines[index])) return null;
  let first = index;
  let start = offset;
  while (first > 0 && !ends(lines[first - 1])) start -= lines[--first].length + 1;
  let last = index;
  while (last + 1 < lines.length && !ends(lines[last + 1])) last += 1;
  const paragraph = lines.slice(first, last + 1).join("\n");
  const place = position - start;
  const segments = splitSentences(paragraph);
  const found = segments.find(({ segment, index: at }) => place < at + segment.length) ?? segments.at(-1);
  if (!found) return null;
  const body = found.segment.trim();
  if (!body) return null;
  const from = start + found.index + found.segment.length - found.segment.trimStart().length;
  return { from, to: from + body.length, text: body };
}
