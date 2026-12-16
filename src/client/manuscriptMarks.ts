import { citekeyPattern, citekeysIn, proseLines } from "../shared/citations";
import type { Paper } from "../shared/library";
import type { OutlineNode } from "../shared/projects";

/** A heading line: its level and how many characters its "## " marker takes, spaces before and after included. */
export interface HeadingMark { level: number; marker: number }

/** A citation in the text, with its place: a bracketed group "[@a; @b]" or a bare "@c". */
export interface CitationSpan { from: number; to: number; keys: string[]; bracketed: boolean }

/** An ATX heading as Pandoc reads it: up to three spaces, one to six "#", then a space or the line's end. */
export function headingMark(line: string): HeadingMark | null {
  const match = /^( {0,3})(#{1,6})(?:[ \t]+|$)/u.exec(line);
  return match ? { level: match[2].length, marker: match[0].length } : null;
}

/** Inline code and escaped "@" blanked to spaces of the same length, so places in the line stay the same. */
const masked = (line: string) => line
  .replace(/(?<!\\)(`+).*?\1(?!`)/gu, (code) => " ".repeat(code.length))
  .replace(/\\@/gu, "  ");

/**
 * The citations in the text with their places, for drawing them on the page. Only the lines the numbering reads as
 * prose are searched (`proseLines` in `citations.ts`), so fenced and indented code, inline code, escaped marks and
 * e-mail addresses are skipped exactly as the numbering skips them.
 */
export function citationSpans(text: string): CitationSpan[] {
  const starts = [0];
  for (let index = text.indexOf("\n"); index !== -1; index = text.indexOf("\n", index + 1)) starts.push(index + 1);
  const spans: CitationSpan[] = [];
  for (const { index, text: line } of proseLines(text)) {
    const start = starts[index];
    const prose = masked(line);
    const groups = [...prose.matchAll(/\[([^[\]]*)\]/gu)].flatMap((match) => {
      const keys = citekeysIn(match[1]);
      return keys.length ? [{ from: start + match.index, to: start + match.index + match[0].length, keys, bracketed: true }] : [];
    });
    spans.push(...groups);
    for (const match of prose.matchAll(citekeyPattern)) {
      const at = start + match.index;
      if (groups.some(({ from, to }) => at > from && at < to)) continue;
      const key = match[1].replace(/\.+$/u, "");
      spans.push({ from: at, to: at + 1 + key.length, keys: [key], bracketed: false });
    }
  }
  return spans.sort((left, right) => left.from - right.from);
}

const familyName = (author: string) => author.includes(",") ? author.split(",")[0].trim() : author.trim().split(/\s+/u).at(-1) ?? author;

/** A cited paper's short name for a citation's label and tooltip: first author and year, such as "Gamma 2021". */
export function citationName(paper: Pick<Paper, "citekey" | "authors" | "year">) {
  const names = paper.authors.map(familyName).filter(Boolean);
  const who = names.length === 0 ? `@${paper.citekey ?? ""}` : names.length === 1 ? names[0] : names.length === 2 ? `${names[0]} and ${names[1]}` : `${names[0]} et al.`;
  return `${who} ${paper.year ?? "n.d."}`;
}

/**
 * A citation named by its papers, such as "(Gamma 2021; Delta and Epsilon 2019)", for text shown away from the page and
 * its References list, where a number would say nothing: Claude's proposals (M57) and the stronger-evidence panel
 * (M60). A key that is not a project paper shows as "@key?" and is listed in `unknown`.
 */
export function chipLabel(keys: string[], papers: Pick<Paper, "citekey" | "authors" | "year">[]): { label: string; unknown: string[] } {
  const unknown: string[] = [];
  const parts = keys.map((key) => {
    const paper = papers.find(({ citekey }) => citekey === key);
    if (paper) return citationName(paper);
    unknown.push(key);
    return `@${key}?`;
  });
  return { label: `(${parts.join("; ")})`, unknown };
}

/**
 * Text typed in the old outline's points and never saved (`reader-unsaved:drafts:<project>`), in outline order.
 * Text equal to the saved paragraph, and blank text, is left out.
 */
export function leftoverDrafts(stored: Record<string, string> | null, nodes: OutlineNode[]): { nodeId: string; title: string; text: string }[] {
  if (!stored) return [];
  const ordered = (parentId: string | null) => nodes.filter((node) => node.parentId === parentId).sort((left, right) => left.position - right.position);
  const order = ordered(null).flatMap((section) => [section, ...ordered(section.id)]);
  const known = new Set(order.map(({ id }) => id));
  const rest = nodes.filter(({ id }) => !known.has(id));
  const found = [...order, ...rest].flatMap(({ id, title, draftMd }) => {
    const text = stored[id];
    return typeof text === "string" && text.trim() && text !== draftMd ? [{ nodeId: id, title, text }] : [];
  });
  const all = new Set(nodes.map(({ id }) => id));
  const orphans = Object.entries(stored).flatMap(([nodeId, text]) =>
    !all.has(nodeId) && typeof text === "string" && text.trim() ? [{ nodeId, title: "A deleted point", text }] : []);
  return [...found, ...orphans];
}
