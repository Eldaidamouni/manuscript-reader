import type { PDFDocumentProxy, PDFPageProxy } from "pdfjs-dist";

/** Part of a page, as fractions of its width and height. */
export interface Region { left: number; top: number; right: number; bottom: number }
export interface Place { pageNumber: number; region: Region; /** Set when the place is one numbered reference. */ label?: string }
export interface PageLink { region: Region; url?: string; place?: Place }
export interface Caption { label: string; kind: "figure" | "table"; title: string; place: Place }

type Viewport = ReturnType<PDFPageProxy["getViewport"]>;
type TextPiece = { str: string; fontName: string; height: number; hasEOL: boolean; transform: number[] };

const clamp = (value: number) => Math.min(1, Math.max(0, value));

export function regionOf(viewport: Viewport, rect: number[]): Region {
  const [x1, y1, x2, y2] = viewport.convertToViewportRectangle(rect) as number[];
  return {
    left: clamp(Math.min(x1, x2) / viewport.width), right: clamp(Math.max(x1, x2) / viewport.width),
    top: clamp(Math.min(y1, y2) / viewport.height), bottom: clamp(Math.max(y1, y2) / viewport.height),
  };
}

export interface TextLine extends Region { text: string }

/** The printed lines of a page, in reading order. */
export function linesOf(items: (TextPiece & { width: number })[], viewport: Viewport): TextLine[] {
  const lines: TextLine[] = [];
  let open: TextLine | null = null;
  for (const { str, width, height, hasEOL, transform: [, , , , x, y] } of items) {
    if (str.trim()) {
      const box = regionOf(viewport, [x, y - height * 0.25, x + width, y + height * 0.85]);
      if (open) {
        const line: TextLine = open;
        Object.assign(line, {
          text: line.text + str, left: Math.min(line.left, box.left), right: Math.max(line.right, box.right),
          top: Math.min(line.top, box.top), bottom: Math.max(line.bottom, box.bottom),
        });
      } else lines.push(open = { ...box, text: str.trimStart() });
    } else if (open) open.text += str;
    if (hasEOL) open = null;
  }
  return lines;
}

// A DOI such as "10.1001/…" can also start a line.
const entryStart = /^[[(]?(\d{1,3})(?:[\].)]+(?!\d)\s*|\s+)\S/u;

/**
 * The numbered reference printed at a place. Section headings and tables can also start with a number,
 * so an entry needs a year and a neighbour with the next or previous number.
 * Some links point between two entries. The number in the link's name, such as "bib23", then decides.
 */
export function referenceAt(lines: TextLine[], at: { left: number; right: number; top: number; named?: number }): { number: number; region: Region } | undefined {
  const starts = lines.flatMap((line, index) => {
    const number = Number(entryStart.exec(line.text)?.[1]);
    return number ? [{ line, index, number }] : [];
  });
  const near = starts.filter(({ line }) => line.left >= at.left - 0.03 && line.left <= at.right && line.top >= at.top - 0.012 && line.top <= at.top + 0.03)
    .sort((a, b) => Number(b.number === at.named) - Number(a.number === at.named) || Math.abs(a.line.top - at.top) - Math.abs(b.line.top - at.top));
  for (const { line, index, number } of near) {
    const at = starts.findIndex((start) => start.index === index);
    if (starts[at + 1]?.number !== number + 1 && starts[at - 1]?.number !== number - 1) continue;
    const entry = [line];
    for (const next of lines.slice(index + 1)) {
      const before = entry[entry.length - 1];
      const height = before.bottom - before.top;
      if (Number(entryStart.exec(next.text)?.[1]) === number + 1 || entry.length > 12) break;
      // The entry ends with its column, or at a gap.
      if (next.top < before.top || next.top > before.bottom + height || Math.abs(next.left - line.left) > 0.1) break;
      entry.push(next);
    }
    if (!/\b(?:19|20)\d{2}\b/u.test(entry.map(({ text }) => text).join(" "))) continue;
    const edge = (side: keyof Region, pick: typeof Math.min) => pick(...entry.map((part) => part[side]));
    return { number, region: {
      left: clamp(edge("left", Math.min) - 0.012), right: clamp(edge("right", Math.max) + 0.012),
      top: clamp(edge("top", Math.min) - 0.004), bottom: clamp(edge("bottom", Math.max) + 0.004),
    } };
  }
  return undefined;
}

const pageLines = new WeakMap<PDFDocumentProxy, Map<number, Promise<TextLine[]>>>();

/** Many links lead to the same page of references, so its text is read once. */
function readLines(document: PDFDocumentProxy, pageNumber: number) {
  const pages = pageLines.get(document) ?? new Map<number, Promise<TextLine[]>>();
  pageLines.set(document, pages);
  const known = pages.get(pageNumber);
  if (known) return known;
  const lines = document.getPage(pageNumber).then(async (page) =>
    linesOf((await page.getTextContent()).items.filter((item) => "str" in item), page.getViewport({ scale: 1 })));
  pages.set(pageNumber, lines);
  return lines;
}

/** Where a link inside the PDF leads. Short targets grow enough to show a whole reference. */
export async function destinationPlace(document: PDFDocumentProxy, raw: unknown): Promise<Place | undefined> {
  const target: unknown = typeof raw === "string" ? await document.getDestination(raw) : raw;
  if (!Array.isArray(target)) return undefined;
  const [page, kind, ...numbers] = target as [unknown, { name?: string }, ...(number | null)[]];
  const index = typeof page === "number" ? page : await document.getPageIndex(page as Parameters<PDFDocumentProxy["getPageIndex"]>[0]);
  const viewport = (await document.getPage(index + 1)).getViewport({ scale: 1 });
  const region: Region = { left: 0, top: 0, right: 1, bottom: 1 };
  let column: { left: number; right: number } | undefined;
  if (kind?.name === "FitR" && numbers.length >= 4 && numbers.every((value) => typeof value === "number")) {
    Object.assign(region, regionOf(viewport, numbers as number[]));
    column = { left: region.left, right: region.right };
  } else {
    const top = kind?.name === "XYZ" ? numbers[1] : kind?.name === "FitH" || kind?.name === "FitBH" ? numbers[0] : null;
    const left = kind?.name === "XYZ" ? numbers[0] : null;
    if (typeof top === "number") {
      const start = regionOf(viewport, [left ?? 0, top, left ?? 0, top]);
      // In a page of two columns, show the column that holds the target.
      Object.assign(region, { top: start.top, left: start.left > 0.45 ? start.left : 0 });
      if (typeof left === "number") column = region.left ? { left: region.left, right: 1 } : { left: 0, right: 0.45 };
    }
    region.bottom = region.top;
  }
  // A taller target is a figure or table. Without a column, a page of two columns could give the wrong reference.
  if (column && region.bottom - region.top < 0.2) {
    const named = typeof raw === "string" ? Number(/\d+$/u.exec(raw)?.[0]) : undefined;
    const reference = referenceAt(await readLines(document, index + 1).catch(() => []), { ...column, top: region.top, named });
    if (reference) return { pageNumber: index + 1, region: reference.region, label: `Reference ${reference.number}` };
  }
  region.bottom = Math.min(1, Math.max(region.bottom, region.top + 0.14));
  region.top = Math.max(0, region.top - 0.004);
  return { pageNumber: index + 1, region };
}

export async function readPageLinks(document: PDFDocumentProxy, pageNumber: number): Promise<PageLink[]> {
  const page = await document.getPage(pageNumber);
  const viewport = page.getViewport({ scale: 1 });
  const annotations = await page.getAnnotations() as { subtype?: string; rect: number[]; url?: string; dest?: unknown }[];
  const links = await Promise.all(annotations.filter(({ subtype }) => subtype === "Link").map(async ({ rect, url, dest }): Promise<PageLink | null> => {
    const region = regionOf(viewport, rect);
    if (url) return /^https?:\/\//i.test(url) ? { region, url } : null;
    const place = dest ? await destinationPlace(document, dest).catch(() => undefined) : undefined;
    return place ? { region, place } : null;
  }));
  return links.filter((link) => link !== null);
}

/** The link at a point, with a small margin because reference numbers are tiny. */
export function linkAt(links: PageLink[], x: number, y: number) {
  const margin = 0.004;
  return links.find(({ region }) => x >= region.left - margin && x <= region.right + margin && y >= region.top - margin && y <= region.bottom + margin);
}

/** Distance between two lines, measured across the direction of writing so that sideways pages work too. */
function lineGap({ transform: [a, b, , , x, y] }: TextPiece, { transform: [, , , , nextX, nextY] }: TextPiece) {
  return Math.abs(a * (nextY - y) - b * (nextX - x)) / (Math.hypot(a, b) || 1);
}

const captionStart = /^\s*((?:supplementa(?:ry|l)\s+)?(table|figure|fig\.?)\s*(S?\d+[A-Z]?|[IVX]+))\b(?![)\],;])(\s*[.:|]?)(.*)$/iu;

/** Captions on one page. `linked` tells whether a link leads to a point, which settles doubtful cases. */
export function captionsIn(items: TextPiece[], linked: (x: number, y: number) => boolean) {
  const found: { label: string; kind: Caption["kind"]; title: string; x: number; y: number; height: number }[] = [];
  const pieces = items.filter(({ str, hasEOL }) => str || hasEOL);
  for (const [index, piece] of pieces.entries()) {
    const before = pieces.slice(0, index).findLast(({ str }) => str.trim());
    const startsLine = index === 0 || pieces[index - 1].hasEOL;
    if (!startsLine || !/^\s*(?:table|fig|supp)/i.test(piece.str)) continue;
    // Read two lines: the label may stand alone above its title.
    let text = "";
    let lines = 0;
    let previous = piece;
    for (const next of pieces.slice(index, index + 60)) {
      // A wider gap than between lines of text separates a caption from the table under it.
      if (lines > 0 && next.str.trim() && lineGap(previous, next) > piece.height * 1.75) break;
      if (next.str.trim()) previous = next;
      text += next.str;
      if (next.hasEOL) {
        lines += 1;
        if (lines === 3 || (lines === 2 && text.length > 60)) break;
        text = text.replace(/-$/, "") + (text.endsWith("-") ? "" : "\n");
      }
    }
    const [first, ...rest] = text.split("\n");
    const match = captionStart.exec(first);
    if (!match) continue;
    const [, label, word, number, mark, tail] = match;
    // "Table S2." at the end of a sentence is a mention, not a caption.
    if (mark.trim() && !tail.trim()) continue;
    const [x, y] = [piece.transform[4], piece.transform[5]];
    const capital = word === word.toUpperCase() && word.length > 3;
    const differs = !before || before.fontName !== piece.fontName || Math.abs(before.height - piece.height) > 0.4;
    if (!capital && !differs && !linked(x, y)) continue;
    const whole = [tail, ...rest].join(" ").replace(/\s+/g, " ").trim();
    const title = /^.{25,}?[.](?=\s+\p{Lu})/u.exec(whole)?.[0] ?? whole;
    if (/^(?:shows?|presents?|lists?|summari[sz]es|illustrates?|demonstrates?|depicts?|and|for|in|of)\b/.test(title)) continue;
    const kind = /^t/i.test(word) ? "table" as const : "figure" as const;
    const prefix = /^supp/i.test(label) ? "Supplementary " : "";
    found.push({
      label: `${prefix}${kind === "table" ? "Table" : "Figure"} ${number.toUpperCase()}`, kind,
      title: title.length > 150 ? `${title.slice(0, 150).replace(/\s+\S*$/, "")}…` : title, x, y, height: piece.height,
    });
  }
  return found;
}

/** Every figure and table, in reading order. A continued table appears once. */
export async function findCaptions(document: PDFDocumentProxy, linksOn: (page: number) => Promise<PageLink[]>): Promise<Caption[]> {
  const numbers = Array.from({ length: document.numPages }, (_, index) => index + 1);
  const targets = (await Promise.all(numbers.map(linksOn))).flatMap((links) => links.flatMap(({ place }) => place ?? []));
  const captions = new Map<string, Caption>();
  for (const pageNumber of numbers) {
    const page = await document.getPage(pageNumber);
    const viewport = page.getViewport({ scale: 1 });
    const here = targets.filter((place) => place.pageNumber === pageNumber);
    const pointOf = (x: number, y: number) => regionOf(viewport, [x, y, x, y]);
    const targetAt = (x: number, y: number) => {
      const point = pointOf(x, y);
      return here.filter(({ region }) => point.left >= region.left - 0.04 && point.left <= region.right && point.top >= region.top - 0.02 && point.top <= region.bottom + 0.03)
        .sort((left, right) => (right.region.bottom - right.region.top) - (left.region.bottom - left.region.top)).at(0);
    };
    const content = await page.getTextContent();
    const items = content.items.filter((item) => "str" in item) as TextPiece[];
    for (const { label, kind, title, x, y, height } of captionsIn(items, (atX, atY) => !!targetAt(atX, atY))) {
      if (captions.has(label) || /^\(?continued/i.test(title)) continue;
      const target = targetAt(x, y)?.region;
      const start = pointOf(x, y).top;
      const line = height / viewport.height;
      let region: Region;
      // A target tall enough to hold the figure or table itself is the best guide.
      if (target && target.bottom - target.top > 0.2) region = target;
      // Figures usually stand above their caption, and tables below it.
      else if (kind === "figure" && start > 0.35) region = { left: 0, right: 1, top: Math.max(0, start - 0.5), bottom: clamp(start + line * 5) };
      else region = { left: 0, right: 1, top: Math.max(0, start - line * 2), bottom: clamp(start + 0.5) };
      captions.set(label, { label, kind, title, place: { pageNumber, region } });
    }
  }
  return [...captions.values()];
}
