import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WordConversionError } from "../../src/server/adapters/word";
import { convertWordToMarkdown, markUnlinkedReferences } from "../../src/server/adapters/word/markdown";
import { wordPreviewSchema, type WordPreview } from "../../src/shared/word-upload";

const pandoc = fileURLToPath(new URL("../../.tools/pandoc", import.meta.url));
const fixtures = fileURLToPath(new URL("../fixtures/word/", import.meta.url));
// These tests run the real bundled Pandoc. They fail, never skip, when it is missing.
if (!existsSync(pandoc)) throw new Error("The bundled Pandoc is missing at .tools/pandoc.");

const fixture = (name: string) => readFile(join(fixtures, name));
let tempRoot: string;
beforeEach(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), "reader-word-test-"));
});
afterEach(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});

async function convert(name: string) {
  const preview = await convertWordToMarkdown(await fixture(name), { command: pandoc, tempRoot });
  return wordPreviewSchema.parse(preview);
}

function section(preview: WordPreview, heading: string | null) {
  const found = preview.sections.find((part) => part.heading === heading);
  if (!found) throw new Error(`No part "${heading}" in ${JSON.stringify(preview.sections.map((part) => part.heading))}`);
  return found.markdown;
}

/** Reads Markdown back as Reader's export does, and counts its blocks of one kind. */
function blocks(markdown: string, kind: string) {
  const json = execFileSync(pandoc, [
    "--sandbox", "--from=markdown-yaml_metadata_block-raw_html-raw_tex-raw_attribute", "--to=json",
  ], { input: markdown, encoding: "utf8" });
  return [...json.matchAll(new RegExp(`"t":"${kind}"`, "g"))].length;
}

describe("a Word file with Heading 2 sections", () => {
  it("arrives as one part per Heading 2, with subheadings at ###", async () => {
    const preview = await convert("sections.docx");
    expect(preview.title).toBeNull();
    expect(preview.sections.map((part) => part.heading)).toEqual(["Methods", "Results", "Tables"]);
    expect(section(preview, "Methods")).toContain("### Statistical analysis");
    expect(section(preview, "Methods")).not.toMatch(/^##? /m);
    expect(section(preview, "Methods")).not.toMatch(/\{#/);
  });

  it("accepts tracked changes and drops comments", async () => {
    const methods = section(await convert("sections.docx"), "Methods");
    expect(methods).toContain("We enrolled several placeholder volunteers.");
    expect(methods).not.toContain("sixty-two");
    expect(methods).not.toContain("Reviewer remark");
    expect(methods).toContain("Their visits were logged.");
  });

  it("keeps tables as pipe or grid tables that read back as tables", async () => {
    const preview = await convert("sections.docx");
    const methods = section(preview, "Methods");
    expect(preview.tableCount).toBe(2);
    expect(methods).toMatch(/^\| Group +\| Count \(12\) +\|$/m);
    expect(methods).toMatch(/^\+-+\+-+\+$/m);
    // A multiline or simple table starts with a dashed line, which Reader's editor would not show as a table.
    expect(methods).not.toMatch(/^ {0,3}-{3,}/m);
    expect(blocks(methods, "Table")).toBe(2);
  });

  it("counts and drops pictures", async () => {
    const preview = await convert("sections.docx");
    expect(preview.imageCount).toBe(1);
    const all = preview.sections.map((part) => part.markdown).join("\n");
    expect(all).not.toMatch(/!\[|media\/|Placeholder figure caption/);
  });

  it("splits out the reference list and keeps what follows it", async () => {
    const preview = await convert("sections.docx");
    expect(preview.references).toEqual([
      "Example A. A placeholder title. J Placeholder. 2020;1:1-2.",
      "Example B. Another placeholder title. J Placeholder. 2021;2:3-4.",
    ]);
    const all = preview.sections.map((part) => `${part.heading}\n${part.markdown}`).join("\n");
    expect(all).not.toContain("References");
    expect(all).not.toContain("Example A");
    expect(section(preview, "Tables")).toContain("Table text after the references stays with the document.");
  });

  it("flags numbered citations and marks them in the text as unlinked references", async () => {
    const preview = await convert("sections.docx");
    expect(preview.unlinkedReferences).toEqual([
      { code: "unlinked-reference", section: 0, marker: "(12)", numbers: [12] },
      { code: "unlinked-reference", section: 0, marker: "^3^", numbers: [3] },
      { code: "unlinked-reference", section: 0, marker: "(3,4)", numbers: [3, 4] },
      { code: "unlinked-reference", section: 0, marker: "^1-3^", numbers: [1, 2, 3] },
    ]);
    const methods = section(preview, "Methods");
    // Each marker is written as "[unlinked reference N]", no longer raised, so it cannot pass for one of Reader's numbers.
    expect(methods).toContain("an earlier protocol [unlinked reference 12].");
    expect(methods).toContain("agrees.[unlinked reference 3]");
    expect(methods).toContain("as well [unlinked reference 3,4] and earlier.[unlinked reference 1-3]");
    expect(methods).not.toMatch(/protocol \(12\)|\^3\^|\^1-3\^|\(3,4\)/u);
    // A value and its spread, and the table cell, stay as written.
    expect(methods).toContain("Averages were 45 (12) and 120 (34) in the text.");
    expect(methods).toMatch(/^\| Group +\| Count \(12\) +\|$/m);
  });

  it("does not flag statistics, units, powers or table cells", async () => {
    const preview = await convert("sections.docx");
    const markers = preview.unlinkedReferences.map(({ marker }) => marker);
    // "45 (12)" and "120 (34)" are a value and its spread; m², R² and 10⁶ are units and powers.
    expect(markers).not.toContain("^2^");
    expect(markers).not.toContain("^6^");
    expect(markers).not.toContain("(34)");
    expect(markers.filter((marker) => marker === "(12)")).toHaveLength(1);
    expect(section(preview, "Methods")).toContain("kg/m^2^");
  });

  it("flags raised citations after short acronyms and names that end in a digit", async () => {
    const preview = await convert("raised-citations.docx");
    // cm², mm², 1.0cm², 1.73m², χ², I², r² and 5×10⁴ in the second paragraph are powers.
    expect(preview.unlinkedReferences).toEqual([5, 6, 7, 8, 9, 10, 11].map((number) => (
      { code: "unlinked-reference", section: 0, marker: `^${number}^`, numbers: [number] }
    )));
    expect(section(preview, "Methods")).toContain("CKD[unlinked reference 5] and HF[unlinked reference 6]");
  });
});

describe("other heading layouts", () => {
  it("falls back to bold lines when the file has no heading styles", async () => {
    const preview = await convert("bold-lines.docx");
    expect(preview.sections).toEqual([
      { heading: null, markdown: "Opening words before any heading." },
      { heading: "Methods", markdown: "Placeholder methods text with a marker [unlinked reference 5]." },
      { heading: "Results", markdown: "Placeholder results text." },
    ]);
    expect(preview.references).toEqual([
      "Example C. A third placeholder title. J Placeholder. 2022;3:5-6.",
      "Example D. A fourth placeholder title. J Placeholder. 2023;4:7-8.",
    ]);
    expect(preview.unlinkedReferences).toEqual([{ code: "unlinked-reference", section: 1, marker: "(5)", numbers: [5] }]);
  });

  it("maps Heading 1 sections to ## and their Heading 2 to ###", async () => {
    const preview = await convert("heading-one.docx");
    expect(preview.sections.map((part) => part.heading)).toEqual(["Methods", "Results"]);
    expect(section(preview, "Methods")).toBe("Placeholder methods text.\n\n### Statistical analysis\n\nPlaceholder analysis text.");
  });

  it("takes a lone top heading above the sections as the title", async () => {
    const preview = await convert("title.docx");
    expect(preview.title).toBe("A placeholder study title");
    expect(preview.sections.map((part) => part.heading)).toEqual(["Methods", "Results"]);
  });

  it("finds the title and the sections when References uses Heading 1, as Word's own style does", async () => {
    const preview = await convert("title-references.docx");
    expect(preview.title).toBe("A placeholder study title");
    expect(preview.sections).toEqual([
      { heading: "Methods", markdown: "Placeholder methods text." },
      { heading: "Results", markdown: "Placeholder results text." },
    ]);
    expect(preview.references).toEqual(["Example E. A fifth placeholder title. J Placeholder. 2024;5:9-10."]);
  });

  it("uses bold lines for the sections when the only heading style is the title", async () => {
    const preview = await convert("title-bold-lines.docx");
    expect(preview.title).toBe("A placeholder study title");
    expect(preview.sections).toEqual([
      { heading: "Methods", markdown: "Placeholder methods text." },
      { heading: "Results", markdown: "Placeholder results text." },
    ]);
  });

  it("keeps a lone Methods heading as a section, not a title", async () => {
    const preview = await convert("methods-only.docx");
    expect(preview.title).toBeNull();
    expect(preview.sections).toEqual([{
      heading: "Methods",
      markdown: "### Study population\n\nPlaceholder population text.\n\n### Statistical analysis\n\nPlaceholder analysis text.",
    }]);
  });
});

describe("the private working folder", () => {
  it("is mode 0700, holds the upload at 0600, and is removed after a conversion", async () => {
    const record = join(tempRoot, "..", `${tempRoot.split("/").at(-1)}-record.txt`);
    const spy = join(tmpdir(), `reader-word-spy-${process.pid}-${Date.now()}.sh`);
    // A stand-in that notes the folder's permissions, then runs the real Pandoc.
    await writeFile(spy, `#!/bin/sh\nls -ld "$PWD" | cut -c1-10 >> "${record}"\nfor f in "$PWD"/*; do echo "file $(ls -l "$f" | cut -c1-10)" >> "${record}"; done\nexec "${pandoc}" "$@"\n`);
    await chmod(spy, 0o700);
    try {
      await convertWordToMarkdown(await fixture("title.docx"), { command: spy, tempRoot });
      const lines = (await readFile(record, "utf8")).trim().split("\n");
      // Pandoc runs twice: it reads the .docx, then writes Markdown from the second file.
      expect(lines).toEqual(["drwx------", "file -rw-------", "drwx------", "file -rw-------", "file -rw-------"]);
      expect(await readdir(tempRoot)).toEqual([]);
    } finally {
      await rm(spy, { force: true });
      await rm(record, { force: true });
    }
  });

  it("is removed when Pandoc cannot read the file", async () => {
    const broken = Buffer.concat([Buffer.from("PK\u0003\u0004", "latin1"), Buffer.from("word/document.xml is not here")]);
    await expect(convertWordToMarkdown(broken, { command: pandoc, tempRoot })).rejects.toThrow(WordConversionError);
    expect(await readdir(tempRoot)).toEqual([]);
  });

  it("says how to install Pandoc when it is missing", async () => {
    const error = await convertWordToMarkdown(await fixture("title.docx"), {
      command: join(tempRoot, "no-pandoc-here"), tempRoot,
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(WordConversionError);
    expect(error).toMatchObject({ unavailable: true, message: expect.stringContaining("Install Pandoc") });
    expect(await readdir(tempRoot)).toEqual([]);
  });
});

describe("marking unlinked references in a paragraph", () => {
  const str = (text: string) => text.split(" ").flatMap((word, index) => index ? [{ t: "Space" }, { t: "Str", c: word }] : [{ t: "Str", c: word }]);
  const raw = (text: string) => ({ t: "RawInline", c: ["markdown", text] });

  it("marks a list split over several words and one inside emphasis, and replaces a raised list whole", () => {
    const marked = markUnlinkedReferences([
      ...str("seen as well (3, 4) and"), { t: "Space" },
      { t: "Emph", c: str("in a protocol (5).") }, { t: "Space" },
      ...str("Prior work agrees."), { t: "Superscript", c: str("1-3") },
    ]);
    expect(marked.markers).toEqual([
      { marker: "(3, 4)", numbers: [3, 4] },
      { marker: "(5)", numbers: [5] },
      { marker: "^1-3^", numbers: [1, 2, 3] },
    ]);
    expect(marked.inlines).toEqual([
      ...str("seen as well"), { t: "Space" }, raw("[unlinked reference 3, 4]"), { t: "Space" }, ...str("and"), { t: "Space" },
      { t: "Emph", c: [...str("in a protocol"), { t: "Space" }, raw("[unlinked reference 5]"), { t: "Str", c: "." }] }, { t: "Space" },
      ...str("Prior work agrees."), raw("[unlinked reference 1-3]"),
    ]);
  });

  it("leaves values, powers and the numbers of a list alone", () => {
    const values = [...str("Averages were 45 (12) in mL/min/1.73 m"), { t: "Superscript", c: str("2") }, { t: "Str", c: "." }];
    expect(markUnlinkedReferences(values)).toEqual({ inlines: values, markers: [] });
    const list = str("Outcomes: (1) death, (2) stroke and (3) heart failure, as before (7).");
    const marked = markUnlinkedReferences(list);
    expect(marked.markers).toEqual([{ marker: "(7)", numbers: [7] }]);
    expect(marked.inlines.slice(0, -3)).toEqual(str("Outcomes: (1) death, (2) stroke and (3) heart failure, as before"));
  });

  it("leaves a number that opens a paragraph or a list item alone, and a list item that starts with a number", () => {
    for (const text of ["(1) Adults aged 18 or older were eligible.", "(2) Those on dialysis were left out.", " (3) Visits were yearly."]) {
      const inlines = str(text.trim());
      expect(markUnlinkedReferences(inlines)).toEqual({ inlines, markers: [] });
    }
    const list = str("Criteria were (1) age, (2) LVEF and (3) 2 or more visits.");
    expect(markUnlinkedReferences(list)).toEqual({ inlines: list, markers: [] });
  });
});
