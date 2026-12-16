import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ulid } from "ulid";
import { expect, it } from "vitest";
import { applyWordParts, defaultTargets, pageSections } from "../../src/client/wordMapping";
import { createProjectPandoc } from "../../src/server/adapters/pandoc/draft";
import { convertWordToMarkdown } from "../../src/server/adapters/word/markdown";
import { createApp } from "../../src/server/app";
import { openDatabase } from "../../src/server/database";
import { writeProjectExport } from "../../src/server/project-export";
import type { Paper } from "../../src/shared/library";
import { manuscriptSchema, projectExportSchema, projectSchema } from "../../src/shared/projects";

const origin = "http://127.0.0.1";

function paper(citekey: string, title: string): Paper {
  return {
    id: ulid(), title, authors: ["Avery Example"], journal: "Fixture Journal", year: 2024,
    readStatus: "queued", aiPolicy: "local_only", hasTextLayer: false, pageCount: 0, sourceFormat: null, readingPosition: null, lastReadAt: null, bookmarks: [], openAccess: null, tags: [],
    fileSha256: null, doi: null, pmid: null, pmcid: null, abstract: null, citekey,
    volume: null, issue: null, pages: null, journalAbbrev: null,
  };
}

/** Each paragraph of the Word file as its style and its text. */
function paragraphs(xml: string) {
  return [...xml.matchAll(/<w:p(?:\s[^>]*)?>[\s\S]*?<\/w:p>/gu)].map(([paragraph]) => ({
    style: /<w:pStyle w:val="([^"]+)"/u.exec(paragraph)?.[1] ?? null,
    text: [...paragraph.matchAll(/<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>/gu)].map((match) => match[1]).join(""),
    xml: paragraph,
  }));
}

it.each(["ama", "vancouver"] as const)(
  "an uploaded Methods and Results goes to Word in %s with the page's sections, numbered citations and one References list",
  async (style) => {
    const root = await mkdtemp(join(tmpdir(), "reader-word-export-"));
    try {
      const preview = await convertWordToMarkdown(await readFile(new URL("../fixtures/word/sections.docx", import.meta.url)));
      const page = "## Introduction\n\nRisk rises with age [@alpha2020].\n\n## Methods\n\n## Results\n\n## Discussion\n\nThis agrees with earlier work [@gamma2021].\n";
      const sections = pageSections(page);
      const targets = defaultTargets(preview.sections.map(({ heading }) => heading), sections);
      const markdown = applyWordParts(page, preview.sections.map((part, index) => ({ ...part, target: targets[index] })), "replace");

      const project = {
        id: ulid(), name: "Heart study", cslStyle: style, warningCount: 0, markdown,
        papers: [paper("alpha2020", "Alpha cohort title"), paper("gamma2021", "Gamma trial title")],
      };
      const exported = await writeProjectExport(root, project, createProjectPandoc());
      expect(exported.files).toContain("draft.docx");
      expect(exported.warning).toBeNull();

      const xml = execFileSync("unzip", ["-p", join(root, "exports", project.id, exported.id, "draft.docx"), "word/document.xml"], { encoding: "utf8" });
      const found = paragraphs(xml);
      const headings = found.filter(({ style: name }) => name?.startsWith("Heading")).map(({ text }) => text);
      expect(headings).toEqual(["Heart study", "Introduction", "Methods", "Statistical analysis", "Results", "Tables", "Discussion", "References"]);

      // One References list: Reader's two papers, and none of the file's own entries.
      expect(found.filter(({ text }) => text === "References")).toHaveLength(1);
      const bibliography = found.filter(({ style: name }) => name === "Bibliography").map(({ text }) => text);
      expect(bibliography).toHaveLength(2);
      expect(bibliography[0]).toContain("Alpha cohort title");
      expect(bibliography[1]).toContain("Gamma trial title");
      expect(xml).not.toContain("A placeholder title");
      expect(xml).not.toContain("Another placeholder title");

      // Reader's citations are numbered; the file's own markers read "[unlinked reference N]", never as one of Reader's numbers.
      const introduction = found.find(({ text }) => text.startsWith("Risk rises with age"));
      const discussion = found.find(({ text }) => text.startsWith("This agrees with earlier work"));
      if (style === "ama") {
        expect(introduction?.xml).toMatch(/<w:vertAlign w:val="superscript" \/>[\s\S]*?<w:t(?:\s[^>]*)?>1<\/w:t>/u);
        expect(discussion?.xml).toMatch(/<w:vertAlign w:val="superscript" \/>[\s\S]*?<w:t(?:\s[^>]*)?>2<\/w:t>/u);
      } else {
        expect(introduction?.text).toContain("(1)");
        expect(discussion?.text).toContain("(2)");
      }
      const marked = found.find(({ text }) => text.startsWith("The sampling followed an earlier protocol"));
      expect(marked?.text).toBe("The sampling followed an earlier protocol [unlinked reference 12]. Prior placeholder work agrees.[unlinked reference 3] "
        + "Grouped markers appear as well [unlinked reference 3,4] and earlier.[unlinked reference 1-3]");
      expect(marked?.xml).not.toContain("superscript");
      expect(found.some(({ text }) => text.includes("Averages were 45 (12) and 120 (34) in the text."))).toBe(true);
      expect(found.some(({ text }) => text.includes("We enrolled several placeholder volunteers."))).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

it.each([
  ["sections.docx", ["[unlinked reference 12]", "[unlinked reference 3]", "[unlinked reference 3,4]", "[unlinked reference 1-3]"]],
  ["bold-lines.docx", ["[unlinked reference 5]"]],
  ["heading-one.docx", []],
  ["title-references.docx", []],
])(
  "a page built from the defaults for %s raises only its unlinked references, and Export counts them",
  async (name, unlinked) => {
    const root = await mkdtemp(join(tmpdir(), "reader-word-checks-"));
    const database = openDatabase(root);
    try {
      const app = createApp(database.db, root);
      const call = (method: string, path: string, value?: unknown) => app.request(origin + path, {
        method, headers: { "Content-Type": "application/json", Origin: origin }, body: value === undefined ? undefined : JSON.stringify(value),
      });
      const project = projectSchema.parse(await (await call("POST", "/api/projects", { name: "Heart study" })).json());
      const route = `/api/projects/${project.id}/manuscript`;
      const opened = manuscriptSchema.parse(await (await call("GET", route)).json());
      const preview = await convertWordToMarkdown(await readFile(new URL(`../fixtures/word/${name}`, import.meta.url)));
      const sections = pageSections(opened.markdown);
      const targets = defaultTargets(preview.sections.map(({ heading }) => heading), sections);
      const markdown = applyWordParts(opened.markdown, preview.sections.map((part, index) => ({ ...part, target: targets[index] })), "replace");
      const saved = manuscriptSchema.parse(await (await call("PUT", route, { markdown, expectedVersion: opened.version, snapshot: "before-upload" })).json());
      expect(saved.markdown.length).toBeGreaterThan(opened.markdown.length);
      // No other check on the owner's own text: no missing citation, and no number read from a marker.
      expect(saved.issues.map(({ code, text }) => `${code}: ${text}`)).toEqual(unlinked.map((marker) => `unlinked-reference: ${marker}`));

      const exported = projectExportSchema.parse(await (await call("POST", `/api/projects/${project.id}/export`)).json());
      expect(exported.warning).toBe(unlinked.length
        ? `The manuscript has ${unlinked.length} check warning${unlinked.length === 1 ? "" : "s"}. Review ${unlinked.length === 1 ? "it" : "them"} in Reader.`
        : null);
    } finally {
      database.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);
