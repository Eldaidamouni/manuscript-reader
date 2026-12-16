import { describe, expect, it } from "vitest";
import { applyWordParts, defaultTarget, defaultTargets, pageSections, type PlacedPart, type WordTarget } from "../../src/client/wordMapping";

const template = "## Introduction\n\n## Methods\n\n## Results\n\n## Discussion\n";
const section = (index: number): WordTarget => ({ to: "section", index });
const part = (heading: string | null, markdown: string, target: WordTarget): PlacedPart => ({ heading, markdown, target });

describe("M58 the page's sections", () => {
  it("reads '## ' headings outside fenced code, and keeps deeper headings in their section", () => {
    const page = "Before any heading.\n\n## Introduction\n\nOpening [@a].\n\n### Background\n\nMore.\n\n```\n## Not a heading\n```\n\n## Methods\n";
    expect(pageSections(page).map(({ heading }) => heading)).toEqual(["Introduction", "Methods"]);
    expect(pageSections(page)[0].text).toContain("### Background");
    expect(pageSections(page)[0].text).toContain("## Not a heading");
  });
});

describe("M58 where a part goes by default", () => {
  const sections = pageSections("## Introduction\n\n## Methods\n\n## Results\n\n## Discussion\n");
  it("matches a heading by name, ignoring case, numbering and a final colon", () => {
    expect(defaultTarget("Methods", sections)).toEqual(section(1));
    expect(defaultTarget("2. RESULTS:", sections)).toEqual(section(2));
    expect(defaultTarget("Discussion", sections)).toEqual(section(3));
  });
  it("puts a heading about the owner's study in the section of the same kind", () => {
    expect(defaultTarget("Materials and methods", sections)).toEqual(section(1));
    expect(defaultTarget("Study population", sections)).toEqual(section(1));
    expect(defaultTarget("Statistical analysis", sections)).toEqual(section(1));
  });
  it("keeps a heading it does not know with the owner's study when the part before it went there, so its text is not checked as literature", () => {
    expect(defaultTargets(["Methods", "Results", "Tables", "Figure legends"], sections)).toEqual([section(1), section(2), section(2), section(2)]);
    expect(defaultTargets(["Introduction", "Tables"], sections)).toEqual([section(0), { to: "new" }]);
    expect(defaultTargets([null, "Tables", "Methods"], sections)).toEqual([{ to: "skip" }, { to: "new" }, section(1)]);
  });

  it("makes any other heading a new section, and leaves out text before the first heading", () => {
    expect(defaultTarget("Tables", sections)).toEqual({ to: "new" });
    expect(defaultTarget("Abstract", sections)).toEqual({ to: "new" });
    expect(defaultTarget(null, sections)).toEqual({ to: "skip" });
  });
});

describe("M58 putting the parts in the page", () => {
  const page = "## Introduction\n\nRisk rises with age [@jones2020].\n\n## Methods\n\nAn old method.\n\n## Results\n\n## Discussion\n\nOur view.\n";

  it("replaces the text under the chosen headings and leaves every other section byte for byte", () => {
    const next = applyWordParts(page, [
      part("Methods", "We enrolled volunteers.\n\n### Statistical analysis\n\nAverages were 45 (12).", section(1)),
      part("Results", "The outcome rose.", section(2)),
    ], "replace");
    expect(next).toBe(
      "## Introduction\n\nRisk rises with age [@jones2020].\n\n"
      + "## Methods\n\nWe enrolled volunteers.\n\n### Statistical analysis\n\nAverages were 45 (12).\n\n"
      + "## Results\n\nThe outcome rose.\n\n"
      + "## Discussion\n\nOur view.\n",
    );
    expect(next).not.toContain("An old method.");
  });

  it("adds below the text already there, before the next section", () => {
    const next = applyWordParts(page, [part("Methods", "We enrolled volunteers.", section(1))], "below");
    expect(next).toContain("## Methods\n\nAn old method.\n\nWe enrolled volunteers.\n\n## Results");
    expect(next.startsWith("## Introduction\n\nRisk rises with age [@jones2020].\n\n## Methods")).toBe(true);
    expect(next.endsWith("## Discussion\n\nOur view.\n")).toBe(true);
  });

  it("keeps a part's own heading as a subheading when it goes into a section of another name, and moves its subheadings down", () => {
    const next = applyWordParts(template, [
      part("Methods", "We enrolled volunteers.", section(1)),
      part("Statistical analysis", "Cox models.\n\n### Sensitivity\n\nTwo checks.", section(1)),
    ], "replace");
    expect(next).toContain("## Methods\n\nWe enrolled volunteers.\n\n### Statistical analysis\n\nCox models.\n\n#### Sensitivity\n\nTwo checks.\n\n## Results");
  });

  it("puts parts that go to the same section there in file order, and chooses a section by its place when two share a name", () => {
    const twice = "## Methods\n\n## Results\n\n## Methods\n";
    const next = applyWordParts(twice, [part("Methods", "First.", section(2)), part("Methods", "Second.", section(2))], "replace");
    expect(next).toBe("## Methods\n\n## Results\n\n## Methods\n\nFirst.\n\nSecond.\n");
  });

  it("places a new section after the section the part before it went to, else before the next one, else at the end", () => {
    const after = applyWordParts(template, [
      part("Results", "The outcome rose.", section(2)),
      part("Tables", "Table text.", { to: "new" }),
    ], "replace");
    expect(after).toContain("## Results\n\nThe outcome rose.\n\n## Tables\n\nTable text.\n\n## Discussion");

    const before = applyWordParts(template, [
      part("Abstract", "In short.", { to: "new" }),
      part("Methods", "We enrolled volunteers.", section(1)),
    ], "replace");
    expect(before).toContain("## Introduction\n\n## Abstract\n\nIn short.\n\n## Methods\n\nWe enrolled volunteers.");

    const end = applyWordParts(template, [part("Tables", "Table text.", { to: "new" })], "replace");
    expect(end).toBe(template + "\n## Tables\n\nTable text.\n");
  });

  it("leaves out skipped parts and keeps text before the first heading", () => {
    const next = applyWordParts("A note above.\n\n" + template, [
      part(null, "Title page text.", { to: "skip" }),
      part("Methods", "We enrolled volunteers.", section(1)),
    ], "replace");
    expect(next.startsWith("A note above.\n\n## Introduction")).toBe(true);
    expect(next).not.toContain("Title page text.");
  });

  it("writes a heading that looks like a citation or a link as plain text", () => {
    const next = applyWordParts(template, [part("Data [@x] notes", "Text.", { to: "new" })], "replace");
    expect(next).toContain("## Data \\[\\@x\\] notes");
  });

  it("changes nothing when every part is left out", () => {
    expect(applyWordParts(page, [part("Methods", "Text.", { to: "skip" })], "replace")).toBe(page);
  });
});
