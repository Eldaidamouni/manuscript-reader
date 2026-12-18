import { listIdentifiers } from "../shared/paper-list";

/**
 * The numbered reference list a paper prints, read from its stored page texts without AI (M82). A list is returned only
 * when it can be read reliably; otherwise the answer is null ("could not read"). Author-year lists are never guessed (D4).
 *
 * 1. Running heads and footers: a line near the top or bottom of a page (first or last three lines) printed on 3 or more
 *    pages is removed everywhere: with its digits ignored, or for a footer with a citation, by its exact words, or for
 *    one with a DOI, by the DOI (`furnitureKey`). The paper's own DOI, printed on its first page, needs 2 pages.
 *    A page number alone on the first or last two lines of a page is dropped.
 * 2. The section: the lines after the last line that is only a references heading ("References", "Reference list",
 *    "Bibliography", "Literature cited", "Works cited", "References and notes"; any case, an optional section number before
 *    it, as in "7. References", and an optional colon after it). A sentence that mentions references is not a heading.
 *    The section ends at a short heading line: "Appendix …", "Supplementary …", "Supplemental …", "Tables", "Figures",
 *    "Figure legends" or "Figure captions", or at the end of the paper. A line that starts a table or figure ("Table 1",
 *    "Figure 2", "Fig. 3"), a short heading such as "Acknowledgments" or "Clinical perspective", or a line of capitals
 *    only ("CLINICAL PERSPECTIVE"), and the lines after it, are left out until the next entry begins. Without a heading,
 *    the last run of consecutive pages that print at least six citations ("2015;12" or "doi:") is used; without one
 *    either, the answer is null.
 * 3. Entries: a line that starts with "12.", "12)", "[12]" or "12" followed by a capital letter begins entry 12 when 12
 *    follows the last entry. A number alone on a line elsewhere is part of the entry ("…2019;12:100-" "9."). A skip (at most 2 missing
 *    numbers in the whole list) is taken only when the skipped number is not printed at a line start before the next
 *    one, so a volume "12" at a line start stays in its entry.
 * 4. Gate: the list starts at 1, has at least 3 entries, its numbers run 1…N with at most 2 missing, no entry is longer
 *    than 1,500 characters (columns read across each other), and no line after the first entry starts with a number
 *    past the list so far, in the list's own punctuated form and followed by a capital letter ("7. Zed A" in a "1." list),
 *    that was not taken: a list numbered 1, 2, 7, 3 or two columns read line by line are refused rather than read with
 *    entries swallowed. A citation the PDF wrapped before its page ("413. doi:…") is not such a number.
 */
export type ReferenceEntry = { n: number; text: string; doi: string | null; pmid: string | null; merged: boolean };

/** A line of a page; `edge` when it is one of the first or last two lines, where a page number is printed. */
type Line = { page: number; text: string; edge: boolean };
type Marker = { n: number; form: "dot" | "paren" | "bracket" | "space" | "bare"; rest: string };
export type ReferenceListReading =
  | { entries: ReferenceEntry[] }
  | { entries: null; reason: "no_section" | "no_entries" | "not_from_1" | "too_few" | "stray_number" | "long_entry" | "continues" };

const maxEntryLength = 1500;
const maxGaps = 2;

const referencesHeading = /^(?:\d{1,2}\.?\s*)?(?:references?(?: and notes)?|reference list|bibliography|literature cited|works cited)\s*:?$/iu;
const endHeading = /^(?:(?:appendix|supplementa(?:ry|l))(?:\s+[^\s.;,]+){0,4}|tables?|figures?|figure (?:legends?|captions?))\s*:?$/iu;
// A table or figure printed after the list: "Table 1", "Figure 2.", "Fig. 3", "Supplementary Table S1".
const captionLine = /^(?:supplementa(?:ry|l)\s+)?(?:table|figure|fig\.)\s*S?\d{1,2}\b/iu;
// A short heading printed after the list or beside it: acknowledgments, a journal's "Clinical perspective" box, or a
// line of two or more capitalised words with no digits ("CLINICAL PERSPECTIVE").
const asideHeading = /^(?:acknowledge?ments?|abbreviations(?: and acronyms)?|author contributions?|funding(?: sources?)?|sources? of funding|disclosures?|conflicts? of interest|competing interests?|correspondence|data availability|about the authors?|clinical perspectives?|perspectives?|what is (?:known|new)\??)\s*:?$/iu;
const capitalsHeading = /^\p{Lu}{3,}(?:[ -]\p{Lu}{2,})+:?$/u;
const asideLine = (line: string) => captionLine.test(line) || asideHeading.test(line) || capitalsHeading.test(line);
// As `referenceList` in summary-api.ts: a page of references prints at least six citations as "2015;12" or with a DOI.
const citations = /\b(?:19|20)\d\d;\s?\d|\bdoi[:.]/giu;
const referencePage = (text: string) => (text.match(citations) ?? []).length >= 6;
const identifierOrCitation = /\b10\.\d{4,9}\/|\bpmid\b|\bdoi\b|\b(?:19|20)\d\d;\s?\d/iu;

/**
 * What makes a line the same running head or footer on every page. A line with a DOI is known by its DOI, as a footer
 * prints the paper's own; one with a citation ("2020;141:100-10") by its exact words, its page number aside, since
 * digits are what tell references apart; any other line by its words with the digits ignored. Lines with fewer than
 * three letters are never furniture.
 */
function furnitureKey(line: string) {
  const text = line.trim().toLowerCase().replace(/\s+/g, " ");
  if ((text.match(/\p{L}/gu) ?? []).length < 3) return null;
  const doi = /\b10\.\d{4,9}\//u.test(text) ? listIdentifiers(text).doi : null;
  if (doi) return "doi " + doi;
  if (identifierOrCitation.test(text)) return "cited " + text.replace(/^\d{1,4}\s+|\s+\d{1,4}$/gu, "");
  return "words " + text.replace(/\d+/g, "#");
}

/**
 * The keys of lines printed near the top or bottom of 3 or more pages, such as a running head with its page number. A DOI
 * printed on the first page and at the edge of one more is the paper's own, as in its first and last footers.
 */
function runningHeads(pages: string[][]) {
  const counts = new Map<string, number>();
  const edgeKeys = pages.map((lines) => {
    const filled = lines.filter((line) => line.trim());
    return new Set([...filled.slice(0, 3), ...filled.slice(-3)].map(furnitureKey).filter((key) => key !== null));
  });
  for (const keys of edgeKeys) for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
  const first = new Set((pages[0] ?? []).map(furnitureKey).filter((key): key is string => key?.startsWith("doi ") ?? false));
  for (const key of first) if (!edgeKeys[0]?.has(key)) counts.set(key, (counts.get(key) ?? 0) + 1);
  return new Set([...counts].filter(([key, count]) => count >= 3 || (count >= 2 && first.has(key))).map(([key]) => key));
}

function marker(line: string): Marker | null {
  const text = line.trim();
  let found = /^\[(\d{1,3})\]\s*(.*)$/u.exec(text);
  if (found) return { n: Number(found[1]), form: "bracket", rest: found[2] };
  found = /^(\d{1,3})([.)])(?:\s+(.*))?$/u.exec(text);
  if (found) return { n: Number(found[1]), form: found[2] === "." ? "dot" : "paren", rest: found[3] ?? "" };
  found = /^(\d{1,3})\s+(\p{Lu}.*)$/u.exec(text);
  if (found) return { n: Number(found[1]), form: "space", rest: found[2] };
  found = /^(\d{1,3})$/u.exec(text);
  return found ? { n: Number(found[1]), form: "bare", rest: "" } : null;
}

/** The lines of a paper in page order, running heads removed. */
function paperLines(pages: { pageNumber: number; text: string }[]): Line[] {
  const sorted = [...pages].sort((left, right) => left.pageNumber - right.pageNumber);
  const split = sorted.map(({ text }) => text.replace(/\r\n?/g, "\n").split("\n"));
  const heads = runningHeads(split);
  return sorted.flatMap(({ pageNumber }, index) => {
    const filled = split[index].filter((line) => line.trim());
    return filled.map((text, at) => ({ page: pageNumber, text: text.trim(), edge: at < 2 || at >= filled.length - 2 }))
      .filter(({ text }) => !heads.has(furnitureKey(text) ?? ""));
  });
}

/** The lines of the reference section, or null when the paper has none that can be found. */
function sectionLines(pages: { pageNumber: number; text: string }[]): Line[] | null {
  const lines = paperLines(pages);
  const start = lines.findLastIndex(({ text }) => referencesHeading.test(text));
  if (start >= 0) {
    const after = lines.slice(start + 1);
    const end = after.findIndex(({ text }) => endHeading.test(text));
    return end >= 0 ? after.slice(0, end) : after;
  }
  const sorted = [...pages].sort((left, right) => left.pageNumber - right.pageNumber);
  const last = sorted.findLastIndex(({ text }) => referencePage(text));
  if (last < 0) return null;
  let first = last;
  while (first > 0 && referencePage(sorted[first - 1].text)) first -= 1;
  const run = new Set(sorted.slice(first, last + 1).map(({ pageNumber }) => pageNumber));
  return lines.filter(({ page }) => run.has(page));
}

// After a DOI cut at ".", "-" or "/", the line goes on with the rest of it, unless the next line is a new identifier.
const doiCut = /\b10\.\d{4,9}\/\S*[./-]$/u;
const doiOpen = /\b10\.\d{4,9}\/\S*[^\s.,;:)\]]$/u;
const newIdentifier = /^(?:pmid|pmcid|pmc\d|epub|doi|https?:|\[)/iu;

/** One entry's lines as one text: a DOI broken across lines joined, a word broken at a line end joined, else a space. */
export function joinEntryLines(lines: string[]) {
  let text = "";
  for (const line of lines.map((part) => part.trim()).filter(Boolean)) {
    if (!text) text = line;
    else if (doiCut.test(text) && /^[\p{Ll}\d(]/u.test(line) && !newIdentifier.test(line)) text += line;
    else if (doiOpen.test(text) && /^[./-]/u.test(line)) text += line;
    else if (/\p{L}-$/u.test(text) && /^\p{Ll}/u.test(line)) text = text.slice(0, -1) + line;
    else if (/[-/]$/u.test(text)) text += line;
    else text += " " + line;
  }
  return text.replace(/\s+/g, " ").trim();
}

/** The entry's DOI and PMID, or none and `merged` when it holds two different ones. */
function identifiers(text: string) {
  const dois = new Set([...text.matchAll(/10\.\d{4,9}\/\S+/giu)].map(([doi]) => listIdentifiers(doi).doi).filter(Boolean));
  const pmids = new Set([...text.matchAll(/\bPMID:?\s*(\d{1,12})\b/giu)].map(([, pmid]) => pmid.replace(/^0+/, "")));
  const merged = dois.size > 1 || pmids.size > 1;
  const { doi, pmid } = listIdentifiers(text);
  return { doi: merged ? null : doi, pmid: merged ? null : pmid, merged };
}

/** As `referenceEntries`, with the reason a list was refused. */
export function readReferenceList(pages: { pageNumber: number; text: string }[]): ReferenceListReading {
  const lines = sectionLines(pages);
  if (!lines?.length) return { entries: null, reason: "no_section" };
  const markers = lines.map(({ text }) => marker(text));
  const built: { n: number; form: Marker["form"]; lines: string[] }[] = [];
  // Numbers not taken at a line start; `ahead` when past the list so far.
  const strays: (Marker & { ahead: boolean })[] = [];
  let gaps = 0;
  let aside = false;
  markers.forEach((found, index) => {
    const last = built.at(-1)?.n ?? 0;
    let take = false;
    // A number alone on a line is never an entry: at a page's edge it is the page number, elsewhere part of a citation.
    if (found?.form === "bare" && lines[index].edge) return;
    if (found?.form === "bare") take = false;
    else if (found && found.n === last + 1) take = true;
    else if (found && built.length && found.n > last + 1 && found.n - last - 1 <= maxGaps - gaps) {
      // A skip is real only when the skipped number is not printed before the next one.
      const later = markers.slice(index + 1);
      const next = later.findIndex((other) => other?.n === found.n + 1);
      const ahead = next >= 0 ? later.slice(0, next) : later;
      take = !ahead.some((other) => other && other.form !== "bare" && other.n > last && other.n < found.n);
      if (take) gaps += found.n - last - 1;
    }
    if (take && found) {
      built.push({ n: found.n, form: found.form, lines: [found.rest] });
      aside = false;
    } else if (built.length) {
      if (found && found.form !== "bare") strays.push({ ...found, ahead: found.n > last });
      if (!(aside ||= asideLine(lines[index].text))) built[built.length - 1].lines.push(lines[index].text);
    }
  });
  if (!built.length) return { entries: null, reason: markers.some((found) => found && found.form !== "bare") ? "not_from_1" : "no_entries" };
  if (built.length < 3) return { entries: null, reason: "too_few" };
  // The list's own form, as most entries print it; a number ahead of the list in that form that was not taken means the
  // list was misread (1, 2, 7, 3, or two columns read across). A smaller one, as "2. Results" quoted in a title, stays.
  const forms = new Map<Marker["form"], number>();
  for (const { form } of built) forms.set(form, (forms.get(form) ?? 0) + 1);
  const form = [...forms].sort((left, right) => right[1] - left[1])[0][0];
  const last = built.at(-1)!.n;
  // A stray opens a line as an entry does: with a capital letter (an author) after it, or alone when most entries print
  // their number alone on its line. "413." or "doi:…" after a number is the end of a citation the PDF wrapped.
  const alone = built.filter(({ lines: parts }) => !parts[0]).length > built.length / 2;
  const entryLike = strays.filter(({ rest }) => /^\p{Lu}/u.test(rest) || (alone && !rest));
  if (["dot", "paren", "bracket"].includes(form) && entryLike.some((stray) => stray.form === form && stray.ahead)) return { entries: null, reason: "stray_number" };
  // In a list numbered "12 Zed …" a volume can open a line, but the next two numbers printed after the end mean lost entries.
  if (entryLike.some(({ n }) => n === last + 1) && entryLike.some(({ n }) => n === last + 2)) return { entries: null, reason: "continues" };
  const entries = built.map(({ n, lines: parts }) => {
    const text = joinEntryLines(parts);
    return { n, text, ...identifiers(text) };
  });
  if (entries.some(({ text }) => text.length > maxEntryLength)) return { entries: null, reason: "long_entry" };
  return { entries };
}

/** The numbered reference list printed in a paper, or null when it is missing or cannot be read reliably. */
export function referenceEntries(pages: { pageNumber: number; text: string }[]): ReferenceEntry[] | null {
  return readReferenceList(pages).entries;
}
