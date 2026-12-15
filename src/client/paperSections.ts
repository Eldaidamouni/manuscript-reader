import type { PDFDocumentProxy } from "pdfjs-dist";
import { destinationPlace, regionOf } from "./pdfPlaces";
import type { Place } from "./pdfPlaces";

export interface Section { title: string; level: 1 | 2; place: Place }
interface OutlineEntry { title: string; dest: unknown; items: OutlineEntry[] }
interface Line { text: string; height: number; x: number; y: number }

const main = /^(?:\d{1,2}\.?\s+)?(?:abstract|introduction|background|(?:(?:materials?|patients|subjects|participants|research design)\s+(?:and|&)\s+)?methods|results|discussion|conclusions?|references|acknowledge?ments?|funding|data availability(?: statement)?|supplementary (?:data|materials?))$/i;
const minor = /^(?:\d{1,2}\.\d{1,2}\.?\s+)?(?:study (?:population|design|participants)|statistical anal[iy]s[ie]s|limitations|strengths and limitations|outcomes?|covariates)$/i;

/** Section headings among the lines of one page. A table can repeat the same words in smaller type. */
export function headingsIn(lines: Line[], bodyHeight: number) {
  return lines.flatMap((line) => {
    const title = line.text.replace(/\s+/g, " ").trim();
    const level = main.test(title) ? 1 as const : minor.test(title) ? 2 as const : null;
    // A sentence that breaks across lines can leave "methods" or "references" alone on one.
    if (!level || !/^[\d\p{Lu}]/u.test(title) || line.height < bodyHeight - 0.2) return [];
    return [{ title, level, x: line.x, y: line.y }];
  });
}

interface PageLines { lines: Line[]; place: (line: { x: number; y: number }) => Place }

async function readLines(document: PDFDocumentProxy, pageNumber: number, heights?: Map<number, number>): Promise<PageLines> {
  const page = await document.getPage(pageNumber);
  const viewport = page.getViewport({ scale: 1 });
  const lines: Line[] = [];
  let line: Line | null = null;
  for (const item of (await page.getTextContent()).items) {
    if (!("str" in item)) continue;
    const height = Math.round(item.height * 10) / 10;
    heights?.set(height, (heights.get(height) ?? 0) + item.str.length);
    if (item.str.trim()) {
      if (line) line.text += item.str;
      else line = { text: item.str, height, x: item.transform[4] as number, y: item.transform[5] as number };
    } else if (line) line.text += " ";
    if (item.hasEOL && line) { lines.push(line); line = null; }
  }
  if (line) lines.push(line);
  return {
    lines, place: ({ x, y }) => {
      const { top, left } = regionOf(viewport, [x, y, x, y]);
      const start = Math.max(0, top - 0.02);
      return { pageNumber, region: { left: left > 0.45 ? left - 0.01 : 0, right: left > 0.3 ? 1 : 0.5, top: start, bottom: Math.min(1, start + 0.03) } };
    },
  };
}

const letters = (text: string) => text.normalize("NFKD").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

/** The line that prints a heading: alone, followed by its text, or broken over two lines. */
export function headingLine<Printed extends { text: string }>(lines: Printed[], title: string) {
  const wanted = letters(title);
  const known = lines.map((line) => ({ line, text: letters(line.text) }));
  return (known.find(({ text }) => text === wanted)
    ?? known.find(({ text }) => text.length >= 10 && wanted.startsWith(text))
    ?? known.find(({ text }) => wanted.length >= 5 && text.startsWith(wanted)))?.line;
}

/** The PDF's own section list. Publishers often put everything under one entry with the title of the paper. */
async function outlineSections(document: PDFDocumentProxy): Promise<Section[]> {
  let entries = await document.getOutline() as OutlineEntry[] | null ?? [];
  while (entries.length === 1 && entries[0].items.length) entries = entries[0].items;
  const listed = entries.flatMap((entry) => [{ entry, level: 1 as const }, ...entry.items.map((child) => ({ entry: child, level: 2 as const }))]);
  const pages = new Map<number, Promise<PageLines>>();
  const sections = await Promise.all(listed.slice(0, 200).map(async ({ entry, level }) => {
    // "2.1 | Methods" and "Methods." are house styles of some publishers.
    const title = entry.title.replace(/\s*\|\s*/g, " ").replace(/\s+/g, " ").replace(/\.$/, "").trim();
    // Figures and tables have their own lists, and some lists contain link names such as "slink12".
    if (!title || /^(?:figure|fig\.|table)\s*\d/i.test(title) || /^[a-z_-]+\d+$/.test(title)) return null;
    const place = entry.dest ? await destinationPlace(document, entry.dest).catch(() => undefined) : undefined;
    if (!place) return null;
    // Many lists lead only to the top of the page, so look for the heading itself.
    const { pageNumber } = place;
    const page = pages.get(pageNumber) ?? readLines(document, pageNumber);
    pages.set(pageNumber, page);
    const printed = await page.then(({ lines, place: placeOf }) => {
      const line = headingLine(lines, title);
      return line && placeOf(line);
    }, () => undefined);
    const { left, top } = place.region;
    return { title, level, place: printed ?? { pageNumber, region: { left, right: 1, top, bottom: Math.min(1, top + 0.03) } } };
  }));
  return sections.filter((section) => section !== null);
}

async function printedSections(document: PDFDocumentProxy): Promise<Section[]> {
  const pages: PageLines[] = [];
  const heights = new Map<number, number>();
  for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber += 1) pages.push(await readLines(document, pageNumber, heights));
  const bodyHeight = [...heights].filter(([height]) => height > 0).sort((left, right) => right[1] - left[1])[0]?.[0] ?? 0;
  return pages.flatMap(({ lines, place }) => headingsIn(lines, bodyHeight).map(({ title, level, x, y }) => ({ title, level, place: place({ x, y }) })));
}

/** Some papers list the same section twice in a row, leading to the same page. */
function withoutRepeats(sections: Section[]) {
  return sections.filter((section, index) => {
    const before = sections[index - 1];
    return !before || letters(before.title) !== letters(section.title) || before.place.pageNumber !== section.place.pageNumber;
  });
}

export async function findSections(document: PDFDocumentProxy) {
  const listed = withoutRepeats(await outlineSections(document));
  return listed.length >= 3 ? listed : withoutRepeats(await printedSections(document));
}
