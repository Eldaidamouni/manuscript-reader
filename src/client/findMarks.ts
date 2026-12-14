import { findPattern } from "../shared/search";

const markName = "reader-find";
const currentName = "reader-find-current";

export interface Match { pageNumber: number; index: number }

export const supportsMarks = () => typeof CSS !== "undefined" && "highlights" in CSS && typeof Highlight !== "undefined";

/** Every match in one rendered text layer, in reading order. */
function matchesIn(layer: Element, pattern: RegExp, limit: number) {
  const ranges: Range[] = [];
  let text = "";
  const positions: { node: Text; offset: number }[] = [];
  const walker = document.createTreeWalker(layer, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    // Separate runs of text are separate words even when the PDF omits the space.
    const value = node.data + " ";
    for (let offset = 0; offset < value.length; offset += 1) {
      const character = /\s/.test(value[offset]) ? " " : value[offset].toLowerCase();
      if (character === " " && text.endsWith(" ")) continue;
      // A few letters change length in lower case. Keep one position per character.
      text += character.length === 1 ? character : value[offset];
      positions.push({ node, offset });
    }
  }
  for (const match of text.matchAll(pattern)) {
    if (ranges.length >= limit) break;
    const first = positions[match.index];
    const last = positions[match.index + match[0].length - 1];
    const range = document.createRange();
    range.setStart(first.node, Math.min(first.offset, first.node.length));
    range.setEnd(last.node, Math.min(last.offset + 1, last.node.length));
    ranges.push(range);
  }
  return ranges;
}

/**
 * Mark every match in the rendered text layers without changing their elements, so text selection is unaffected.
 * Returns the current match once its page is drawn.
 */
export function markMatches(container: HTMLElement, query: string, current?: Match | null) {
  if (!supportsMarks()) return undefined;
  const pattern = findPattern(query);
  CSS.highlights.delete(markName);
  CSS.highlights.delete(currentName);
  if (!pattern) return undefined;
  const ranges: Range[] = [];
  let found: Range | undefined;
  for (const layer of container.querySelectorAll(".textLayer")) {
    const here = matchesIn(layer, pattern, 2000 - ranges.length);
    ranges.push(...here);
    const pageNumber = Number(layer.closest<HTMLElement>(".page")?.dataset.pageNumber);
    // The stored text and the drawn text can differ slightly in their number of matches.
    if (current?.pageNumber === pageNumber) found = here[Math.min(current.index, here.length - 1)];
  }
  if (ranges.length) CSS.highlights.set(markName, new Highlight(...ranges));
  if (found) {
    const mark = new Highlight(found);
    mark.priority = 1;
    CSS.highlights.set(currentName, mark);
  }
  return found;
}
