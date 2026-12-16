/**
 * What the owner said yes to on another screen, waiting for the project's Write page to open: a paragraph from a note
 * ("Draft a paragraph from this note?") or an Ask AI answer. Kept in memory only, so a reload never drafts by itself.
 */
export type DraftRequest =
  | { projectId: string; kind: "note"; noteId: string; section: string | null }
  | { projectId: string; kind: "answer"; answerId: string };

let pending: DraftRequest | null = null;

export function requestDraft(request: DraftRequest) {
  pending = request;
}

/** The request waiting for this project, once. */
export function takeDraftRequest(projectId: string) {
  if (pending?.projectId !== projectId) return null;
  const request = pending;
  pending = null;
  return request;
}

const plain = (text: string) => text.replace(/\\(.)/gu, "$1").trim().toLowerCase();

/** The section a note's paragraph goes to unless the owner chooses another: the note's own section, then Introduction, then the first. */
export function defaultSection(sections: string[], hint: string | null) {
  return sections.find((section) => hint && plain(section) === hint)
    ?? sections.find((section) => plain(section) === "introduction")
    ?? sections[0] ?? null;
}

type Storage = { getItem: (key: string) => string | null; setItem: (key: string, value: string) => void };
const offersKey = "reader:draft-offers";

/** The notes Reader has already asked about, so "Draft a paragraph from this note?" comes once per note. */
export function createDraftOffers(storage: Storage | undefined = globalThis.localStorage) {
  const read = () => {
    try {
      const value: unknown = JSON.parse(storage?.getItem(offersKey) ?? "[]");
      return Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : [];
    } catch {
      return [];
    }
  };
  return {
    offered: (noteId: string) => read().includes(noteId),
    remember(noteId: string) {
      try {
        storage?.setItem(offersKey, JSON.stringify([...read().filter((id) => id !== noteId), noteId].slice(-5000)));
      } catch {
        // A full or blocked store only means the question may come again.
      }
    },
  };
}
