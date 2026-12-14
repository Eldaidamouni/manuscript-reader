import type { LibraryHighlight, LibraryHighlightInput, Page } from "../shared/library";

type Marked = Pick<LibraryHighlightInput, "pageNumber" | "rects">;

/** The pages a highlight is on, in order. */
export const pagesOf = ({ pageNumber, rects }: Marked) =>
  [...new Set([pageNumber, ...rects.map((rect) => rect.pageNumber ?? pageNumber)])].sort((left, right) => left - right);

/** The part of a highlight that is on one page. */
export const partOn = (highlight: Marked, page: number) => highlight.rects.filter((rect) => (rect.pageNumber ?? highlight.pageNumber) === page);

export const pagesLabel = (highlight: Marked | LibraryHighlight) => {
  const pages = pagesOf(highlight);
  return pages.length > 1 ? `Pages ${pages[0]}–${pages[1]}` : `Page ${pages[0]}`;
};

const lettersIn = (text: string) => text.toLowerCase().replace(/[^\p{L}]+/gu, "");

/** The letters of lines that repeat on several pages, such as a running head. Their numbers can differ. Longest first. */
export function repeatedLines(pages: Pick<Page, "text">[]) {
  const counts = new Map<string, number>();
  for (const { text } of pages) {
    for (const key of new Set(text.split("\n").map(lettersIn))) if (key.length >= 3) counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts].filter(([, count]) => count >= 3).map(([key]) => key).sort((left, right) => right.length - left.length);
}

export interface Piece { text: string; top: number; bottom: number }

/**
 * The pieces of a page that are its running head, footer, or page number. Whole printed lines are judged,
 * because a PDF can store each word apart, and a word such as "mortality" can be in a running title and in the text.
 */
export function pageFurniture<Item extends Piece>(pieces: Item[], repeated: string[]): Set<Item> {
  const lines: Item[][] = [];
  for (const piece of pieces) {
    if (!piece.text.trim() || (piece.bottom > 0.11 && piece.top < 0.89)) continue;
    const middle = (piece.top + piece.bottom) / 2;
    const line = lines.find(([first]) => Math.abs((first.top + first.bottom) / 2 - middle) < 0.006);
    if (line) line.push(piece);
    else lines.push([piece]);
  }
  return new Set(lines.filter((line) => {
    const letters = lettersIn(line.map(({ text }) => text).join(""));
    // A number alone can also be the last row of a table, so it counts only at the very edge.
    if (/^(?:p|page)?(?:of)?$/u.test(letters)) return line.every(({ top, bottom }) => bottom < 0.07 || top > 0.93);
    // Some PDFs store the footer and the head as one line.
    if (letters.length >= 8 && repeated.some((key) => key.includes(letters))) return true;
    const rest = repeated.reduce((left, key) => left.replaceAll(key, ""), letters);
    return rest.length <= letters.length * 0.25;
  }).flat());
}

interface Box { left: number; top: number; right: number; bottom: number }
export interface SelectedPart { pageNumber: number; text: string; skipped: Box[] }

/** The selected text of each page, without the running heads and page numbers between the pages. */
export function selectedParts(range: Range, container: Element, repeated: string[]): SelectedPart[] {
  const parts: SelectedPart[] = [];
  for (const page of container.querySelectorAll<HTMLElement>(".page")) {
    const layer = page.querySelector(".textLayer");
    if (!layer || !range.intersectsNode(layer)) continue;
    const frame = page.getBoundingClientRect();
    const pieces: (Piece & Box & { node: Node })[] = [];
    const walker = document.createTreeWalker(layer, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const box = node instanceof Text ? node.parentElement?.getBoundingClientRect() : undefined;
      if (node instanceof Text ? !box : (node as Element).tagName !== "BR") continue;
      pieces.push({
        node, text: node instanceof Text ? node.data : "",
        left: box ? (box.left - frame.left) / frame.width : 0, right: box ? (box.right - frame.left) / frame.width : 0,
        top: box ? (box.top - frame.top) / frame.height : 0, bottom: box ? (box.bottom - frame.top) / frame.height : 0,
      });
    }
    const furniture = pageFurniture(pieces, repeated);
    const skipped: Box[] = [];
    let text = "";
    for (const piece of pieces) {
      const { node } = piece;
      if (!range.intersectsNode(node)) continue;
      if (!(node instanceof Text)) text += "\n";
      else if (furniture.has(piece)) skipped.push(piece);
      else text += node.data.slice(node === range.startContainer ? range.startOffset : 0, node === range.endContainer ? range.endOffset : undefined);
    }
    const clean = text.replace(/\s+/gu, " ").trim();
    if (clean) parts.push({ pageNumber: Number(page.dataset.pageNumber), text: clean, skipped });
  }
  return parts;
}

/** Whether a marked rectangle belongs to text that was left out. */
export const isSkipped = ({ left, right, top, bottom }: Box, skipped: Box[]) => {
  const [x, y] = [(left + right) / 2, (top + bottom) / 2];
  return skipped.some((box) => x >= box.left - 0.01 && x <= box.right + 0.01 && y >= box.top - 0.005 && y <= box.bottom + 0.005);
};
