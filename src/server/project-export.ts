import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { Hono } from "hono";
import { ulid } from "ulid";
import { z } from "zod";
import { citationOrder, citationProse, citekeysIn } from "../shared/citations";
import type { ProjectDetails, ProjectExport } from "../shared/projects";
import { createProjectPandoc, PandocUnavailableError, type PandocDraft, type ProjectPandoc } from "./adapters/pandoc/draft";
import type { ReaderDatabase } from "./database";
import { manuscriptView, readManuscript } from "./manuscript-store";
import { findProject, readProjectPapers } from "./project-store";
import { assignCitekeys, renderReferences } from "./reference-export";

const identifier = z.ulid();
const fileTypes = {
  "draft.md": "text/markdown; charset=utf-8",
  "references.bib": "application/x-bibtex; charset=utf-8",
  "draft.docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
} as const;

type ExportFile = keyof typeof fileTypes;
const exportFile = z.enum(["draft.md", "references.bib", "draft.docx"]);

export interface ProjectExportOptions {
  getPandoc?: () => ProjectPandoc;
}

function heading(level: number, text: string) {
  const plain = text.replace(/\s+/gu, " ").replace(/[\\`*_{}\[\]()#+\-.!<>@&]/g, "\\$&").trim();
  return "#".repeat(Math.min(level, 6)) + " " + plain;
}

/** The exported text: the project name as the title, then the manuscript as stored. */
export function renderProjectMarkdown(name: string, manuscript: string) {
  return heading(1, name) + "\n\n" + manuscript.replace(/\s*$/u, "") + "\n";
}

/** What an export needs: the project's papers and style, its manuscript, and how many of its warnings are not yet checked. */
export type ExportSource = Pick<ProjectDetails, "id" | "name" | "cslStyle" | "papers"> & { markdown: string; warningCount: number };

/** A download name from the project name: a plain ASCII name for old programs, and the exact name in filename*. */
export function contentDisposition(name: string, extension: string) {
  const cleaned = name.normalize("NFC").replace(/[\u0000-\u001f\u007f/\\:*?<>|]/gu, "-").replace(/\s+/gu, " ").trim();
  // Cut by characters, not UTF-16 units, so an emoji is never split in half.
  const unicode = [...cleaned].slice(0, 150).join("").trim() || "Manuscript";
  const ascii = unicode.normalize("NFKD").replace(/\p{M}/gu, "").replace(/[^\x20-\x7e]/gu, "").replace(/["%;\\]/gu, "")
    .replace(/\s+/gu, " ").trim() || "Manuscript";
  const encoded = encodeURIComponent(unicode + extension).replace(/['()*!]/gu, (character) => "%" + character.charCodeAt(0).toString(16).toUpperCase());
  return `attachment; filename="${ascii}${extension}"; filename*=UTF-8''${encoded}`;
}

function fallbackCitekeys(markdown: string) {
  return new Set(citekeysIn(citationProse(markdown)));
}

function wordWarning(error: unknown): string {
  return error instanceof PandocUnavailableError
    ? error.message : "Pandoc could not create a Word file. The Markdown and BibTeX are available.";
}

function artifactDirectory(dataDirectory: string, projectId: string, exportId: string) {
  return resolve(dataDirectory, "exports", projectId, exportId);
}

export async function writeProjectExport(
  dataDirectory: string, project: ExportSource, pandoc: ProjectPandoc, signal?: AbortSignal,
): Promise<ProjectExport> {
  const id = ulid();
  const directory = artifactDirectory(dataDirectory, project.id, id);
  const markdown = renderProjectMarkdown(project.name, project.markdown);
  const count = project.warningCount;
  const warnings = count > 0
    ? [`The manuscript has ${count} check warning${count === 1 ? "" : "s"}. Review ${count === 1 ? "it" : "them"} in Reader.`]
    : [];
  const files: ExportFile[] = ["draft.md", "references.bib"];

  await mkdir(directory, { recursive: true, mode: 0o700 });
  try {
    await writeFile(join(directory, "draft.md"), markdown, { flag: "wx", mode: 0o600 });
    let parsed: PandocDraft | undefined;
    try {
      parsed = await pandoc.read(directory, signal);
    } catch (error) {
      warnings.push(wordWarning(error));
    }

    const citekeys = parsed?.citationKeys ?? fallbackCitekeys(markdown);
    const records = project.papers.filter(({ citekey }) => citekey !== null && citekeys.has(citekey));
    await writeFile(join(directory, "references.bib"), renderReferences(records, "bibtex"), {
      flag: "wx", mode: 0o600,
    });

    if (records.length < citekeys.size) {
      warnings.push("One or more draft citations do not match a project reference.");
    }
    if (parsed) {
      // Reader numbers the citations on screen; Pandoc numbers them in Word. Both must read them in the same order.
      const projectKeys = project.papers.flatMap(({ citekey }) => citekey ? [citekey] : []);
      const known = new Set(projectKeys);
      const wordOrder = [...parsed.citationKeys].filter((key) => known.has(key));
      if (wordOrder.join(" ") !== citationOrder(markdown, projectKeys).join(" ")) {
        warnings.push("Reference numbering in Word may differ from Reader. Compare the References in Word with Reader's list.");
      }
    }
    if (parsed) {
      try {
        await pandoc.writeWord(directory, parsed, project.cslStyle, signal);
        files.push("draft.docx");
        if (parsed.imageCount) warnings.push("Word includes the alternative text for draft images.");
      } catch (error) {
        warnings.push(wordWarning(error));
      }
    }
    return { id, files, warning: warnings.join(" ") || null };
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

export function registerProjectExportRoutes(
  app: Hono,
  db: ReaderDatabase,
  dataDirectory: string,
  { getPandoc = createProjectPandoc }: ProjectExportOptions = {},
) {
  app.post("/api/projects/:id/export", async (context) => {
    const id = identifier.safeParse(context.req.param("id"));
    if (!id.success) return context.notFound();
    // Export reads the one manuscript, folding the old outline first if it was never opened.
    const text = readManuscript(db, id.data);
    const before = findProject(db, id.data);
    if (!text || !before) return context.notFound();
    const members = readProjectPapers(db, id.data);
    if (members.some(({ citekey }) => !citekey) && fallbackCitekeys(text.markdown).size) {
      assignCitekeys(db, members.map(({ id: paperId }) => paperId));
    }
    const manuscript = manuscriptView(db, id.data);
    if (!manuscript) return context.notFound();
    const source: ExportSource = {
      ...before, papers: readProjectPapers(db, id.data), markdown: manuscript.markdown,
      warningCount: manuscript.issues.filter(({ dismissed }) => !dismissed).length,
    };
    return context.json(await writeProjectExport(dataDirectory, source, getPandoc(), context.req.raw.signal), 201);
  });

  app.get("/api/projects/:id/exports/:exportId/:file", async (context) => {
    const projectId = identifier.safeParse(context.req.param("id"));
    const exportId = identifier.safeParse(context.req.param("exportId"));
    const file = exportFile.safeParse(context.req.param("file"));
    if (!projectId.success || !exportId.success || !file.success) return context.notFound();
    const project = findProject(db, projectId.data);
    if (!project) return context.notFound();

    const path = join(artifactDirectory(dataDirectory, projectId.data, exportId.data), file.data);
    let bytes: Buffer;
    try {
      bytes = await readFile(path);
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return context.notFound();
      throw error;
    }
    return context.body(new Uint8Array(bytes), 200, {
      "content-type": fileTypes[file.data],
      // Saved under the project's name: "<Project name>.docx", not "draft.docx".
      "content-disposition": contentDisposition(project.name, file.data.slice(file.data.lastIndexOf("."))),
      "x-content-type-options": "nosniff",
    });
  });
}
