import { execFile } from "node:child_process";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { styleLook, type ReferenceRun } from "../../../shared/citations";
import type { Project } from "../../../shared/projects";
import { pandocCommand } from "./index";

const execute = promisify(execFile);
/** The Markdown reader Word export uses: no YAML block and no raw HTML, TeX or attributes. */
export const manuscriptReader = "markdown-yaml_metadata_block-raw_html-raw_tex-raw_attribute";
/** The citation style file. Pandoc reads it itself, so the Mac app keeps the styles outside its archive. */
function stylePath(style: Project["cslStyle"]) {
  const directory = process.env.READER_STYLES_DIR?.trim();
  return directory ? join(directory, `${style}.csl`) : fileURLToPath(new URL(`./styles/${style}.csl`, import.meta.url));
}

export class PandocUnavailableError extends Error {
  constructor() {
    super("Install Pandoc or set PANDOC_PATH to enable Word export.");
    this.name = "PandocUnavailableError";
  }
}

export interface PandocDraft {
  citationKeys: Set<string>;
  document: unknown;
  imageCount: number;
}

export interface ProjectPandoc {
  read(directory: string, signal?: AbortSignal): Promise<PandocDraft>;
  writeWord(directory: string, draft: PandocDraft, style: Project["cslStyle"], signal?: AbortSignal): Promise<void>;
  /**
   * Formats a reference list in the project's style. Pandoc reads only the keys, in Reader's order,
   * and a BibTeX file of those papers; it never sees the manuscript. Returns each key's reference text.
   */
  formatReferences(keys: string[], bibtex: string, style: Project["cslStyle"], signal?: AbortSignal): Promise<Map<string, ReferenceRun[]>>;
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function inspectMarkup(value: unknown, state: Omit<PandocDraft, "document">): unknown {
  if (Array.isArray(value)) return value.map((entry) => inspectMarkup(entry, state));
  if (!object(value)) return value;

  if (value.t === "Cite" && Array.isArray(value.c) && Array.isArray(value.c[0])) {
    for (const citation of value.c[0]) {
      if (object(citation) && typeof citation.citationId === "string") state.citationKeys.add(citation.citationId);
    }
  }
  if (value.t === "Image" && Array.isArray(value.c) && Array.isArray(value.c[1])) {
    // Word conversion works on text and references only. Keep alternative text
    // so no local or network image location is ever followed by the writer.
    state.imageCount += 1;
    return { t: "Span", c: [["", [], []], inspectMarkup(value.c[1], state)] };
  }
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, inspectMarkup(entry, state)]));
}

/** Plain text runs from Pandoc inlines: italic where the style sets it, everything else as text. */
function inlineRuns(inlines: unknown, italic: boolean, runs: ReferenceRun[]) {
  if (!Array.isArray(inlines)) return;
  const add = (text: string) => {
    const last = runs.at(-1);
    if (last && last.italic === italic) last.text += text;
    else if (text) runs.push({ text, italic });
  };
  for (const inline of inlines) {
    if (!object(inline)) continue;
    const content = inline.c;
    switch (inline.t) {
      case "Str": if (typeof content === "string") add(content); break;
      case "Space": case "SoftBreak": case "LineBreak": add(" "); break;
      case "Emph": inlineRuns(content, !italic, runs); break;
      case "Strong": case "Underline": case "Strikeout": case "Superscript": case "Subscript": case "SmallCaps":
        inlineRuns(content, italic, runs); break;
      case "Quoted":
        if (Array.isArray(content)) {
          const double = object(content[0]) && content[0].t === "DoubleQuote";
          add(double ? "\u201c" : "\u2018");
          inlineRuns(content[1], italic, runs);
          add(double ? "\u201d" : "\u2019");
        }
        break;
      case "Code": case "Math": if (Array.isArray(content) && typeof content[1] === "string") add(content[1]); break;
      // Span, Link and Cite keep their text in the second-to-last part.
      case "Span": case "Link": case "Image": if (Array.isArray(content)) inlineRuns(content[1], italic, runs); break;
      case "Cite": if (Array.isArray(content)) inlineRuns(content[1], italic, runs); break;
      default: break;
    }
  }
}

function blockRuns(blocks: unknown, runs: ReferenceRun[]) {
  if (!Array.isArray(blocks)) return;
  for (const block of blocks) {
    if (!object(block)) continue;
    if ((block.t === "Para" || block.t === "Plain") && Array.isArray(block.c)) {
      // The number in the left margin is Reader's to print.
      const inlines = block.c.filter((inline) => !(object(inline) && inline.t === "Span" && Array.isArray(inline.c)
        && Array.isArray(inline.c[0]) && Array.isArray(inline.c[0][1]) && inline.c[0][1].includes("csl-left-margin")));
      if (runs.length) inlineRuns([{ t: "Space" }], false, runs);
      inlineRuns(inlines, false, runs);
    } else if (block.t === "Div" && Array.isArray(block.c)) {
      blockRuns(block.c[1], runs);
    }
  }
}

/** Each entry of the document's reference list, by its "ref-<key>" id. */
function readReferences(stdout: string) {
  const value: unknown = JSON.parse(stdout);
  if (!object(value) || !Array.isArray(value.blocks)) throw new Error("Invalid Pandoc document.");
  const entries = new Map<string, ReferenceRun[]>();
  for (const block of value.blocks) {
    if (!object(block) || block.t !== "Div" || !Array.isArray(block.c) || !Array.isArray(block.c[0]) || block.c[0][0] !== "refs") continue;
    for (const entry of Array.isArray(block.c[1]) ? block.c[1] : []) {
      if (!object(entry) || entry.t !== "Div" || !Array.isArray(entry.c) || !Array.isArray(entry.c[0])) continue;
      const id = entry.c[0][0];
      if (typeof id !== "string" || !id.startsWith("ref-")) continue;
      const runs: ReferenceRun[] = [];
      blockRuns(entry.c[1], runs);
      const last = runs.at(-1);
      if (last) last.text = last.text.trimEnd();
      entries.set(id.slice(4), runs.filter(({ text }) => text));
    }
  }
  return entries;
}

function readDocument(stdout: string): PandocDraft {
  const value: unknown = JSON.parse(stdout);
  if (!object(value) || !Array.isArray(value.blocks) || !Array.isArray(value["pandoc-api-version"])) {
    throw new Error("Invalid Pandoc document.");
  }

  const state = { citationKeys: new Set<string>(), imageCount: 0 };
  return {
    ...state,
    document: {
      "pandoc-api-version": value["pandoc-api-version"],
      meta: {},
      blocks: inspectMarkup(value.blocks, state),
    },
    imageCount: state.imageCount,
  };
}

export function createProjectPandoc(command = pandocCommand()): ProjectPandoc {
  async function run(args: string[], directory: string, signal?: AbortSignal, input?: string) {
    try {
      const running = execute(command, args, {
        cwd: directory,
        timeout: 30_000,
        maxBuffer: 32 * 1024 * 1024,
        signal,
      });
      // Without input, stdin closes at once so Pandoc never waits for it.
      running.child.stdin?.on("error", () => {});
      running.child.stdin?.end(input ?? "");
      return await running;
    } catch (error) {
      const code = object(error) ? error.code : undefined;
      if (code === "ENOENT" || code === "ENOEXEC" || code === "EACCES") throw new PandocUnavailableError();
      throw new Error("Pandoc could not convert the project draft.");
    }
  }

  return {
    async read(directory, signal) {
      const { stdout } = await run([
        "--sandbox", `--from=${manuscriptReader}`, "--to=json", "draft.md",
      ], directory, signal);
      return readDocument(stdout);
    },
    async writeWord(directory, draft, style, signal) {
      const jsonPath = join(directory, ".draft.pandoc.json");
      const tempWord = join(directory, ".draft.docx.tmp");
      await writeFile(jsonPath, JSON.stringify(draft.document), { flag: "wx", mode: 0o600 });

      try {
        await run([
          "--sandbox",
          "--data-dir=.",
          "--from=json",
          "--to=docx",
          "--citeproc",
          "--bibliography=references.bib",
          `--csl=${stylePath(style)}`,
          "--metadata=reference-section-title:References",
          // A raised number follows the punctuation in AMA: "risk.¹", not "risk¹.".
          ...(styleLook[style] === "superscript" ? ["--metadata=notes-after-punctuation=true"] : []),
          "--output=.draft.docx.tmp",
          ".draft.pandoc.json",
        ], directory, signal);
        await rename(tempWord, join(directory, "draft.docx"));
      } finally {
        await rm(jsonPath, { force: true });
        await rm(tempWord, { force: true });
      }
    },
    async formatReferences(keys, bibtex, style, signal) {
      if (!keys.length) return new Map();
      // A private folder (mkdtemp makes it 0700) holds only reference metadata, and is removed whatever happens.
      const directory = await mkdtemp(join(tmpdir(), "reader-references-"));
      try {
        await writeFile(join(directory, "references.bib"), bibtex, { flag: "wx", mode: 0o600 });
        const { stdout } = await run([
          "--sandbox",
          "--from=markdown",
          "--to=json",
          "--citeproc",
          "--bibliography=references.bib",
          `--csl=${stylePath(style)}`,
        ], directory, signal, keys.map((key) => `[@${key}]`).join(" ") + "\n");
        return readReferences(stdout);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  };
}
