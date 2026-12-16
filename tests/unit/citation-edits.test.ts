import { describe, expect, it } from "vitest";
import { citationLabels, citeAt, removeFromCitation, shownRange, type TextChange } from "../../src/client/citationEdits";
import { citationSpans } from "../../src/client/manuscriptMarks";
import { citationClusters } from "../../src/shared/citations";

const apply = (text: string, change: TextChange | null) =>
  change ? text.slice(0, change.from) + change.insert + text.slice(change.to) : text;

/** Cite `key` where "|" stands in the text; the result with "|" where the cursor ends. */
function cite(marked: string, key: string) {
  const at = marked.indexOf("|");
  const text = marked.replace("|", "");
  const { change, cursor } = citeAt(text, at, key);
  const after = apply(text, change);
  return after.slice(0, cursor) + "|" + after.slice(cursor);
}

describe("citing from the picker", () => {
  it("puts the citation before the sentence's closing punctuation, with one space before it", () => {
    expect(cite("Risk rose.|", "a")).toBe("Risk rose [@a].|");
    expect(cite("Risk rose|.", "a")).toBe("Risk rose [@a]|.");
    expect(cite("Risk rose, then fell.|", "a")).toBe("Risk rose, then fell [@a].|");
    expect(cite("Risk rose,| then fell.", "a")).toBe("Risk rose [@a],| then fell.");
    expect(cite("Risk rose |", "a")).toBe("Risk rose [@a]|");
    expect(cite("Risk rose|", "a")).toBe("Risk rose [@a]|");
    expect(cite("|", "a")).toBe("[@a]|");
  });

  it("works in the middle of a line and of a paragraph", () => {
    expect(cite("First claim.| Second claim.\n\nNext.", "a")).toBe("First claim [@a].| Second claim.\n\nNext.");
    // Inside a word it cites the end of the word.
    expect(cite("Ri|sk rose.", "a")).toBe("Risk [@a]| rose.");
  });

  it("joins a citation next to the cursor, without repeating a key and keeping page numbers", () => {
    expect(cite("Risk rose [@a].|", "b")).toBe("Risk rose [@a; @b].|");
    expect(cite("Risk rose [@a]|.", "b")).toBe("Risk rose [@a; @b]|.");
    expect(cite("Risk rose [see @a, p. 3].|", "b")).toBe("Risk rose [see @a, p. 3; @b].|");
    expect(cite("Risk rose |[@a].", "b")).toBe("Risk rose |[@a; @b].");
    // A key already in the group is not added twice, and nothing changes.
    expect(cite("Risk rose [@a; @b].|", "a")).toBe("Risk rose [@a; @b].|");
    // A bare key next to the cursor becomes a group.
    expect(cite("As @a| showed", "b")).toBe("As [@a; @b]| showed");
  });

  it("joins the citation the cursor sits inside, never nesting a second bracket in it", () => {
    // With "Show citation keys" on, the cursor can be anywhere in a citation's text.
    expect(cite("Risk rose [|@alpha].", "beta")).toBe("Risk rose [@alpha; @beta]|.");
    expect(cite("Risk rose [@al|pha].", "beta")).toBe("Risk rose [@alpha; @beta]|.");
    expect(cite("Risk rose [@alpha|].", "beta")).toBe("Risk rose [@alpha; @beta]|.");
    expect(cite("Risk rose [s|ee @alpha, p. 3].", "beta")).toBe("Risk rose [see @alpha, p. 3; @beta]|.");
    expect(cite("Risk rose [@alpha; @be|ta].", "beta")).toBe("Risk rose [@alpha; @be|ta].");
    // A bare key the cursor is inside becomes a group.
    expect(cite("As @|alpha showed", "beta")).toBe("As [@alpha; @beta]| showed");
  });

  it("does not join a citation further away in the sentence", () => {
    expect(cite("Risk [@a] rose.|", "b")).toBe("Risk [@a] rose [@b].|");
  });
});

describe("removing from a citation", () => {
  const spanOf = (text: string) => citationSpans(text)[0];

  it("removes one key and keeps the others with their page numbers", () => {
    const text = "Risk rose [see @a, p. 3; @b; @c].";
    expect(apply(text, removeFromCitation(text, spanOf(text), "b"))).toBe("Risk rose [see @a, p. 3; @c].");
    expect(apply(text, removeFromCitation(text, spanOf(text), "a"))).toBe("Risk rose [@b; @c].");
  });

  it("removes the whole citation and the space before it when its last key goes", () => {
    const text = "Risk rose [@a]. Next.";
    expect(apply(text, removeFromCitation(text, spanOf(text), "a"))).toBe("Risk rose. Next.");
    const bare = "As @a showed.";
    expect(apply(bare, removeFromCitation(bare, spanOf(bare), "a"))).toBe("As showed.");
    const start = "[@a] opens the line.";
    expect(apply(start, removeFromCitation(start, spanOf(start), "a"))).toBe(" opens the line.");
  });
});

describe("numbers in the page", () => {
  const fixture = "First [@c]. Group [@e; @a]. Missing [@z]. Range [@a; @c; @e; @b]. Bare @d.";
  const projectKeys = ["a", "b", "c", "d", "e"];

  it("finds the same citations as the numbering, also around code and lists", () => {
    const code = [
      fixture,
      "",
      "    [@x] is indented code",
      "",
      "- an item [@b]",
      "",
      "      [@y] code inside the item",
      "",
      "Mail a@b.com and `[@w]` and \\@v.",
    ].join("\n");
    for (const text of [fixture, code]) {
      expect(citationSpans(text).map(({ keys }) => keys)).toEqual(citationClusters(text).map(({ keys }) => keys));
    }
  });

  it("labels each citation as Word will, with a question mark for a key without a reference", () => {
    const spans = citationSpans(fixture);
    expect(citationLabels(fixture, spans, projectKeys, "superscript").map(({ label }) => label))
      .toEqual(["1", "2,3", "?", "1–4", "5"]);
    expect(citationLabels(fixture, spans, projectKeys, "parentheses").map(({ label }) => label))
      .toEqual(["(1)", "(2,3)", "(?)", "(1–4)", "(5)"]);
    expect(citationLabels(fixture, spans, projectKeys, "superscript").map(({ unknown }) => unknown))
      .toEqual([[], [], ["z"], [], []]);
    const mixed = "Both [@a; @z].";
    expect(citationLabels(mixed, citationSpans(mixed), projectKeys, "superscript")[0]).toEqual({ label: "1,?", unknown: ["z"] });
  });

  it("citing an earlier paper swaps the numbers", () => {
    const before = "One [@c]. Two [@a].";
    expect(citationLabels(before, citationSpans(before), projectKeys, "superscript").map(({ label }) => label)).toEqual(["1", "2"]);
    const after = cite("Intro.| One [@c]. Two [@a].", "a").replace("|", "");
    expect(after).toBe("Intro [@a]. One [@c]. Two [@a].");
    expect(citationLabels(after, citationSpans(after), projectKeys, "superscript").map(({ label }) => label)).toEqual(["1", "2", "1"]);
  });

  it("draws a citation with the spaces before it, so one Backspace leaves no space behind", () => {
    const text = "Risk rose [@a]. As  @b said.\n[@c] starts a line.";
    expect(citationSpans(text).map((span) => {
      const { from, to } = shownRange(text, span);
      return text.slice(from, to);
    })).toEqual([" [@a]", "  @b", "[@c]"]);
  });
});
