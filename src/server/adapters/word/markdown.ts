import { execFile } from "node:child_process";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { UnlinkedReference, WordPreview, WordSection } from "../../../shared/word-upload";
import { pandocCommand } from "../pandoc";
import { WordConversionError } from "./index";

const execute = promisify(execFile);

/**
 * The Markdown Reader writes. It is the manuscript reader of the Word export without the
 * table forms that start with a dashed line, so every table is a pipe or a grid table.
 */
const markdownWriter = "markdown-yaml_metadata_block-raw_html-raw_tex-raw_attribute-multiline_tables-simple_tables";
/** Headings that name a manuscript section, never a title. The own-study list is the plan's (D3), plus the others. */
const sectionHeading = /^(?:\d+\.?\s*)?(?:abstract|introduction|background|methods?|materials and methods|patients and methods|participants|study population|statistical analysis|results|discussion|conclusions?|limitations)$/iu;
const referencesHeading = /^(?:\d+\.?\s*)?(?:references?|reference list|bibliography|literature cited|works cited)$/iu;
/** A bold line this long or shorter can be a heading, as `verify-draft.ts` already treats it. */
const boldHeadingLength = 100;
const numberList = String.raw`\d{1,3}(?:\s*[,–—-]\s*\d{1,3})*`;

export interface WordMarkdownOptions {
  /** The Pandoc program. Defaults to the bundled or installed one. */
  command?: string;
  /** Where the private working folder is made. Defaults to the system's temporary folder. */
  tempRoot?: string;
  signal?: AbortSignal;
}

type Node = { t: string; c?: unknown };
type Block = Node;
type Inline = Node;

function isNode(value: unknown): value is Node {
  return !!value && typeof value === "object" && !Array.isArray(value) && typeof (value as Node).t === "string";
}

/** The words of inline content, with raised text written as ^text^ as the Markdown shows it. */
function inlineText(inlines: unknown): string {
  if (!Array.isArray(inlines)) return "";
  return inlines.map((inline): string => {
    if (!isNode(inline)) return "";
    const content = inline.c;
    switch (inline.t) {
      case "Str": return typeof content === "string" ? content : "";
      case "Space": case "SoftBreak": case "LineBreak": return " ";
      case "Superscript": return `^${inlineText(content)}^`;
      case "Emph": case "Strong": case "Underline": case "Strikeout": case "Subscript": case "SmallCaps":
        return inlineText(content);
      case "Quoted": return Array.isArray(content) ? `"${inlineText(content[1])}"` : "";
      case "Span": case "Link": return Array.isArray(content) ? inlineText(content[1]) : "";
      case "Code": case "Math": return Array.isArray(content) && typeof content[1] === "string" ? content[1] : "";
      // Footnotes, pictures and anything else add no words to the sentence they sit in.
      default: return "";
    }
  }).join("");
}

function plain(inlines: unknown) {
  return inlineText(inlines).replace(/\s+/gu, " ").trim();
}

/** The text of every paragraph in a block, for a reference list entry. */
function blockText(block: unknown): string {
  if (!isNode(block)) return "";
  if (block.t === "Para" || block.t === "Plain") return plain(block.c);
  if (Array.isArray(block.c)) {
    return block.c.flat(3).map(blockText).filter(Boolean).join(" ");
  }
  return "";
}

/** Counts pictures, drops them and any figure that holds one, and forgets column widths so simple tables stay pipe tables. */
function dropPictures(value: unknown, state: { images: number; tables: number }): unknown {
  if (Array.isArray(value)) {
    const kept: unknown[] = [];
    for (const entry of value) {
      if (isNode(entry) && entry.t === "Image") {
        state.images += 1;
        continue;
      }
      if (isNode(entry) && entry.t === "Figure") {
        const before = state.images;
        dropPictures(entry.c, state);
        if (state.images === before) state.images += 1;
        continue;
      }
      kept.push(dropPictures(entry, state));
    }
    return kept;
  }
  if (!isNode(value)) return value;
  if (value.t === "Table" && Array.isArray(value.c)) {
    state.tables += 1;
    const [attr, caption, columns, ...rest] = value.c;
    const plainColumns = Array.isArray(columns)
      ? columns.map((column) => Array.isArray(column) ? [column[0], { t: "ColWidthDefault" }] : column)
      : columns;
    return { t: "Table", c: [attr, dropPictures(caption, state), plainColumns, ...rest.map((part) => dropPictures(part, state))] };
  }
  return value.c === undefined ? value : { ...value, c: dropPictures(value.c, state) };
}

/** A paragraph that is only bold words, such as "Methods" or "Results:". Returns its text. */
function boldLine(block: Block): string | null {
  if (block.t !== "Para" || !Array.isArray(block.c)) return null;
  const inlines = (block.c as Inline[]).filter((inline) => !["Space", "SoftBreak"].includes(inline.t));
  const last = inlines.at(-1);
  const trailing = last?.t === "Str" && /^[.:]$/u.test(String(last.c)) ? 1 : 0;
  const words = inlines.slice(0, inlines.length - trailing);
  if (!words.length || !words.every((inline) => inline.t === "Strong")) return null;
  const text = plain(words.flatMap((inline) => inline.c as Inline[])).replace(/[.:]$/u, "").trim();
  return text && text.length <= boldHeadingLength ? text : null;
}

interface Heading { level: number; text: string; references: boolean }

function headingOf(block: Block): Heading | null {
  if (block.t !== "Header" || !Array.isArray(block.c)) return null;
  const text = plain(block.c[2]).replace(/:$/u, "").trim();
  return { level: Number(block.c[0]), text, references: referencesHeading.test(text) };
}

/**
 * Turns the file's headings into Reader's: the shallowest section level becomes "##".
 * A file whose only heading style is its title, or that has none, uses its bold lines instead,
 * and a bold "References" line always counts. A References heading never sets the levels.
 */
function normaliseHeadings(blocks: Block[]) {
  const styled = blocks.map(headingOf);
  // Word's own style for References is Heading 1, so a References heading takes no part in the levels.
  const levels = styled.flatMap((heading) => heading && !heading.references ? [heading.level] : []);
  const boldSections = blocks.some((block) => {
    const bold = boldLine(block);
    return bold !== null && !referencesHeading.test(bold);
  });

  // A lone first heading above the sections is the document's title, not a section. The sections
  // are deeper headings or, when there are none, bold lines.
  let titleIndex = -1;
  const firstIndex = styled.findIndex((heading) => heading !== null && !heading.references);
  if (firstIndex >= 0) {
    const first = styled[firstIndex]!;
    const top = Math.min(...levels);
    if (first.level === top && levels.filter((level) => level === top).length === 1
      && (levels.length > 1 || boldSections) && !sectionHeading.test(first.text)) {
      titleIndex = firstIndex;
      levels.splice(levels.indexOf(top), 1);
    }
  }
  const hasHeadings = levels.length > 0;
  const title = titleIndex >= 0 ? styled[titleIndex]!.text : null;

  const marked = blocks.flatMap((block, index) => {
    if (index === titleIndex) return [];
    const bold = boldLine(block);
    if (bold && (!hasHeadings || referencesHeading.test(bold))) {
      return [{ block, heading: { level: Number.NaN, text: bold, references: referencesHeading.test(bold) } }];
    }
    return [{ block, heading: styled[index] }];
  });
  const shallowest = hasHeadings ? Math.min(...levels) : 2;
  return {
    title,
    blocks: marked.map(({ block, heading }) => {
      if (!heading) return { block, heading };
      const level = Number.isNaN(heading.level) ? 2 : Math.min(6, Math.max(2, heading.level - shallowest + 2));
      const inlines = block.t === "Header" ? (block.c as unknown[])[2] : [{ t: "Str", c: heading.text }];
      return { block: { t: "Header", c: [level, ["", [], []], inlines] }, heading: { ...heading, level } };
    }),
  };
}

/** Writes "1-3" as 1, 2, 3. */
function referenceNumbers(list: string) {
  const numbers: number[] = [];
  for (const part of list.split(",")) {
    const [start, end] = part.split(/[–—-]/u).map((value) => Number(value.trim()));
    if (end !== undefined && end > start && end - start <= 100) {
      for (let number = start; number <= end; number += 1) numbers.push(number);
    } else {
      numbers.push(start);
      if (end !== undefined) numbers.push(end);
    }
  }
  return numbers.filter((number) => number > 0);
}

/** A number just before a raised number makes it a power: 10⁶ and 5×10⁴, but not "in 2019.³" or COVID-19⁸. */
const numberBase = /(?:^|[\s(\[=<>≤≥/])(?:[\d.,]*[×x·])?\d(?:[\d.,]*\d)?$/u;
/** So does a length unit alone, after a slash or glued to its number: m², cm², kg/m², 1.73 m², 1.73m², 1.0cm². */
const unitBase = /(?:^|[\s(\[=<>≤≥/\d·])(?:[µμ]?m|[cmkn]m|ft)$/u;
/** A statistic's letter makes only a square a power: R², r², I², χ², but troponin I¹¹ is a citation. */
const squareBase = /(?:^|[\s(\[=<>≤≥/])[RrIχXx]$/u;

function isPower(before: string, raised: string) {
  return numberBase.test(before) || unitBase.test(before) || (raised === "2" && squareBase.test(before));
}

type Found = { marker: string; numbers: number[] };
interface MarkState { before: string; markers: Found[]; numbersList: boolean }

const runNode = (node: unknown) => isNode(node) && ["Str", "Space", "SoftBreak"].includes(node.t);
/** A numbered citation as it goes into the page: "[unlinked reference 12]", with the list as the file wrote it. */
const unlinkedMarker = (list: string): Inline => ({ t: "RawInline", c: ["markdown", `[unlinked reference ${list.replace(/\s+/gu, " ").trim()}]`] });
const textNodes = (text: string): Inline[] => text.split(/( +)/u).filter(Boolean).map((piece) => piece.startsWith(" ") ? { t: "Space" } : { t: "Str", c: piece });

/**
 * Words and spaces in a row. "(12)" counts unless a number comes just before it, as in "45 (12)", a value and its
 * spread, or nothing does: a paragraph or list item that opens with "(1)" numbers a step. When the paragraph numbers
 * a list, "(1) death, (2) stroke", a single number before a word or a number is not a citation either.
 */
function markRun(run: Node[], state: MarkState): unknown[] {
  const text = run.map((node) => node.t === "Str" ? String(node.c) : " ").join("");
  const pieces: unknown[] = [];
  let last = 0;
  for (const match of text.matchAll(new RegExp(String.raw`\((${numberList})\)`, "gu"))) {
    const before = state.before + text.slice(0, match.index);
    if (!before.trim() || /[\d%]\s*$/u.test(before)) continue;
    const after = text.slice(match.index + match[0].length);
    if (state.numbersList && /^\d+$/u.test(match[1]) && /^\s+[\p{L}\p{N}]/u.test(after)) continue;
    const numbers = referenceNumbers(match[1]);
    if (!numbers.length) continue;
    pieces.push(...textNodes(text.slice(last, match.index)), unlinkedMarker(match[1]));
    state.markers.push({ marker: match[0], numbers });
    last = match.index + match[0].length;
  }
  state.before += text;
  if (!pieces.length) return run;
  return [...pieces, ...textNodes(text.slice(last))];
}

function markInlines(inlines: unknown[], state: MarkState): unknown[] {
  const out: unknown[] = [];
  for (let index = 0; index < inlines.length;) {
    if (runNode(inlines[index])) {
      let end = index;
      while (end < inlines.length && runNode(inlines[end])) end += 1;
      out.push(...markRun(inlines.slice(index, end) as Node[], state));
      index = end;
      continue;
    }
    const node = inlines[index];
    index += 1;
    if (!isNode(node)) {
      out.push(node);
      continue;
    }
    const content = node.c;
    switch (node.t) {
      case "Superscript": {
        // A raised number counts after punctuation or a word, CKD⁵ and COVID-19⁸ included, unless the word makes it a power.
        const raised = inlineText(content);
        const numbers = new RegExp(String.raw`^(?:${numberList})$`, "u").test(raised) ? referenceNumbers(raised) : [];
        const counts = numbers.length > 0 && /[\p{L}\d.,;:)\]"'’”]$/u.test(state.before) && !isPower(state.before, raised);
        state.before += `^${raised}^`;
        if (counts) state.markers.push({ marker: `^${raised}^`, numbers });
        out.push(counts ? unlinkedMarker(raised) : node);
        break;
      }
      case "Emph": case "Strong": case "Underline": case "Strikeout": case "Subscript": case "SmallCaps":
        out.push(Array.isArray(content) ? { ...node, c: markInlines(content, state) } : node);
        break;
      case "Span": case "Link":
        out.push(Array.isArray(content) && Array.isArray(content[1]) ? { ...node, c: [content[0], markInlines(content[1], state), ...content.slice(2)] } : node);
        break;
      case "Quoted":
        if (Array.isArray(content) && Array.isArray(content[1])) {
          state.before += '"';
          const quoted = markInlines(content[1], state);
          state.before += '"';
          out.push({ ...node, c: [content[0], quoted] });
        } else out.push(node);
        break;
      default:
        state.before += inlineText([node]);
        out.push(node);
    }
  }
  return out;
}

/**
 * Numbered citations in one paragraph, from the file's own reference list. Each is written into the text as
 * "[unlinked reference N]", never as a bare or raised number, so it cannot pass for one of Reader's citations.
 */
export function markUnlinkedReferences(inlines: unknown[]): { inlines: unknown[]; markers: Found[] } {
  const whole = inlineText(inlines);
  const state: MarkState = { before: "", markers: [], numbersList: /\(1\)\s+\p{L}/u.test(whole) && /\(2\)\s+\p{L}/u.test(whole) };
  return { inlines: markInlines(inlines, state), markers: state.markers };
}

/** Marks the numbered citations in paragraphs of running text, outside tables, headings and code, and lists them. */
function markBlocks(blocks: Block[], section: number, into: UnlinkedReference[]): Block[] {
  return blocks.map((block): Block => {
    if (!isNode(block) || !Array.isArray(block.c)) return block;
    const content = block.c as unknown[];
    switch (block.t) {
      case "Para": case "Plain": {
        const { inlines, markers } = markUnlinkedReferences(content);
        for (const { marker, numbers } of markers) into.push({ code: "unlinked-reference", section, marker, numbers });
        return markers.length ? { ...block, c: inlines } : block;
      }
      case "BlockQuote": return { ...block, c: markBlocks(content as Block[], section, into) };
      case "Div": return { ...block, c: [content[0], markBlocks(content[1] as Block[], section, into)] };
      case "BulletList": return { ...block, c: (content as Block[][]).map((item) => markBlocks(item, section, into)) };
      case "OrderedList": return { ...block, c: [content[0], (content[1] as Block[][]).map((item) => markBlocks(item, section, into))] };
      default: return block;
    }
  });
}

/** Splits Markdown at its "## " lines, outside fenced code. */
function splitAtSections(markdown: string) {
  const parts: string[][] = [[]];
  let fence: string | undefined;
  for (const line of markdown.split("\n")) {
    const marker = /^ {0,3}(`{3,}|~{3,})/u.exec(line)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (fence[0] === marker[0] && marker.length >= fence.length) fence = undefined;
    }
    if (!fence && /^## /u.test(line)) parts.push([]);
    else parts.at(-1)!.push(line);
  }
  return parts.map((lines) => lines.join("\n").trim());
}

/**
 * Converts a .docx manuscript to Reader's Markdown on this computer. Tracked changes are accepted,
 * comments and pictures are left out, and the file's reference list is kept apart.
 * The file is written to a private folder that is removed whatever happens.
 */
export async function convertWordToMarkdown(bytes: Buffer, options: WordMarkdownOptions = {}): Promise<WordPreview> {
  const command = options.command ?? pandocCommand();
  const directory = await mkdtemp(join(options.tempRoot ?? tmpdir(), "reader-word-"));
  async function run(args: string[]) {
    try {
      const { stdout } = await execute(command, ["--sandbox", ...args], {
        cwd: directory, timeout: 60_000, maxBuffer: 64 * 1024 * 1024, signal: options.signal,
      });
      return stdout;
    } catch (error) {
      if (["ENOENT", "ENOEXEC", "EACCES"].includes(String((error as NodeJS.ErrnoException).code))) {
        throw new WordConversionError("Install Pandoc to add a Word file, or set PANDOC_PATH.", true);
      }
      throw new WordConversionError("Reader could not read this Word document. Check that it opens in Word and has no password.");
    }
  }

  try {
    await chmod(directory, 0o700);
    await writeFile(join(directory, "document.docx"), bytes, { flag: "wx", mode: 0o600 });
    let read: { "pandoc-api-version": unknown; blocks: unknown };
    try {
      read = JSON.parse(await run(["--from=docx-citations", "--track-changes=accept", "--to=json", "document.docx"]));
    } catch (error) {
      if (error instanceof WordConversionError) throw error;
      throw new WordConversionError("Reader could not read this Word document.");
    }
    if (!Array.isArray(read.blocks)) throw new WordConversionError("Reader could not read this Word document.");

    const counts = { images: 0, tables: 0 };
    const { title, blocks } = normaliseHeadings((dropPictures(read.blocks, counts) as unknown[]).filter(isNode));

    // Parts start at each "##" heading; a reference list runs to the next heading as shallow as its own.
    const sections: { heading: string | null; blocks: Block[] }[] = [{ heading: null, blocks: [] }];
    const references: string[] = [];
    let referencesLevel: number | null = null;
    for (const { block, heading } of blocks) {
      if (heading && referencesLevel !== null && heading.level <= referencesLevel) referencesLevel = null;
      if (heading?.references) {
        referencesLevel = heading.level;
        continue;
      }
      if (referencesLevel !== null) {
        if (block.t === "OrderedList" || block.t === "BulletList") {
          const items = (block.t === "OrderedList" ? (block.c as unknown[])[1] : block.c) as unknown[][];
          references.push(...items.map((item) => item.map(blockText).filter(Boolean).join(" ")));
        } else {
          references.push(blockText(block));
        }
        continue;
      }
      if (heading?.level === 2) sections.push({ heading: heading.text, blocks: [] });
      else sections.at(-1)!.blocks.push(block);
    }
    const parts = sections[0].blocks.length ? sections : sections.slice(1);
    if (!parts.length) return { title, sections: [], references: references.filter(Boolean), unlinkedReferences: [], imageCount: counts.images, tableCount: counts.tables };

    const unlinkedReferences: UnlinkedReference[] = [];
    const marked = parts.map((part, index) => ({ ...part, blocks: markBlocks(part.blocks, index, unlinkedReferences) }));

    // One Pandoc run writes every part. A plain "##" line stands between parts so they split apart again.
    const document = marked.flatMap((part) => [
      { t: "Header", c: [2, ["", [], []], [{ t: "Str", c: "part" }]] }, ...part.blocks,
    ]);
    await writeFile(join(directory, "document.json"), JSON.stringify({
      "pandoc-api-version": read["pandoc-api-version"], meta: {}, blocks: document,
    }), { flag: "wx", mode: 0o600 });
    const markdown = await run(["--from=json", `--to=${markdownWriter}`, "--wrap=none", "document.json"]);
    const written = splitAtSections(markdown).slice(1);
    if (written.length !== parts.length) throw new WordConversionError("Reader could not read this Word document.");

    return {
      title,
      sections: parts.map((part, index): WordSection => ({ heading: part.heading, markdown: written[index] })),
      references: references.filter(Boolean),
      unlinkedReferences,
      imageCount: counts.images,
      tableCount: counts.tables,
    };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
