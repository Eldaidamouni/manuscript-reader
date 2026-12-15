import { execFile } from "node:child_process";
import { rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { Project } from "../../../shared/projects";
import { pandocCommand } from "./index";

const execute = promisify(execFile);
const manuscriptReader = "markdown-yaml_metadata_block-raw_html-raw_tex-raw_attribute";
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
  async function run(args: string[], directory: string, signal?: AbortSignal) {
    try {
      return await execute(command, args, {
        cwd: directory,
        timeout: 30_000,
        maxBuffer: 32 * 1024 * 1024,
        signal,
      });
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
          "--output=.draft.docx.tmp",
          ".draft.pandoc.json",
        ], directory, signal);
        await rename(tempWord, join(directory, "draft.docx"));
      } finally {
        await rm(jsonPath, { force: true });
        await rm(tempWord, { force: true });
      }
    },
  };
}
