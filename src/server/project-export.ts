import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { Hono } from "hono";
import { ulid } from "ulid";
import { z } from "zod";
import type { OutlineNode, ProjectDetails, ProjectExport } from "../shared/projects";
import { createProjectPandoc, PandocUnavailableError, type PandocDraft, type ProjectPandoc } from "./adapters/pandoc/draft";
import type { ReaderDatabase } from "./database";
import { findProject, loadProject } from "./project-store";
import { assignCitekeys, renderReferences } from "./reference-export";
import { draftCitekeys } from "./verify-draft";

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

export function renderProjectMarkdown(project: ProjectDetails) {
  const byParent = new Map<string | null, OutlineNode[]>();
  for (const node of project.nodes) {
    const siblings = byParent.get(node.parentId);
    if (siblings) siblings.push(node);
    else byParent.set(node.parentId, [node]);
  }
  for (const nodes of byParent.values()) {
    nodes.sort((left, right) => left.position - right.position || left.id.localeCompare(right.id));
  }
  const lines = [heading(1, project.name)];
  function renderChildren(parentId: string | null, depth: number) {
    for (const node of byParent.get(parentId) ?? []) {
      lines.push(heading(depth, node.title));
      if (node.draftMd.trim()) lines.push(node.draftMd.trim());
      renderChildren(node.id, depth + 1);
    }
  }
  renderChildren(null, 2);
  return lines.join("\n\n") + "\n";
}

function fallbackCitekeys(markdown: string) {
  const prose: string[] = [];
  let fence: string | undefined;
  for (const line of markdown.split("\n")) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (fence[0] === marker[0] && marker.length >= fence.length) fence = undefined;
      continue;
    }
    if (!fence && !/^(?: {4}|\t)/.test(line)) {
      prose.push(line.replace(/(?<!\\)(`+).*?\1(?!`)/g, "").replace(/\\@/g, ""));
    }
  }
  return new Set(draftCitekeys(prose.join("\n")));
}

function wordWarning(error: unknown): string {
  return error instanceof PandocUnavailableError
    ? error.message : "Pandoc could not create a Word file. The Markdown and BibTeX are available.";
}

function artifactDirectory(dataDirectory: string, projectId: string, exportId: string) {
  return resolve(dataDirectory, "exports", projectId, exportId);
}

export async function writeProjectExport(
  dataDirectory: string, project: ProjectDetails, pandoc: ProjectPandoc, signal?: AbortSignal,
): Promise<ProjectExport> {
  const id = ulid();
  const directory = artifactDirectory(dataDirectory, project.id, id);
  const markdown = renderProjectMarkdown(project);
  const warnings = project.nodes.some(({ issues }) => issues.length > 0)
    ? ["The draft has verification warnings. Review the flagged passages in Reader."]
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
    let project = loadProject(db, id.data);
    if (!project) return context.notFound();
    if (project.papers.some(({ citekey }) => !citekey) && fallbackCitekeys(renderProjectMarkdown(project)).size) {
      assignCitekeys(db, project.papers.map(({ id: paperId }) => paperId));
      project = loadProject(db, id.data);
      if (!project) return context.notFound();
    }
    return context.json(await writeProjectExport(dataDirectory, project, getPandoc(), context.req.raw.signal), 201);
  });

  app.get("/api/projects/:id/exports/:exportId/:file", async (context) => {
    const projectId = identifier.safeParse(context.req.param("id"));
    const exportId = identifier.safeParse(context.req.param("exportId"));
    const file = exportFile.safeParse(context.req.param("file"));
    if (!projectId.success || !exportId.success || !file.success || !findProject(db, projectId.data)) {
      return context.notFound();
    }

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
      "content-disposition": `attachment; filename="${file.data}"`,
      "x-content-type-options": "nosniff",
    });
  });
}
