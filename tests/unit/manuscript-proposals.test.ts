import { EditorState } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import { createDraftOffers, defaultSection } from "../../src/client/draftRequests";
import {
  addProposal, citeInProposal, keepChange, proposalsField, sectionAt, sectionEnd, type Proposal,
} from "../../src/client/manuscriptProposals";

const page = "## Introduction\n\nRisk rose [@a].\n\n## Methods\n\n## Discussion\n\nOne. Two.\n";

describe("where Claude's paragraph goes", () => {
  it("names the section the cursor is in, and none before the first heading", () => {
    expect(sectionAt("Preface.\n" + page, 3)).toBeNull();
    expect(sectionAt(page, page.indexOf("Risk"))).toBe("Introduction");
    expect(sectionAt(page, page.indexOf("## Methods") + 4)).toBe("Methods");
    expect(sectionAt(page, page.length)).toBe("Discussion");
    // A third-level heading belongs to the section above it.
    expect(sectionAt("## Results\n\n### Primary\n\nText.", 25)).toBe("Results");
  });

  it("puts it after the last text of the chosen section, after an empty section's heading, or at the end of the page", () => {
    expect(sectionEnd(page, "Introduction")).toBe(page.indexOf("[@a].") + 5);
    expect(sectionEnd(page, "Methods")).toBe(page.indexOf("## Methods") + "## Methods".length);
    expect(sectionEnd(page, "Discussion")).toBe(page.indexOf("Two.") + 4);
    expect(sectionEnd(page, "discussion")).toBe(page.indexOf("Two.") + 4);
    expect(sectionEnd(page, "Results")).toBe(page.trimEnd().length);
    expect(sectionEnd(page, null)).toBe(page.trimEnd().length);
    // A heading the fold escaped ("Aims \@x") still matches its plain name.
    expect(sectionEnd("## Aims \\@x\n\nText.\n", "Aims @x")).toBe("## Aims \\@x\n\nText.".length);
  });

  it("keeps a paragraph as its own paragraph", () => {
    expect(keepChange(page, sectionEnd(page, "Methods"), "New text [@a].")).toEqual({ from: page.indexOf("## Methods") + 10, insert: "\n\nNew text [@a]." });
    expect(keepChange("", 0, "New text.")).toEqual({ from: 0, insert: "New text." });
    // A heading or text on the very next line stays apart from it, so Word still sees the heading.
    expect(keepChange("Old.\n## Methods\n", 4, "New.")).toEqual({ from: 4, insert: "\n\nNew.\n" });
    expect(keepChange("Old.\n\n## Methods\n", 4, "New.")).toEqual({ from: 4, insert: "\n\nNew." });
    expect(keepChange("## Methods\n", 0, "New.")).toEqual({ from: 0, insert: "New.\n\n" });
  });

  it("chooses the note's section by default, then Introduction, then the first", () => {
    expect(defaultSection(["Introduction", "Methods", "Discussion"], "discussion")).toBe("Discussion");
    expect(defaultSection(["Background", "Introduction"], null)).toBe("Introduction");
    expect(defaultSection(["Background", "Aims"], "results")).toBe("Background");
    expect(defaultSection([], "results")).toBeNull();
  });
});

describe("citing from a proposal", () => {
  it("cites before the sentence's closing punctuation, and only in the proposal", () => {
    const text = "Risk rose [@a]. An uncited claim followed.";
    const start = text.indexOf("An");
    expect(citeInProposal(text, { start, end: text.length }, "b")).toBe("Risk rose [@a]. An uncited claim followed [@b].");
    expect(citeInProposal("No stop here", { start: 0, end: 12 }, "b")).toBe("No stop here [@b]");
    expect(citeInProposal("Quoted “claim.” Next.", { start: 0, end: 15 }, "b")).toBe("Quoted “claim [@b].” Next.");
  });
});

describe("a proposal on the page", () => {
  const proposal = (from: number): Proposal => ({
    id: "p1", kind: "draft", status: "ready", from, to: from, original: "", section: "Introduction", text: "Claude's paragraph [@a].",
    issues: [], sources: [], attempt: 1,
  });

  it("follows edits made before it, stays after text typed where it waits, and is never part of the text", () => {
    let state = EditorState.create({ doc: page, extensions: [proposalsField] });
    const at = sectionEnd(page, "Introduction");
    state = state.update({ effects: addProposal.of(proposal(at)) }).state;
    expect(state.doc.toString()).toBe(page);
    state = state.update({ changes: { from: 0, insert: "Title line.\n" } }).state;
    expect(state.field(proposalsField)[0].from).toBe(at + 12);
    // Text typed where the paragraph waits goes before it.
    state = state.update({ changes: { from: at + 12, insert: " More." } }).state;
    expect(state.field(proposalsField)[0].from).toBe(at + 18);
    expect(state.doc.toString()).not.toContain("Claude's paragraph");
  });

  it("goes when the whole page is replaced, as Restore and Reload do", () => {
    let state = EditorState.create({ doc: page, extensions: [proposalsField] });
    state = state.update({ effects: addProposal.of(proposal(sectionEnd(page, "Introduction"))) }).state;
    state = state.update({ changes: { from: 0, to: state.doc.length, insert: "## Introduction\n\nRestored.\n" }, userEvent: "input.replace" }).state;
    expect(state.field(proposalsField)).toEqual([]);
  });

  it("keeps the selected range of a revision, and notices when its text changed", () => {
    let state = EditorState.create({ doc: page, extensions: [proposalsField] });
    const from = page.indexOf("Risk");
    const to = from + "Risk rose [@a].".length;
    state = state.update({ effects: addProposal.of({ ...proposal(from), kind: "revise", to, original: "Risk rose [@a]." }) }).state;
    state = state.update({ changes: { from: 0, insert: "X" } }).state;
    const moved = state.field(proposalsField)[0];
    expect(state.sliceDoc(moved.from, moved.to)).toBe("Risk rose [@a].");
    state = state.update({ changes: { from: moved.from, to: moved.from + 4, insert: "Danger" } }).state;
    const changed = state.field(proposalsField)[0];
    expect(state.sliceDoc(changed.from, changed.to)).not.toBe(changed.original);
    // The block learns of it, so Replace turns off.
    expect(changed.stale).toBe(true);
    expect(moved.stale).toBeFalsy();
  });

  it("is not changed by a letter typed and undone that the browser reports as a change of the rest of the line", () => {
    const doc = "## Results\n\nThe HR was 1.32.\n\n## Discussion\n";
    const from = doc.indexOf("The");
    const original = "The HR was 1.32.";
    let state = EditorState.create({ doc, extensions: [proposalsField] });
    state = state.update({ effects: addProposal.of({ ...proposal(from), kind: "revise", to: from + original.length, original }) }).state;
    // As Chrome reported it: the rest of the line with "X", then the rest of the line with its line break back.
    state = state.update({ changes: { from: from + 1, to: from + original.length, insert: "Xhe HR was 1.32." } }).state;
    expect(state.field(proposalsField)[0].stale).toBe(true);
    state = state.update({ changes: { from: from + 1, to: from + original.length + 2, insert: "he HR was 1.32.\n" } }).state;
    expect(state.doc.toString()).toBe(doc);
    const back = state.field(proposalsField)[0];
    expect(back.stale).toBe(false);
    expect(state.sliceDoc(back.from, back.to)).toBe(original);
  });
});

describe("asking once per note", () => {
  it("remembers the notes already offered, and survives a broken store", () => {
    const store = new Map<string, string>();
    const offers = createDraftOffers({ getItem: (key) => store.get(key) ?? null, setItem: (key, value) => { store.set(key, value); } });
    expect(offers.offered("n1")).toBe(false);
    offers.remember("n1");
    expect(offers.offered("n1")).toBe(true);
    expect(createDraftOffers({ getItem: (key) => store.get(key) ?? null, setItem: () => undefined }).offered("n1")).toBe(true);
    const broken = createDraftOffers({ getItem: () => "not json", setItem: () => { throw new Error("full"); } });
    expect(broken.offered("n1")).toBe(false);
    expect(() => broken.remember("n1")).not.toThrow();
  });
});
