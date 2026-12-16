import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ulid } from "ulid";
import { describe, expect, it } from "vitest";
import type { Paper } from "../../src/shared/library";
import type { ProjectDetails } from "../../src/shared/projects";
import {
  citationClusters, citationNumbers, citationOrder, clusterLabel, styleLook,
} from "../../src/shared/citations";
import { createProjectPandoc, manuscriptReader } from "../../src/server/adapters/pandoc/draft";
import { pandocCommand } from "../../src/server/adapters/pandoc";
import { writeProjectExport, type ExportSource } from "../../src/server/project-export";

const sample = "First [@c]. Group [@e; @a]. Missing [@z]. Range [@a; @c; @e; @b]. Bare @d.";
const projectKeys = ["a", "b", "c", "d", "e"];

function labels(markdown: string, keys: string[], look: "superscript" | "parentheses") {
  const numbers = citationNumbers(citationOrder(markdown, keys));
  return citationClusters(markdown).map(({ keys: cited }) => clusterLabel(cited.map((key) => numbers.get(key) ?? key), look));
}

describe("citation numbering", () => {
  it("numbers project keys by first appearance and leaves an unknown key unnumbered", () => {
    expect(citationClusters(sample).map(({ keys }) => keys)).toEqual([["c"], ["e", "a"], ["z"], ["a", "c", "e", "b"], ["d"]]);
    expect(citationOrder(sample, projectKeys)).toEqual(["c", "e", "a", "b", "d"]);
  });

  it("labels clusters as Pandoc prints them in AMA and Vancouver", () => {
    expect(labels(sample, projectKeys, "superscript")).toEqual(["1", "2,3", "z?", "1–4", "5"]);
    expect(labels(sample, projectKeys, "parentheses")).toEqual(["(1)", "(2,3)", "(z?)", "(1–4)", "(5)"]);
  });

  it("keeps two numbers apart, sorts an unknown key last, and repeats a duplicate", () => {
    expect(clusterLabel([2, 1], "superscript")).toBe("1,2");
    expect(clusterLabel([3, "z", 2], "superscript")).toBe("2,3,z?");
    expect(clusterLabel([3, 3], "parentheses")).toBe("(3,3)");
    expect(clusterLabel([1, 3, 5], "superscript")).toBe("1,3,5");
    expect(clusterLabel([5, 1, 2, 3, 4], "superscript")).toBe("1–5");
  });

  it("skips code, fences, escaped @ and e-mail addresses", () => {
    const markdown = [
      "Mail a@b.com and `[@a]` and \\@b here [@c].",
      "",
      "```",
      "[@d]",
      "```",
      "",
      "    [@e] is indented code",
      "",
      "~~~~",
      "@a",
      "~~~~",
      "Then [@e].",
    ].join("\n");
    expect(citationClusters(markdown).map(({ keys }) => keys)).toEqual([["c"], ["e"]]);
    expect(citationOrder(markdown, projectKeys)).toEqual(["c", "e"]);
  });

  it("drops the full stop after a bare key and ignores keys outside the project", () => {
    expect(citationOrder("As @b. showed, and [@x; @a].", ["a", "b"])).toEqual(["b", "a"]);
    // Keys match exactly, as in Pandoc, where "[@C]" does not find the entry "c".
    expect(labels("X [@C]. Y [@c].", ["c"], "parentheses")).toEqual(["(C?)", "(1)"]);
  });

  it("matches each style file's citation layout", async () => {
    for (const [style, look] of Object.entries(styleLook)) {
      const csl = await readFile(fileURLToPath(new URL(`../../src/server/adapters/pandoc/styles/${style}.csl`, import.meta.url)), "utf8");
      const layout = /<citation[^>]*>[\s\S]*?<layout([^>]*)>/.exec(csl)?.[1] ?? "";
      expect(layout.includes('vertical-align="sup"'), style).toBe(look === "superscript");
      expect(layout.includes('prefix="("') && layout.includes('suffix=")"'), style).toBe(look === "parentheses");
    }
  });
});

function paper(citekey: string, title: string): Paper {
  return {
    id: ulid(), title, authors: ["Avery Example"], journal: "Fixture Journal", year: 2024,
    readStatus: "queued", aiPolicy: "local_only", hasTextLayer: false, pageCount: 0, sourceFormat: null, readingPosition: null,
    lastReadAt: null, bookmarks: [], openAccess: null, tags: [], fileSha256: null, doi: null, pmid: null, pmcid: null, abstract: null, citekey,
    volume: null, issue: null, pages: null, journalAbbrev: null,
  };
}

function project(cslStyle: ProjectDetails["cslStyle"], draftMd: string): ProjectDetails & ExportSource {
  const titles: Record<string, string> = { a: "Alpha Cohort", b: "Bravo Trial", c: "Charlie Registry", d: "Delta Study", e: "Echo Analysis" };
  const sectionId = ulid();
  return {
    id: ulid(), name: "Parity manuscript", targetJournal: null, cslStyle,
    papers: Object.entries(titles).map(([key, title]) => paper(key, title)),
    notes: [],
    nodes: [
      { id: sectionId, parentId: null, title: "Results", position: 0, draftMd: "", draftInstructions: null, issues: [], noteIds: [], version: 0 },
      { id: ulid(), parentId: sectionId, title: "Point", position: 0, draftMd, draftInstructions: null, issues: [], noteIds: [], version: 1 },
    ],
    // Export reads the one manuscript (M53); the outline above is what folds into it.
    markdown: `## Results\n\n${draftMd}\n`, warningCount: 0,
  };
}

async function exportWord(style: ProjectDetails["cslStyle"], draftMd: string) {
  const root = await mkdtemp(join(tmpdir(), "reader-citations-"));
  try {
    const fixture = project(style, draftMd);
    const exported = await writeProjectExport(root, fixture, createProjectPandoc());
    expect(exported.files).toContain("draft.docx");
    const xml = execFileSync("unzip", ["-p", join(root, "exports", fixture.id, exported.id, "draft.docx"), "word/document.xml"], { encoding: "utf8" });
    return { xml, fixture, warning: exported.warning };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function paragraphs(xml: string) {
  return [...xml.matchAll(/<w:p(?:\s[^>]*)?>[\s\S]*?<\/w:p>/g)].map(([paragraph]) => paragraph);
}

function runs(paragraph: string) {
  return [...paragraph.matchAll(/<w:r(?:\s[^>]*)?>([\s\S]*?)<\/w:r>/g)].map(([, run]) => ({
    text: [...run.matchAll(/<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>/g)].map(([, text]) => text).join(""),
    raised: run.includes('<w:vertAlign w:val="superscript"'),
  }));
}

/** The groups of raised text in a paragraph, joining runs that sit next to each other. */
function raisedGroups(paragraph: string) {
  const groups: string[] = [];
  let open = false;
  for (const run of runs(paragraph)) {
    if (run.raised && open) groups[groups.length - 1] += run.text;
    else if (run.raised) groups.push(run.text);
    open = run.raised;
  }
  return groups;
}

function bibliography(xml: string, fixture: ProjectDetails) {
  return paragraphs(xml).filter((paragraph) => paragraph.includes('<w:pStyle w:val="Bibliography"')).map((paragraph) =>
    fixture.papers.find(({ title }) => paragraph.includes(title))?.citekey);
}

describe("Word numbering matches Reader (real Pandoc)", () => {
  const text = "First claim [@c]. Group [@e; @a]. Missing [@z]. Range [@a; @c; @e; @b]. Bare @d. Two [@c; @e].";

  it("AMA: raised labels and the reference order equal Reader's", async () => {
    const { xml, fixture } = await exportWord("ama", text);
    const body = paragraphs(xml).find((paragraph) => paragraph.includes("First claim"));
    expect(body).toBeDefined();
    expect(raisedGroups(body ?? "")).toEqual(labels(text, projectKeys, "superscript"));
    expect(bibliography(xml, fixture)).toEqual(citationOrder(text, projectKeys));
  });

  it("Vancouver: bracketed labels and the reference order equal Reader's", async () => {
    const { xml, fixture } = await exportWord("vancouver", text);
    const body = paragraphs(xml).find((paragraph) => paragraph.includes("First claim")) ?? "";
    const plain = runs(body).map(({ text: part }) => part).join("");
    const printed = [...plain.matchAll(/\([^()]*\)/g)].map(([label]) => label);
    expect(printed).toEqual(labels(text, projectKeys, "parentheses"));
    expect(raisedGroups(body)).toEqual([]);
    expect(bibliography(xml, fixture)).toEqual(citationOrder(text, projectKeys));
  });

  it("AMA puts the number after the full stop; Vancouver keeps it before", async () => {
    const ama = (await exportWord("ama", "The claim holds [@c].")).xml;
    const amaRuns = runs(paragraphs(ama).find((paragraph) => paragraph.includes("The claim holds")) ?? "");
    const raised = amaRuns.findIndex(({ raised }) => raised);
    expect(amaRuns[raised]?.text).toBe("1");
    expect(amaRuns.slice(0, raised).map(({ text: part }) => part).join("")).toBe("The claim holds.");

    const vancouver = (await exportWord("vancouver", "The claim holds [@c].")).xml;
    const plain = runs(paragraphs(vancouver).find((paragraph) => paragraph.includes("The claim holds")) ?? "").map(({ text: part }) => part).join("");
    expect(plain).toBe("The claim holds (1).");
  });

  it("warns when Word could number the citations differently from Reader", async () => {
    // Pandoc reads an indented line inside a quote as code, while Reader still reads the citation in it.
    const { warning } = await exportWord("ama", "> Quote.\n>\n>     code [@b]\n\nFirst [@a]. Then [@b].");
    expect(warning).toContain("Reference numbering in Word may differ from Reader");
    expect((await exportWord("ama", text)).warning).not.toContain("Reference numbering");
    // An indented paragraph inside a list item is part of the item for both.
    expect((await exportWord("ama", "- First [@a].\n\n    Then [@b].")).warning ?? "").not.toContain("Reference numbering");
  });

  /** The keys Pandoc reads for Word export, in order of first appearance. */
  function pandocOrder(markdown: string) {
    const json = execFileSync(pandocCommand(), [`--from=${manuscriptReader}`, "--to=json"], { input: markdown, encoding: "utf8" });
    return [...new Set([...json.matchAll(/"citationId":"([^"]*)"/g)].map(([, key]) => key))];
  }

  // Indented lines that are prose (Pandoc reads them) and indented lines that are code (Pandoc skips them).
  it.each([
    ["a nested bullet", "- Point [@a].\n    - Sub-point [@b].", ["a", "b"]],
    ["a numbered item's wrapped line", "1. First aim [@a].\n    Details of the first aim [@b].", ["a", "b"]],
    ["a paragraph with a hanging indent", "Smoking was associated with risk [@a]. In a\n    second cohort the effect was larger [@b].", ["a", "b"]],
    ["a paragraph inside a list item", "- First [@a].\n\n    Then [@b].", ["a", "b"]],
    ["a tab-indented paragraph inside a list item", "- First [@a].\n\n\tThen [@b].", ["a", "b"]],
    ["a list after two blank lines", "Text [@a]\n\n- item [@b]\n\n\n    after two blanks [@c]", ["a", "b", "c"]],
    ["a second list", "* item [@a]\n\n+ other [@b]\n\n    more [@c]", ["a", "b", "c"]],
    ["a quote's lazy line", "> quote [@a]\n    lazy [@b]", ["a", "b"]],
    ["code after a blank line", "Para [@a].\n\n    [@b] code\n    [@c] more code\n\nAfter [@d].", ["a", "d"]],
    ["code across a blank line", "Para [@a].\n\n\tcode [@b]\n\n    still code [@c]\n\nok [@d]", ["a", "d"]],
    ["code under a heading", "# Head [@a]\n    indented after heading [@b]", ["a"]],
    ["code after a fence", "```\nx\n```\n    after fence [@a]", []],
    ["code after a setext heading", "Para [@a]\n---\n    after the underline [@b]", ["a"]],
    ["code inside a list item", "- item [@a]\n\n        code [@b]\n\nnext [@c]", ["a", "c"]],
    ["code inside a numbered item", "1. Item [@a]\n\n   para [@b]\n\n       code [@c]", ["a", "b"]],
    ["code after a list that ended", "- Outer [@a]\n  - Inner [@b]\n\n  Outer more [@c]\n\n      code [@d]\n\nOut [@e]\n\n    code [@f]", ["a", "b", "c", "e"]],
    ["a dash that cannot start a list", "Text\n- x [@a]\n\n    y [@b]", ["a"]],
    ["code under a heading after a list", "- item [@a]\n\n## Head\n\n    code [@b]", ["a"]],
    ["code under a rule after a list", "- item [@a]\n\n***\n\n    code [@b]", ["a"]],
    ["a paragraph inside a (1) item", "(1) x [@a]\n\n    y [@b]", ["a", "b"]],
    ["a paragraph inside a #. item", "#. x [@a]\n\n    y [@b]", ["a", "b"]],
    ["a paragraph under the second item of a tight numbered list", "Intro [@a].\n\n1. First aim [@b]\n2. Second aim [@c]\n\n    Rationale for the second aim [@d]\n\nClosing [@e].", ["a", "b", "c", "d", "e"]],
    ["a paragraph under the second item of a tight bullet list", "- a [@a]\n- b [@b]\n\n    para under b [@c]", ["a", "b", "c"]],
  ])("reads %s as Pandoc does", (_name, markdown, expected) => {
    expect(pandocOrder(markdown)).toEqual(expected);
    expect(citationOrder(markdown, ["a", "b", "c", "d", "e", "f"])).toEqual(expected);
  });
});
