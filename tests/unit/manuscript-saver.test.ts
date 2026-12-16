import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createManuscriptSaver, type LocalCopy, type SaveAnswer } from "../../src/client/manuscriptSaver";
import type { Manuscript } from "../../src/shared/projects";

const page = (markdown: string, version: number): Manuscript => ({ markdown, version, issues: [], studySentences: [], ownTextAi: false });

interface Sent { markdown: string; expectedVersion: number; snapshot?: string }

/** A fake server: each save waits until the test answers it, so the test controls when a save returns. */
function setUp(start = page("## Introduction\n", 1), stored: LocalCopy | null = null) {
  let server = start;
  let local = stored;
  const sent: Sent[] = [];
  const answers: ((answer?: SaveAnswer) => void)[] = [];
  const saver = createManuscriptSaver({
    manuscript: start,
    wait: 1200,
    send: (body) => {
      sent.push(body);
      return new Promise<SaveAnswer>((resolve) => {
        answers.push((answer) => {
          if (answer) return resolve(answer);
          if (body.expectedVersion !== server.version) return resolve({ ok: false, status: 409, error: "Changed elsewhere." });
          if (body.markdown !== server.markdown) server = page(body.markdown, server.version + 1);
          resolve({ ok: true, manuscript: server });
        });
      });
    },
    load: () => Promise.resolve(server),
    local: { read: () => local, write: (copy) => { local = copy; } },
  });
  const answer = async (index: number, value?: SaveAnswer) => {
    answers[index](value);
    await vi.advanceTimersByTimeAsync(0);
  };
  return {
    saver, sent, answer,
    server: () => server,
    setServer: (value: Manuscript) => { server = value; },
    local: () => local,
  };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe("the manuscript saves itself", () => {
  it("waits 1.2 seconds after the last change, sends one save, and forgets the local copy once it is saved", async () => {
    const { saver, sent, answer, local, server } = setUp();
    saver.change("## Introduction\n\nA");
    await vi.advanceTimersByTimeAsync(800);
    saver.change("## Introduction\n\nAb");
    expect(local()).toEqual({ markdown: "## Introduction\n\nAb", baseVersion: 1 });
    await vi.advanceTimersByTimeAsync(1100);
    expect(sent).toEqual([]);
    expect(saver.state().status).toBe("waiting");
    await vi.advanceTimersByTimeAsync(100);
    expect(sent).toEqual([{ markdown: "## Introduction\n\nAb", expectedVersion: 1 }]);
    expect(saver.state().status).toBe("saving");
    await answer(0);
    expect(server().version).toBe(2);
    expect(saver.state()).toMatchObject({ status: "saved", text: "## Introduction\n\nAb", manuscript: { version: 2 } });
    expect(local()).toBeNull();
  });

  it("keeps text typed while a save is under way, and sends it next on the version that save returned", async () => {
    const { saver, sent, answer, local, server } = setUp();
    saver.change("## Introduction\n\nFirst");
    await vi.advanceTimersByTimeAsync(1200);
    expect(sent).toHaveLength(1);
    // The owner keeps typing before the server answers.
    saver.change("## Introduction\n\nFirst and second");
    await answer(0);
    // The answer for the older text neither replaces the newer text nor drops its local copy.
    expect(saver.state().text).toBe("## Introduction\n\nFirst and second");
    expect(local()).toEqual({ markdown: "## Introduction\n\nFirst and second", baseVersion: 2 });
    await vi.advanceTimersByTimeAsync(1200);
    expect(sent[1]).toEqual({ markdown: "## Introduction\n\nFirst and second", expectedVersion: 2 });
    await answer(1);
    expect(server()).toMatchObject({ markdown: "## Introduction\n\nFirst and second", version: 3 });
    expect(saver.state().status).toBe("saved");
    expect(local()).toBeNull();
  });

  it("sends one save at a time: saving now while a save is under way waits for it, then saves the rest", async () => {
    const { saver, sent, answer, server } = setUp();
    saver.change("one");
    await vi.advanceTimersByTimeAsync(1200);
    saver.change("one two");
    let done: boolean | undefined;
    void saver.flush().then((result) => { done = result; });
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toHaveLength(1);
    await answer(0);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual({ markdown: "one two", expectedVersion: 2 });
    expect(done).toBeUndefined();
    await answer(1);
    expect(done).toBe(true);
    expect(server()).toMatchObject({ markdown: "one two", version: 3 });
  });

  it("stops saving when the page was changed elsewhere, then reloads or keeps the owner's text with a copy of the other", async () => {
    const { saver, sent, answer, local, setServer, server } = setUp();
    setServer(page("## Introduction\n\nFrom another window", 2));
    saver.change("## Introduction\n\nMine");
    await vi.advanceTimersByTimeAsync(1200);
    await answer(0);
    expect(saver.state().status).toBe("conflict");
    // Typing goes on and stays in this browser, but nothing more is sent until the owner chooses.
    saver.change("## Introduction\n\nMine, longer");
    await vi.advanceTimersByTimeAsync(5000);
    expect(sent).toHaveLength(1);
    expect(local()).toEqual({ markdown: "## Introduction\n\nMine, longer", baseVersion: 1 });

    let kept: boolean | undefined;
    void saver.keepMine().then((result) => { kept = result; });
    await vi.advanceTimersByTimeAsync(0);
    expect(sent[1]).toEqual({ markdown: "## Introduction\n\nMine, longer", expectedVersion: 2, snapshot: "before-replace" });
    await answer(1);
    expect(kept).toBe(true);
    expect(server()).toMatchObject({ markdown: "## Introduction\n\nMine, longer", version: 3 });
    expect(local()).toBeNull();

    // Reload takes the saved page and forgets the local text.
    setServer(page("## Introduction\n\nNewer elsewhere", 4));
    saver.change("## Introduction\n\nStale");
    await vi.advanceTimersByTimeAsync(1200);
    await answer(2);
    expect(saver.state().status).toBe("conflict");
    expect(await saver.reload()).toBe("## Introduction\n\nNewer elsewhere");
    expect(saver.state()).toMatchObject({ status: "saved", text: "## Introduction\n\nNewer elsewhere", manuscript: { version: 4 } });
    expect(local()).toBeNull();
  });

  it("takes a save whose answer was lost as saved, instead of calling it a change made elsewhere", async () => {
    const { saver, sent, answer, setServer } = setUp();
    saver.change("Saved, but the answer was lost");
    await vi.advanceTimersByTimeAsync(1200);
    setServer(page("Saved, but the answer was lost", 2));
    await answer(0, { ok: false, status: 0, error: "Could not contact Reader." });
    expect(saver.state()).toMatchObject({ status: "failed", error: "Could not contact Reader." });
    void saver.flush();
    await vi.advanceTimersByTimeAsync(0);
    expect(sent[1]).toMatchObject({ expectedVersion: 1 });
    await answer(1);
    expect(saver.state()).toMatchObject({ status: "saved", manuscript: { version: 2 } });
  });

  it("keeps the text after a failed save and tries again on the next change", async () => {
    const { saver, sent, answer, local } = setUp();
    saver.change("Draft");
    await vi.advanceTimersByTimeAsync(1200);
    await answer(0, { ok: false, status: 500, error: "Reader could not complete the request." });
    expect(saver.state()).toMatchObject({ status: "failed", text: "Draft" });
    expect(local()).toEqual({ markdown: "Draft", baseVersion: 1 });
    saver.change("Draft.");
    await vi.advanceTimersByTimeAsync(1200);
    expect(sent[1]).toEqual({ markdown: "Draft.", expectedVersion: 1 });
    await answer(1);
    expect(saver.state().status).toBe("saved");
  });

  it("returning to the original text needs no save", async () => {
    const { saver, sent, local } = setUp();
    saver.change("## Introduction\n\nx");
    saver.change("## Introduction\n");
    await vi.advanceTimersByTimeAsync(5000);
    expect(sent).toEqual([]);
    expect(saver.state().status).toBe("saved");
    expect(local()).toBeNull();
  });

  it("takes up unsaved text from an earlier visit: saves it when the page is unchanged, asks when it changed elsewhere", async () => {
    const same = setUp(page("## Introduction\n", 4), { markdown: "## Introduction\n\nTyped before closing", baseVersion: 4 });
    expect(same.saver.state()).toMatchObject({ status: "waiting", text: "## Introduction\n\nTyped before closing" });
    await vi.advanceTimersByTimeAsync(1200);
    expect(same.sent).toEqual([{ markdown: "## Introduction\n\nTyped before closing", expectedVersion: 4 }]);

    const moved = setUp(page("## Introduction\n\nSaved elsewhere", 6), { markdown: "## Introduction\n\nTyped before closing", baseVersion: 4 });
    expect(moved.saver.state()).toMatchObject({ status: "conflict", text: "## Introduction\n\nTyped before closing" });
    await vi.advanceTimersByTimeAsync(5000);
    expect(moved.sent).toEqual([]);

    const equal = setUp(page("## Introduction\n\nSame", 6), { markdown: "## Introduction\n\nSame", baseVersion: 5 });
    expect(equal.saver.state()).toMatchObject({ status: "saved", text: "## Introduction\n\nSame" });
    expect(equal.local()).toBeNull();
  });

  it("adopts a restored page as the saved text", async () => {
    const { saver, sent, local } = setUp();
    saver.change("Before restore");
    saver.adopt(page("## Restored\n", 7));
    expect(saver.state()).toMatchObject({ status: "saved", text: "## Restored\n", manuscript: { version: 7 } });
    expect(local()).toBeNull();
    await vi.advanceTimersByTimeAsync(5000);
    expect(sent).toEqual([]);
  });
});

describe("M56 fresh checks", () => {
  const hash = "a".repeat(64);
  const issue = {
    code: "missing-citation" as const, text: "Risk rose.", message: "This sentence needs a citation.", start: 17, end: 27,
    hash, sentenceHash: "b".repeat(64), section: "Introduction", about: "papers" as const, dismissed: true,
  };

  it("takes fresh checks for the saved version and leaves text typed since alone", async () => {
    const start = page("## Introduction\n\nRisk rose.\n", 1);
    const { saver, sent } = setUp(start);
    saver.change("## Introduction\n\nRisk rose. More");
    saver.refresh({ ...start, issues: [issue] });
    expect(saver.state().manuscript.issues).toEqual([issue]);
    expect(saver.state().text).toBe("## Introduction\n\nRisk rose. More");
    expect(saver.state().status).toBe("waiting");
    await vi.advanceTimersByTimeAsync(1200);
    expect(sent).toEqual([{ markdown: "## Introduction\n\nRisk rose. More", expectedVersion: 1 }]);
  });

  it("ignores checks for another version of the page", () => {
    const { saver } = setUp(page("## Introduction\n\nRisk rose.\n", 3));
    saver.refresh({ ...page("## Introduction\n\nOther.\n", 4), issues: [issue] });
    saver.refresh({ ...page("## Introduction\n\nOlder.\n", 2), issues: [issue] });
    expect(saver.state().manuscript).toEqual(page("## Introduction\n\nRisk rose.\n", 3));
    expect(saver.state().text).toBe("## Introduction\n\nRisk rose.\n");
  });
});

describe("M57: Keep and Replace keep a copy first", () => {
  it("sends the next save with the copy's reason, and only that one", async () => {
    const { saver, sent, answer } = setUp();
    saver.markNext("before-keep");
    saver.change("## Introduction\n\nClaude's paragraph.");
    const flushed = saver.flush();
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toEqual([{ markdown: "## Introduction\n\nClaude's paragraph.", expectedVersion: 1, snapshot: "before-keep" }]);
    await answer(0);
    expect(await flushed).toBe(true);
    saver.change("## Introduction\n\nClaude's paragraph. More.");
    await vi.advanceTimersByTimeAsync(1200);
    expect(sent[1]).toEqual({ markdown: "## Introduction\n\nClaude's paragraph. More.", expectedVersion: 2 });
  });
});
