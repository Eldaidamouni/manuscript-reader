import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ulid } from "ulid";
import { expect, it } from "vitest";
import type { Paper } from "../../src/shared/library";
import { createProjectPandoc } from "../../src/server/adapters/pandoc/draft";
import { writeProjectExport, type ExportSource } from "../../src/server/project-export";

function reference(citekey: string, title: string): Paper {
  return {
    id: ulid(), title, authors: ["Avery Example"], journal: "Fixture Journal", year: 2024,
    readStatus: "queued", aiPolicy: "local_only", hasTextLayer: false, pageCount: 0, sourceFormat: null, readingPosition: null, lastReadAt: null, bookmarks: [], openAccess: null, tags: [],
    fileSha256: null, doi: null, pmid: null, pmcid: null, abstract: null, citekey,
    volume: null, issue: null, pages: null, journalAbbrev: null,
  };
}

// Since M53 an export reads the one manuscript: sections as "## ", a section's own headings as "### ".
function fixture(cslStyle: ExportSource["cslStyle"]): ExportSource {
  return {
    id: ulid(), name: "Draft manuscript", cslStyle, warningCount: 0,
    papers: [
      reference("trial2024first", "Retained Primary Cohort"),
      reference("trial2024second", "Retained Secondary Cohort"),
      reference("trial2024excluded", "Excluded Unused Cohort"),
    ],
    markdown: [
      "## Primary analyses",
      "The source supports the observation [@trial2024first].",
      "### Sensitivity check",
      "The first source supports this as well [@trial2024first].",
      "## Source syntax",
      "This escaped marker remains literal: `[@trial2024excluded]`.",
      "## Additional analyses",
      "A second source adds context [@trial2024second].",
    ].join("\n\n") + "\n",
  };
}

async function withDir(run: (directory: string) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), "reader-project-export-"));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

it.each(["ama", "vancouver"] as const)("writes a %s Word bibliography with one entry per distinct cited key", async (style) => {
  await withDir(async (root) => {
    const project = fixture(style);
    const exported = await writeProjectExport(root, project, createProjectPandoc());
    expect(exported).toMatchObject({ files: ["draft.md", "references.bib", "draft.docx"], warning: null });
    const directory = join(root, "exports", project.id, exported.id);
    const bib = await readFile(join(directory, "references.bib"), "utf8");
    expect([...bib.matchAll(/^@article\{([^,]+),$/gm)].map((match) => match[1]))
      .toEqual(["trial2024first", "trial2024second"]);
    const markdown = await readFile(join(directory, "draft.md"), "utf8");
    expect(markdown).toContain("## Primary analyses");
    expect(markdown).toContain("### Sensitivity check");
    expect(markdown.indexOf("Sensitivity check")).toBeLessThan(markdown.indexOf("Additional analyses"));
    expect((await readdir(directory)).sort()).toEqual(["draft.docx", "draft.md", "references.bib"]);

    const xml = execFileSync("unzip", ["-p", join(directory, "draft.docx"), "word/document.xml"], { encoding: "utf8" });
    const bibliography = [...xml.matchAll(/<w:p(?:\s[^>]*)?>[\s\S]*?<\/w:p>/g)]
      .map(([paragraph]) => paragraph)
      .filter((paragraph) => paragraph.includes('<w:pStyle w:val="Bibliography"'));
    expect(bibliography).toHaveLength(2);
    expect(bibliography.filter((paragraph) => paragraph.includes("Retained Primary Cohort"))).toHaveLength(1);
    expect(bibliography.filter((paragraph) => paragraph.includes("Retained Secondary Cohort"))).toHaveLength(1);
    expect(xml).not.toContain("Excluded Unused Cohort");
  });
});

it("writes plain files when Pandoc is missing and preserves draft verification warnings", async () => {
  await withDir(async (root) => {
    const project = fixture("ama");
    project.warningCount = 1;
    const exported = await writeProjectExport(root, project, createProjectPandoc(join(root, "missing-pandoc")));
    expect(exported.files).toEqual(["draft.md", "references.bib"]);
    expect(exported.warning).toContain("The manuscript has 1 check warning. Review it in Reader.");
    expect(exported.warning).toContain("Install Pandoc");
    const directory = join(root, "exports", project.id, exported.id);
    expect((await readdir(directory)).sort()).toEqual(["draft.md", "references.bib"]);
    const bib = await readFile(join(directory, "references.bib"), "utf8");
    expect(bib).toContain("Retained Secondary Cohort");
    expect(bib).not.toContain("Excluded Unused Cohort");
  });
});

it("names a download after a long project name with emoji without breaking a character", async () => {
  const { contentDisposition } = await import("../../src/server/project-export");
  const name = "a".repeat(149) + "\u{1F600}\u{1F600}";
  const header = contentDisposition(name, ".docx");
  expect(header).toContain(`filename="${"a".repeat(149)}.docx"`);
  expect(decodeURIComponent(header.split("filename*=UTF-8''")[1])).toBe("a".repeat(149) + "\u{1F600}.docx");
});
