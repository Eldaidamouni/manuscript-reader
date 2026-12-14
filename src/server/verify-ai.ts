import type { AiIssue } from "../shared/ai";
import type { Page } from "../shared/library";
import { evidenceKey, evidencePages, pageContains } from "./evidence";
import { findNumber, numberSource, statedNumbers, type NumberSource } from "./find-number";
import { splitSentences } from "./model-text";

const listMarker = /^\s*(?:[-*+•]|\d{1,3}[.)])\s+|^\s*>\s?/u;

/** A heading, a label in bold, a table's layout rows, or a line that introduces what follows makes no claim itself. */
function needsNoReference(line: string, next: string | undefined) {
  const text = line.replace(listMarker, "").trim();
  return !/[\p{L}\p{N}]/u.test(text) || /^#{1,6}\s/u.test(text) || /^(\*\*|__)(?:(?!\1).)+\1[.:]?$/u.test(text)
    || /:(?:\*\*|__)?$/u.test(text) || (text.startsWith("|") && /^\s*\|?[\s:|-]+\|?\s*$/u.test(next ?? "") && !!next?.includes("-"));
}

/** One reference in a table, or in the text directly before or after it, covers every row. */
function tableIsCited(lines: string[], row: number) {
  const isRow = (index: number) => !!lines[index]?.trimStart().startsWith("|");
  let first = row;
  let last = row;
  while (isRow(first - 1)) first -= 1;
  while (isRow(last + 1)) last += 1;
  const before = lines.slice(0, first).findLast((line) => line.trim()) ?? "";
  const after = lines.slice(last + 1).find((line) => line.trim()) ?? "";
  return [before, ...lines.slice(first, last + 1), after].some((line) => /\[p\.\d{1,8}\]/iu.test(line));
}

type Reference = { start: number; end: number; page: number };

const numberWords = ["ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen", "twenty"];
const sources = new WeakMap<Page[], { whole: NumberSource; pages: Map<number, NumberSource> }>();

/** Reading the numbers of a long paper takes a moment, so one loaded set of pages is read once. */
function paperNumbers(pages: Page[]) {
  const known = sources.get(pages);
  if (known) return known;
  const result = {
    whole: numberSource(pages.map(({ text }) => text)),
    pages: new Map(pages.map(({ pageNumber, text }) => [pageNumber, numberSource([text])])),
  };
  sources.set(pages, result);
  return result;
}

function searchNumber(source: NumberSource, number: string) {
  const word = numberWords[Number(number) - 10];
  if (word && source.texts.some((text) => new RegExp(`\\b${word}\\b`, "iu").test(text))) return "found";
  return findNumber(source, number);
}

const printed = (source: NumberSource, number: string) => ["found", "spaced"].includes(searchNumber(source, number));

/** The references that support a claim: the next one after it, with any that follow directly. */
function referencesAfter(line: string, references: Reference[], end: number) {
  const first = references.findIndex((reference) => reference.start >= end);
  if (first < 0) return [];
  let last = first;
  while (references[last + 1] && /^[\s,;&]*(?:and\s*)?$/u.test(line.slice(references[last].end, references[last + 1].start))) last += 1;
  return references.slice(first, last + 1);
}

/** Numbers outside quotations, which have their own check. Whole numbers below 10 are usually counts printed as words. */
function numberIssues(line: string, references: Reference[], pages: Page[]): AiIssue[] {
  const blank = (found: string) => "_".repeat(found.length);
  const claims = line.replace(listMarker, blank).replace(/\[p\.\d{1,8}\]/giu, blank).replace(/"[^"]+"|“[^”]+”/gu, blank);
  const numbers = paperNumbers(pages);
  const seen = new Set<string>();
  return statedNumbers(claims).flatMap(({ value, start, end }) => {
    const cited = referencesAfter(line, references, end).filter(({ page }) => numbers.pages.has(page));
    const key = `${value} ${cited.map(({ page }) => page).join()}`;
    if (/^\d$/u.test(value) || seen.has(key)) return [];
    seen.add(key);
    if (cited.some(({ page }) => printed(numbers.pages.get(page)!, value))) return [];
    const anywhere = searchNumber(numbers.whole, value);
    const present = anywhere === "found" || anywhere === "spaced";
    if (present && !cited.length) return [];
    const shown = line.slice(start, end);
    const places = cited.map(({ page }) => `p.${page}`).join(" or ");
    const elsewhere = present && pages.find(({ pageNumber }) => printed(numbers.pages.get(pageNumber)!, value));
    return [{
      code: "number-not-found" as const, start, end, pageNumber: cited[0]?.page,
      message: anywhere === "absent" ? `${shown} was not found in the supplied pages.`
        : anywhere === "unsigned" ? `${shown} appears without a minus sign.`
          : `${shown} was not found on ${places}.${elsewhere ? ` It appears on p.${elsewhere.pageNumber}.` : ""}`,
    }];
  });
}

// Saying that the paper lacks an answer has no page to cite.
const noAnswer = /\b(?:source|paper|text|article|study)\b[^.]*\b(?:does not|doesn[’']t|did not) (?:answer|address|mention)\b/iu;

export function verifyAnswer(text: string, pages: Page[], question = ""): AiIssue[] {
  const asked = evidenceKey(question);
  const evidence = evidencePages(pages);
  const byNumber = new Map(evidence.map((page) => [page.pageNumber, page]));
  const issues: AiIssue[] = [];
  const lines = text.split("\n");
  let offset = 0;

  // Each line is a heading, paragraph, bullet, or table row. A reference covers the claims before it in that line.
  for (const [lineIndex, line] of lines.entries()) {
    const start = offset;
    offset += line.length + 1;
    const references = [...line.matchAll(/\[p\.(\d{1,8})\]/giu)].map((reference) => ({
      start: reference.index,
      end: reference.index + reference[0].length,
      page: Number(reference[1]),
    }));

    for (const reference of references) {
      if (byNumber.has(reference.page)) continue;
      issues.push({
        code: "unknown-page",
        start: start + reference.start,
        end: start + reference.end,
        pageNumber: reference.page > 0 ? reference.page : undefined,
        message: `p.${reference.page} is outside the supplied evidence.`,
      });
    }

    for (const quote of line.matchAll(/"([^"]+)"|“([^”]+)”/gu)) {
      const end = quote.index + quote[0].length;
      const value = quote[1] ?? quote[2];
      // Punctuation in quotation marks is being named, and words from the question are being repeated.
      if (!/[\p{L}\p{N}]/u.test(value) || asked.includes(evidenceKey(value.trim()))) continue;
      const reference = references.find((marker) => marker.start >= end) ?? references.at(-1);
      // A short uncited phrase in quotation marks is usually a term, not a quotation.
      if (!reference && value.trim().split(/\s+/u).length < 3) continue;
      if (reference ? pageContains(byNumber.get(reference.page), value) : evidence.some((page) => pageContains(page, value))) continue;
      const elsewhere = reference && evidence.find((page) => pageContains(page, value));
      issues.push({
        code: "quote-not-found",
        start: start + quote.index,
        end: start + end,
        pageNumber: reference && reference.page > 0 ? reference.page : undefined,
        message: !reference ? "Quote not found in the supplied pages."
          : `Quote not found on p.${reference.page}.${elsewhere ? ` It appears on p.${elsewhere.pageNumber}.` : ""}`,
      });
    }

    for (const issue of numberIssues(line, references, pages)) {
      issues.push({ ...issue, start: start + issue.start, end: start + issue.end });
    }

    if (needsNoReference(line, lines[lineIndex + 1])) continue;
    if (line.trimStart().startsWith("|") && tableIsCited(lines, lineIndex)) continue;
    const marker = listMarker.exec(line)?.[0].length ?? 0;
    const covered = Math.max(marker, references.at(-1)?.end ?? 0);
    const remaining = line.slice(covered);
    const uncited = splitSentences(remaining).filter(({ segment }) => /\p{L}/u.test(segment) && !noAnswer.test(segment));
    if (!uncited.length) continue;
    const leading = remaining.length - remaining.replace(/^[\s.,;:)*_|]+(?=\S)/u, (found) => found.replace(/^[^*]*/u, "")).length;
    issues.push({
      code: "missing-reference",
      start: start + covered + leading,
      end: start + line.trimEnd().length,
      message: "No page reference for this statement.",
    });
  }

  return issues.sort((a, b) => a.start - b.start || a.end - b.end);
}
