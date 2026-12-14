import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NoteDraft } from "../../src/client/noteDrafts";
import { createNoteEdits } from "../../src/client/noteEdits";
import type { NoteEdit } from "../../src/client/noteEdits";
import type { Note } from "../../src/shared/library";

const note: Note = {
  id: "01JZZZZZZZZZZZZZZZZZZZZZZZ", paperId: "01JZZZZZZZZZZZZZZZZZZZZZZP", highlightId: null, pageNumber: null,
  bodyMd: "Old", noteType: "paper", sectionHint: null, aiWritten: false, tags: [],
};

const paper = note.paperId;
type Drafts = Record<string, Record<string, NoteDraft>>;

function setUp(stored: Drafts = {}) {
  const sent: { body: string; fresh: boolean }[] = [];
  const answers: { resolve: () => void; reject: (error: Error) => void }[] = [];
  const saved: string[] = [];
  let drafts = stored;
  const edits = createNoteEdits({
    wait: 700,
    send: ({ note: wanted, fresh }: NoteEdit) => {
      sent.push({ body: wanted.bodyMd, fresh });
      return new Promise<Note>((resolve, reject) => { answers.push({ resolve: () => resolve(wanted), reject }); });
    },
    saved: (result) => { saved.push(result.bodyMd); },
    readDrafts: (paperId) => drafts[paperId ?? "none"] ?? {},
    writeDraft: (paperId, id, draft) => {
      const own = { ...drafts[paperId ?? "none"] };
      if (draft) own[id] = draft;
      else delete own[id];
      drafts = { ...drafts, [paperId ?? "none"]: own };
    },
  });
  const answer = async (index: number, error?: Error) => {
    if (error) answers[index].reject(error);
    else answers[index].resolve();
    await vi.advanceTimersByTimeAsync(0);
  };
  return { edits, sent, saved, answer, all: () => drafts, drafts: () => drafts[paper ?? "none"] ?? {} };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe("note edits", () => {
  it("waits for a pause, sends one request at a time, and ends with the newest text", async () => {
    const { edits, sent, saved, answer, drafts } = setUp();
    edits.change(note, { bodyMd: "a" });
    await vi.advanceTimersByTimeAsync(500);
    edits.change(note, { bodyMd: "ab" });
    await vi.advanceTimersByTimeAsync(500);
    expect(sent).toEqual([]);
    expect(drafts()[note.id].body).toBe("ab");
    await vi.advanceTimersByTimeAsync(200);
    expect(sent).toEqual([{ body: "ab", fresh: false }]);

    edits.change(note, { bodyMd: "abc" });
    void edits.save(note.id);
    edits.change(note, { tags: ["x"] });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sent).toHaveLength(1);
    await answer(0);
    expect(sent[1]).toEqual({ body: "abc", fresh: false });
    await answer(1);
    expect(saved).toEqual(["ab", "abc"]);
    expect(edits.current()).toEqual({});
    expect(drafts()).toEqual({});
  });

  it("creates a new note once and changes it afterwards", async () => {
    const { edits, sent, answer } = setUp();
    edits.change({ ...note, bodyMd: "" }, { tags: ["x"] }, true);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sent).toEqual([]);
    edits.change(note, { bodyMd: "Now" });
    void edits.save(note.id);
    edits.change(note, { bodyMd: "Now more" });
    await answer(0);
    expect(sent).toEqual([{ body: "Now", fresh: true }, { body: "Now more", fresh: false }]);
  });

  it("keeps the text after a failure and sends it again on request", async () => {
    const { edits, sent, answer, drafts } = setUp();
    edits.change(note, { bodyMd: "Precious" });
    void edits.save(note.id);
    await answer(0, new Error("Could not contact Reader."));
    expect(edits.current()[note.id]).toMatchObject({ state: "failed", error: "Could not contact Reader.", note: { bodyMd: "Precious" } });
    expect(drafts()[note.id].body).toBe("Precious");
    void edits.save(note.id);
    await answer(1);
    expect(sent).toHaveLength(2);
    expect(edits.current()).toEqual({});
  });

  it("never sends an empty text, and waits for a running save before it discards", async () => {
    const { edits, sent, answer } = setUp();
    edits.change(note, { bodyMd: "Text" });
    void edits.save(note.id);
    edits.change(note, { bodyMd: "  " });
    await answer(0);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sent).toHaveLength(1);
    edits.change(note, { bodyMd: "More" });
    void edits.save(note.id);
    let discarded = false;
    void edits.discard(note.id).then(() => { discarded = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(discarded).toBe(false);
    await answer(1);
    expect(discarded).toBe(true);
    expect(edits.current()).toEqual({});
  });

  it("sends its own unsaved text on the next visit, but asks about text from another editor", async () => {
    const first = setUp();
    first.edits.change(note, { bodyMd: "Cut off" });
    const left = first.all();
    const manual = { body: "Typed long ago", tags: "a, b", noteType: "question" as const, sectionHint: "results" as const, changedAt: 1 };
    const next = setUp({ [paper!]: { ...left[paper!], new: manual } });
    next.edits.load(paper, [note]);
    await vi.advanceTimersByTimeAsync(0);
    expect(next.sent).toEqual([{ body: "Cut off", fresh: false }]);
    await next.answer(0);
    const [found] = Object.values(next.edits.current());
    expect(found).toMatchObject({ state: "found", fresh: true, note: { bodyMd: "Typed long ago", tags: ["a", "b"], noteType: "question", sectionHint: "results", highlightId: null } });
    // Loading again does not ask twice.
    next.edits.load(paper, [note]);
    expect(Object.keys(next.edits.current())).toEqual([found.note.id]);
    void next.edits.save(found.note.id);
    expect(next.sent).toHaveLength(1);
    next.edits.keep(found.note.id);
    await vi.advanceTimersByTimeAsync(0);
    expect(next.sent[1]).toEqual({ body: "Typed long ago", fresh: true });
    expect(Object.keys(next.drafts())).toEqual([found.note.id]);
    await next.answer(1);
    expect(next.drafts()).toEqual({});
  });

  it("keeps the unsaved notes of several papers apart, also without a paper", async () => {
    const other = "01JZZZZZZZZZZZZZZZZZZZZZZQ";
    const draft = (body: string): NoteDraft => ({ body, tags: "", noteType: "paper", sectionHint: "", changedAt: 1 });
    const { edits, sent, answer, all } = setUp({ [paper!]: { new: draft("In the first") }, [other]: { new: draft("In the other") }, none: { new: draft("Without a paper") } });
    for (const place of [paper, other, null]) edits.load(place, []);
    const found = Object.values(edits.current());
    expect(found.map((edit) => [edit.note.paperId, edit.note.bodyMd])).toEqual([[paper, "In the first"], [other, "In the other"], [null, "Without a paper"]]);
    edits.keep(found[2].note.id);
    expect(sent).toEqual([{ body: "Without a paper", fresh: true }]);
    await answer(0);
    await edits.discard(found[1].note.id);
    expect(all()).toEqual({ [paper!]: { new: draft("In the first") }, [other]: {}, none: {} });

    // Opening one paper leaves a failed edit in another alone.
    edits.change({ ...note, id: "01JZZZZZZZZZZZZZZZZZZZZZZR", paperId: other }, { bodyMd: "Failed" });
    void edits.save("01JZZZZZZZZZZZZZZZZZZZZZZR");
    await answer(1, new Error("No answer"));
    edits.load(paper, []);
    expect(edits.current()["01JZZZZZZZZZZZZZZZZZZZZZZR"]).toMatchObject({ state: "failed" });
  });

  it("keeps the draft with the paper that was chosen for the note", async () => {
    const { edits, answer, all } = setUp();
    const loose = { ...note, paperId: null };
    edits.change(loose, { bodyMd: "An idea" }, true);
    expect(Object.keys(all().none)).toEqual([note.id]);
    void edits.save(note.id);
    edits.change(loose, { paperId: paper });
    expect(all().none).toEqual({});
    expect(all()[paper!][note.id].auto?.paperId).toBe(paper);
    await answer(0);
    await answer(1);
    expect(all()).toEqual({ none: {}, [paper!]: {} });
  });

  it("knows which notes the server has", async () => {
    const { edits, answer } = setUp();
    edits.change(note, { bodyMd: "a" }, true);
    expect(edits.wasSaved(note.id)).toBe(false);
    void edits.save(note.id);
    edits.change(note, { bodyMd: "" });
    await answer(0);
    expect(edits.wasSaved(note.id)).toBe(true);
  });
});
