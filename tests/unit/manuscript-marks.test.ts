import { describe, expect, it } from "vitest";
import { citationName, citationSpans, headingMark, leftoverDrafts } from "../../src/client/manuscriptMarks";
import type { OutlineNode } from "../../src/shared/projects";

describe("headings on the page", () => {
  it("finds a heading and the marks to hide, and leaves other lines alone", () => {
    expect(headingMark("## Introduction")).toEqual({ level: 2, marker: 3 });
    expect(headingMark("### Study population")).toEqual({ level: 3, marker: 4 });
    expect(headingMark("##   Methods")).toEqual({ level: 2, marker: 5 });
    expect(headingMark("   ## Indented")).toEqual({ level: 2, marker: 6 });
    expect(headingMark("##")).toEqual({ level: 2, marker: 2 });
    // An escaped mark, a hashtag and seven marks are text.
    expect(headingMark("\\## Not a heading")).toBeNull();
    expect(headingMark("#hashtag")).toBeNull();
    expect(headingMark("####### Seven")).toBeNull();
    expect(headingMark("    ## Code")).toBeNull();
    expect(headingMark("Risk was 1.32 ## per year")).toBeNull();
  });
});

describe("citations on the page", () => {
  it("finds bracketed groups and bare keys with their places", () => {
    const text = "Risk rose [@gamma2021].\nBoth agree [@alpha2020; @gamma2021, p. 4]. As @beta2019 said.";
    const spans = citationSpans(text);
    expect(spans.map(({ from, to, keys, bracketed }) => ({ text: text.slice(from, to), keys, bracketed }))).toEqual([
      { text: "[@gamma2021]", keys: ["gamma2021"], bracketed: true },
      { text: "[@alpha2020; @gamma2021, p. 4]", keys: ["alpha2020", "gamma2021"], bracketed: true },
      { text: "@beta2019", keys: ["beta2019"], bracketed: false },
    ]);
  });

  it("skips e-mail addresses, escaped marks, inline code and fenced code", () => {
    const text = [
      "Write to someone@example.org about \\@notakey and `[@incode]`.",
      "```",
      "[@fenced]",
      "```",
      "Then [@real2020].",
    ].join("\n");
    expect(citationSpans(text).map(({ keys }) => keys)).toEqual([["real2020"]]);
  });

  it("drops the full stop after a bare key, as the numbering does", () => {
    const text = "As shown by @smith2020.";
    const [span] = citationSpans(text);
    expect(text.slice(span.from, span.to)).toBe("@smith2020");
  });
});

describe("names in a citation's label", () => {
  it("shows the first author and year", () => {
    expect(citationName({ citekey: "gamma2021", authors: ["Gamma, Gil"], year: 2021 })).toBe("Gamma 2021");
    expect(citationName({ citekey: "alpha2020", authors: ["Ann Alpha", "Bob Beta"], year: 2020 })).toBe("Alpha and Beta 2020");
    expect(citationName({ citekey: "delta", authors: ["Delta, D", "Eps, E", "Zeta, Z"], year: null })).toBe("Delta et al. n.d.");
    expect(citationName({ citekey: "noauthor2019", authors: [], year: 2019 })).toBe("@noauthor2019 2019");
  });
});

describe("unsaved text from the old outline", () => {
  const node = (id: string, title: string, draftMd: string, parentId: string | null = "01JZZZZZZZZZZZZZZZZZZZZZZS", position = 0): OutlineNode => ({
    id, parentId, title, position, draftMd, draftInstructions: null, issues: [], noteIds: [], version: 1,
  });
  const nodes = [
    node("01JZZZZZZZZZZZZZZZZZZZZZZS", "Introduction", "", null),
    node("01JZZZZZZZZZZZZZZZZZZZZZZB", "Second", "Saved text", undefined, 1),
    node("01JZZZZZZZZZZZZZZZZZZZZZZA", "First", "Saved text", undefined, 0),
  ];

  it("lists text that differs from what was saved, in outline order, and nothing else", () => {
    expect(leftoverDrafts({
      "01JZZZZZZZZZZZZZZZZZZZZZZB": "Typed in the second point",
      "01JZZZZZZZZZZZZZZZZZZZZZZA": "Typed in the first point",
      "01JZZZZZZZZZZZZZZZZZZZZZZS": "Saved text",
    }, nodes)).toEqual([
      { nodeId: "01JZZZZZZZZZZZZZZZZZZZZZZS", title: "Introduction", text: "Saved text" },
      { nodeId: "01JZZZZZZZZZZZZZZZZZZZZZZA", title: "First", text: "Typed in the first point" },
      { nodeId: "01JZZZZZZZZZZZZZZZZZZZZZZB", title: "Second", text: "Typed in the second point" },
    ]);
  });

  it("leaves out text equal to the saved draft, blank text, and points that no longer exist except as untitled", () => {
    expect(leftoverDrafts(null, nodes)).toEqual([]);
    expect(leftoverDrafts({ "01JZZZZZZZZZZZZZZZZZZZZZZA": "Saved text", "01JZZZZZZZZZZZZZZZZZZZZZZB": "  " }, nodes)).toEqual([]);
    expect(leftoverDrafts({ "01JZZZZZZZZZZZZZZZZZZZZZZX": "From a deleted point" }, nodes)).toEqual([
      { nodeId: "01JZZZZZZZZZZZZZZZZZZZZZZX", title: "A deleted point", text: "From a deleted point" },
    ]);
  });
});
