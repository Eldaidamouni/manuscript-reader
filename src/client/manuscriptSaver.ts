import type { Manuscript } from "../shared/projects";

/** Text typed in the manuscript and not yet saved, with the version of the saved page it was typed on. */
export interface LocalCopy { markdown: string; baseVersion: number }

export type SaveAnswer = { ok: true; manuscript: Manuscript } | { ok: false; status: number; error: string };

/**
 * saved: the editor holds what the server has. waiting: a pause in typing will save. saving: a save is under way.
 * conflict: the page was saved elsewhere since; nothing is sent until the owner reloads or keeps their text.
 * failed: the last save did not go through; the next change or "Try again" sends it again.
 */
export type SaverStatus = "saved" | "waiting" | "saving" | "conflict" | "failed";

export interface SaverState {
  status: SaverStatus;
  /** The text in the editor. */
  text: string;
  /** The last page the server returned, with its version and checks. */
  manuscript: Manuscript;
  error?: string;
}

/** A copy of the saved page that History keeps before the next save: before Keep and Replace (M57), and Keep mine. */
export type SnapshotReason = "before-keep" | "before-replace";

export interface SaverOptions {
  /** The saved page when the editor opened. */
  manuscript: Manuscript;
  send: (body: { markdown: string; expectedVersion: number; snapshot?: SnapshotReason }) => Promise<SaveAnswer>;
  load: () => Promise<Manuscript>;
  /** Where unsaved text waits in this browser, so a reload or a crash does not lose it. */
  local: { read: () => LocalCopy | null; write: (copy: LocalCopy | null) => void };
  /** The pause in typing after which the page is saved, in milliseconds. */
  wait?: number;
}

export interface ManuscriptSaver {
  state: () => SaverState;
  subscribe: (listener: () => void) => () => void;
  /** The editor's text changed. */
  change: (text: string) => void;
  /** Save now, after any save under way. True when everything typed is saved. */
  flush: () => Promise<boolean>;
  /** Take the saved page instead of the text typed here. Returns the saved text for the editor. */
  reload: () => Promise<string>;
  /** Save the text typed here over the page saved elsewhere, keeping a copy of that page in History. */
  keepMine: () => Promise<boolean>;
  /** A page the server has just written, such as a restored copy. */
  adopt: (manuscript: Manuscript) => void;
  /**
   * The saved page read again, with fresh checks after "I checked this" or "about my study". Taken only when it is the
   * version this queue last saved; the text in the editor is never touched.
   */
  refresh: (manuscript: Manuscript) => void;
  /** Keep a copy of the saved page in History before the next save, as Keep and Replace do. */
  markNext: (reason: SnapshotReason) => void;
}

/**
 * One save queue for the one-page manuscript. A save names the version it was typed on, so a stale page cannot
 * overwrite newer text, and only one save is under way at a time. Saving never changes the editor's text and never
 * turns anything off: the server's answer only moves the saved version on.
 */
export function createManuscriptSaver({ manuscript, send, load, local, wait = 1200 }: SaverOptions): ManuscriptSaver {
  /** The text the server has, and its version. */
  let base = { markdown: manuscript.markdown, version: manuscript.version };
  let state: SaverState = { status: "saved", text: manuscript.markdown, manuscript };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void> | undefined;
  let snapshot: SnapshotReason | undefined;
  const listeners = new Set<() => void>();

  function set(next: Partial<SaverState>) {
    state = { ...state, ...next };
    if (!("error" in next)) delete state.error;
    for (const listener of listeners) listener();
  }
  function keepLocal() {
    local.write(state.text === base.markdown ? null : { markdown: state.text, baseVersion: base.version });
  }
  function clearTimer() {
    clearTimeout(timer);
    timer = undefined;
  }
  function schedule() {
    clearTimer();
    timer = setTimeout(() => {
      timer = undefined;
      void run();
    }, wait);
  }
  function accept(saved: Manuscript) {
    base = { markdown: saved.markdown, version: saved.version };
    keepLocal();
    set({ manuscript: saved, status: state.text === base.markdown ? "saved" : "waiting" });
  }

  /** Saves until the editor's text is on the server, or a save fails or meets a change made elsewhere. */
  async function loop(flushing: () => boolean) {
    for (;;) {
      if (state.status === "conflict") return;
      if (state.text === base.markdown) {
        local.write(null);
        set({ status: "saved" });
        return;
      }
      const markdown = state.text;
      set({ status: "saving" });
      let answer: SaveAnswer;
      try {
        answer = await send({ markdown, expectedVersion: base.version, ...(snapshot && { snapshot }) });
      } catch (error) {
        answer = { ok: false, status: 0, error: error instanceof Error ? error.message : "Could not contact Reader." };
      }
      if (answer.ok) {
        snapshot = undefined;
        accept(answer.manuscript);
      } else if (answer.status === 409) {
        // A save whose answer was lost, or one from this page, is not a change made elsewhere.
        const latest = await load().catch(() => undefined);
        if (latest && (latest.markdown === markdown || latest.markdown === state.text)) {
          accept(latest);
        } else {
          set({ status: "conflict" });
          return;
        }
      } else {
        set({ status: "failed", error: answer.error });
        return;
      }
      // More was typed during the save. Unless the owner asked to save now, the next pause in typing sends it.
      if (state.text !== base.markdown && !flushing()) {
        if (!timer) schedule();
        set({ status: "waiting" });
        return;
      }
    }
  }

  let flushes = 0;
  function run() {
    running ??= loop(() => flushes > 0).finally(() => { running = undefined; });
    return running;
  }

  async function flush() {
    flushes += 1;
    try {
      for (;;) {
        clearTimer();
        await run();
        if (state.status === "conflict" || state.status === "failed") return false;
        if (state.text === base.markdown && !running) return true;
      }
    } finally {
      flushes -= 1;
    }
  }

  const stored = local.read();
  if (stored && stored.markdown !== manuscript.markdown) {
    state = { ...state, text: stored.markdown };
    if (stored.baseVersion === manuscript.version) {
      state.status = "waiting";
      schedule();
    } else {
      state.status = "conflict";
    }
  } else if (stored) {
    local.write(null);
  }

  return {
    state: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    change(text) {
      if (text === state.text) return;
      set({ text });
      keepLocal();
      if (state.status === "conflict") return;
      if (text === base.markdown && !running) {
        clearTimer();
        set({ status: "saved" });
        return;
      }
      if (!running) set({ status: "waiting" });
      schedule();
    },
    flush,
    async reload() {
      clearTimer();
      const latest = await load();
      base = { markdown: latest.markdown, version: latest.version };
      local.write(null);
      set({ text: latest.markdown, manuscript: latest, status: "saved" });
      return latest.markdown;
    },
    async keepMine() {
      clearTimer();
      const latest = await load();
      base = { markdown: latest.markdown, version: latest.version };
      snapshot = state.text === latest.markdown ? undefined : "before-replace";
      set({ manuscript: latest, status: "waiting" });
      keepLocal();
      return flush();
    },
    markNext(reason) {
      snapshot = reason;
    },
    adopt(saved) {
      clearTimer();
      base = { markdown: saved.markdown, version: saved.version };
      local.write(null);
      set({ text: saved.markdown, manuscript: saved, status: "saved" });
    },
    refresh(fresh) {
      if (fresh.version !== base.version || fresh.markdown !== base.markdown) return;
      set({ manuscript: fresh, ...(state.error !== undefined && { error: state.error }) });
    },
  };
}
