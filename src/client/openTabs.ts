import { useSyncExternalStore } from "react";

export interface PaperTab { id: string; label: string; title: string }

const key = "reader-tabs";
const limit = 12;
const listeners = new Set<() => void>();
// Read on first use, after a shared Reader has cleared what another person left in this browser.
let tabs: PaperTab[] | undefined;

/** Each window keeps its own tabs. A new one starts from those used last. */
function current() {
  if (tabs) return tabs;
  try {
    const saved = JSON.parse(sessionStorage.getItem(key) ?? localStorage.getItem(key) ?? "[]") as PaperTab[];
    tabs = saved.filter(({ id, label, title }) => [id, label, title].every((value) => typeof value === "string"));
  } catch {
    tabs = [];
  }
  return tabs;
}

function save(next: PaperTab[]) {
  tabs = next;
  try {
    sessionStorage.setItem(key, JSON.stringify(next));
    localStorage.setItem(key, JSON.stringify(next));
  } catch {
    // Without storage, the tabs last until the page closes.
  }
  for (const listener of listeners) listener();
}

/** Add a paper, or update the name on its tab. Past the limit, the first one makes room. */
export function openTab(tab: PaperTab) {
  const known = current();
  if (known.some(({ id }) => id === tab.id)) save(known.map((item) => item.id === tab.id ? tab : item));
  else save([...known, tab].slice(-limit));
}

/** Stepping through a list stays in one tab. */
export function replaceTab(id: string, next: { id: string; title: string }) {
  const known = current();
  save(known.some((tab) => tab.id === next.id) ? known.filter((tab) => tab.id !== id)
    : known.map((tab) => tab.id === id ? { ...next, label: next.title } : tab));
}

/** Close a tab and name the one that takes its place. */
export function closeTab(id: string) {
  const known = current();
  const at = known.findIndex((tab) => tab.id === id);
  if (at < 0) return undefined;
  const left = known.filter((tab) => tab.id !== id);
  save(left);
  return left[at] ?? left.at(-1);
}

/** The + button asks the shell to show its search. */
export const newTabEvent = "reader-new-tab";

const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
export const usePaperTabs = () => useSyncExternalStore(subscribe, current);
