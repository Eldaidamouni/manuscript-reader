import { z } from "zod";
import { cslStyleSchema } from "./projects";

/**
 * A Pandoc citation key after "@", as in "[@smith2021risk]" or a bare "@smith2021risk".
 * Not after a letter, digit, "_" or "@", so an e-mail address is not a citation.
 * The pattern is global: use it with matchAll or replace, never with exec or test.
 */
export const citekeyPattern = /(?<![\p{L}\p{N}_@])@([a-z0-9][a-z0-9_.-]*)/giu;

/** The keys in the text, in order. A full stop after a bare key ends the sentence, not the key. */
export function citekeysIn(text: string) {
  return [...text.matchAll(citekeyPattern)].map((match) => match[1].replace(/\.+$/u, ""));
}

/** The column where a line's text starts, a tab reaching the next multiple of four as in Pandoc. */
function indentOf(line: string) {
  let column = 0;
  for (const character of line) {
    if (character === " ") column += 1;
    else if (character === "\t") column += 4 - (column % 4);
    else break;
  }
  return column;
}

/**
 * The prose of a Markdown text: fenced and indented code lines dropped, inline code and "\@" removed.
 * Lines stay in order, so citations keep the order they have in the text.
 *
 * An indented line is code only where Pandoc reads it so: four columns past the list item it sits in (or the margin),
 * and not straight after a line of paragraph text, which it continues. A list starts only after a blank line,
 * a heading or another list, and ends at a less indented line after a blank line.
 */
export function citationProse(markdown: string) {
  return proseLines(markdown).map(({ text }) => text.replace(/(?<!\\)(`+).*?\1(?!`)/g, "").replace(/\\@/g, "")).join("\n");
}

/**
 * The lines of a Markdown text that are prose, as Pandoc reads its blocks (see `citationProse`), with their index
 * among all lines. The page uses it to find citations in the same places the numbering does.
 */
export function proseLines(markdown: string): { index: number; text: string }[] {
  const prose: { index: number; text: string }[] = [];
  let fence: string | undefined;
  /** What the previous line was: paragraph text continues onto an indented line; anything else lets code begin. */
  let previous: "text" | "blank" | "break" = "break";
  /** The content column of each list item the line sits in, innermost last. */
  const items: number[] = [];
  for (const [index, line] of markdown.split("\n").entries()) {
    if (fence) {
      const marker = /^ *(`{3,}|~{3,})\s*$/.exec(line)?.[1];
      if (marker && fence[0] === marker[0] && marker.length >= fence.length) {
        fence = undefined;
        previous = "break";
      }
      continue;
    }
    if (!line.trim()) {
      previous = "blank";
      continue;
    }
    const indent = indentOf(line);
    const margin = items.at(-1) ?? 0;
    if (previous !== "text" && indent >= margin + 4) continue;

    const rest = line.trimStart();
    const marker = /^(`{3,}|~{3,})/.exec(rest)?.[1];
    if (marker && indent < margin + 4) {
      fence = marker;
      continue;
    }
    prose.push({ index, text: line });

    const rule = /^([-*_])(?:[ \t]*\1){2,}[ \t]*$/.test(rest);
    const item = rule ? null : /^(?:[-*+]|(?:\d{1,9}|#)[.)]|\(\d{1,9}\))(?=[ \t]|$)/.exec(rest);
    /** Inside a list, an item starts even straight after text: a sibling in a tight list, or a nested list. */
    const inList = items.length > 0;
    if (previous !== "text" || item) {
      // After a blank line, a line less indented than the item leaves it; a new item leaves its siblings.
      while (items.length && (items.at(-1) as number) > indent) items.pop();
    }
    if (rule || /^#{1,6}(?:\s|$)/.test(rest) || (previous === "text" && /^(?:=+|-+)[ \t]*$/.test(rest))) {
      // A heading, a rule or a heading's underline: the next indented line may be code.
      previous = "break";
      continue;
    }
    if (item && (previous !== "text" || inList)) {
      const after = rest.slice(item[0].length);
      const gap = indentOf(after);
      items.push(indent + item[0].length + (gap >= 1 && gap <= 4 && after.trim() ? gap : 1));
    }
    previous = "text";
  }
  return prose;
}

/** One place in the text that cites: a bracketed group such as "[@e; @a]", or a single bare "@d". */
export interface CitationCluster { keys: string[] }

export function citationClusters(markdown: string): CitationCluster[] {
  const prose = citationProse(markdown);
  const brackets = [...prose.matchAll(/\[([^[\]]*)\]/g)].map((match) => ({
    start: match.index, end: match.index + match[0].length, keys: citekeysIn(match[1]),
  })).filter(({ keys }) => keys.length > 0);
  const clusters: { start: number; keys: string[] }[] = brackets.map(({ start, keys }) => ({ start, keys }));
  for (const match of prose.matchAll(citekeyPattern)) {
    if (brackets.some(({ start, end }) => match.index > start && match.index < end)) continue;
    clusters.push({ start: match.index, keys: [match[1].replace(/\.+$/u, "")] });
  }
  return clusters.sort((left, right) => left.start - right.start).map(({ keys }) => ({ keys }));
}

/** Project keys in order of first citation. A key that is not a project paper gets no place and moves no other key. */
export function citationOrder(markdown: string, projectKeys: Iterable<string>) {
  const known = new Set(projectKeys);
  const order = new Set<string>();
  for (const { keys } of citationClusters(markdown)) {
    for (const key of keys) if (known.has(key)) order.add(key);
  }
  return [...order];
}

/** How many places in the text cite each key. A key repeated within one group counts once there. */
export function citationCounts(markdown: string) {
  const counts = new Map<string, number>();
  for (const { keys } of citationClusters(markdown)) {
    for (const key of new Set(keys)) counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

export function citationNumbers(order: string[]) {
  return new Map(order.map((key, index) => [key, index + 1]));
}

/** How a style shows a citation in the text, as each .csl file's citation layout says. */
export type CitationLook = "superscript" | "parentheses";
export const styleLook = { ama: "superscript", vancouver: "parentheses" } as const satisfies Record<z.infer<typeof cslStyleSchema>, CitationLook>;

/**
 * The label citeproc prints for a group: numbers sorted, three or more in a row as a range ("1–4"),
 * two as "1,2", a repeated number repeated, and a key without a reference last as "key?".
 * A number is a numbered reference; a string is a key with no reference.
 */
export function clusterLabel(items: (number | string)[], look: CitationLook) {
  const numbers = items.filter((item): item is number => typeof item === "number").sort((left, right) => left - right);
  const parts: string[] = [];
  for (let index = 0; index < numbers.length;) {
    let end = index;
    while (end + 1 < numbers.length && numbers[end + 1] === numbers[end] + 1) end += 1;
    if (end - index >= 2) {
      parts.push(`${numbers[index]}–${numbers[end]}`);
    } else {
      for (let step = index; step <= end; step += 1) parts.push(String(numbers[step]));
    }
    index = end + 1;
  }
  for (const item of items) if (typeof item === "string") parts.push(`${item}?`);
  const label = parts.join(",");
  return look === "parentheses" ? `(${label})` : label;
}

export const referenceRunSchema = z.object({ text: z.string(), italic: z.boolean() });
export const projectReferenceSchema = z.object({
  /** The reference's number, or null for a cited key that is not a paper in the project or is in Recently deleted. */
  number: z.number().int().positive().nullable(),
  citekey: z.string(),
  /** The paper, also for one in Recently deleted; null for a key that matches no paper of the project. */
  paperId: z.ulid().nullable(),
  /** True when the cited paper is in Recently deleted: it has no number until it is restored. */
  deleted: z.boolean(),
  /** How many places in the text cite it. */
  citedCount: z.number().int().positive(),
  /** The formatted reference as plain text, part by part. Empty for a key with no paper. */
  runs: z.array(referenceRunSchema),
});
export const projectReferencesSchema = z.object({
  style: cslStyleSchema,
  /** "pandoc" when Pandoc formatted the list in the project's style; "plain" when Pandoc is not available. */
  formatter: z.enum(["pandoc", "plain"]),
  entries: z.array(projectReferenceSchema),
});

export type ReferenceRun = z.infer<typeof referenceRunSchema>;
export type ProjectReference = z.infer<typeof projectReferenceSchema>;
export type ProjectReferences = z.infer<typeof projectReferencesSchema>;
