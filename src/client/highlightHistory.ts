import type { LibraryHighlight, MarkStyle } from "../shared/library";

export interface HighlightChange {
  kind: "added" | "removed" | "restyled";
  highlight: LibraryHighlight;
  /** How a restyled highlight looked before. */
  previous?: { color?: LibraryHighlight["color"]; style?: MarkStyle };
  /** Notes to attach again if the highlight returns. */
  noteIds: string[];
}

interface History {
  past: HighlightChange[];
  future: HighlightChange[];
}

// Changes stay available while Reader is open in this tab, including after a visit to another screen.
const histories = new Map<string, History>();
const limit = 100;

export function historyOf(paperId: string) {
  const known = histories.get(paperId);
  if (known) return known;
  const created: History = { past: [], future: [] };
  histories.set(paperId, created);
  return created;
}

/** A new change makes the undone ones unreachable, as in any editor. */
export function recordChange(paperId: string, change: HighlightChange) {
  const history = historyOf(paperId);
  history.past = [...history.past, change].slice(-limit);
  history.future = [];
}

/** Move the latest change between the two lists after the server has reversed or repeated it. */
export function moveChange(paperId: string, direction: "undo" | "redo", noteIds?: string[]) {
  const history = historyOf(paperId);
  const change = (direction === "undo" ? history.past : history.future).pop();
  if (!change) return;
  const updated = noteIds ? { ...change, noteIds } : change;
  (direction === "undo" ? history.future : history.past).push(updated);
}

/** Forget a change that no longer applies, such as a highlight changed in another window. */
export function dropChange(paperId: string, direction: "undo" | "redo") {
  const history = historyOf(paperId);
  (direction === "undo" ? history.past : history.future).pop();
}
