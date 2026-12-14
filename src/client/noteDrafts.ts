import type { LibraryHighlight, Note, NoteInput } from "../shared/library";
import { readUnsaved, unsavedKeys, writeUnsaved } from "./unsaved";

/** An unsaved note, with enough to open or save it again. */
export interface NoteDraft {
  noteId?: string;
  /** Written by the editor before M34. */
  highlight?: LibraryHighlight;
  body: string;
  tags: string;
  noteType: NoteInput["noteType"];
  sectionHint: NonNullable<NoteInput["sectionHint"]> | "";
  changedAt: number;
  /** The whole note, when it saves itself. Such a draft is sent on the next visit. Others wait for the reader's choice. */
  auto?: Note;
}

const start = "notes:";
const loose = "standalone";
const draftsKey = (paperId: string | null) => start + (paperId ?? loose);

/** Drafts are kept by paper. Those without one have null. */
export const readDrafts = (paperId: string | null) => readUnsaved<Record<string, NoteDraft>>(draftsKey(paperId)) ?? {};
export const placesWithDrafts = () => unsavedKeys(start).map((key) => key.slice(start.length)).map((paperId) => paperId === loose ? null : paperId);

export function storeDraft(paperId: string | null, id: string, draft: NoteDraft | null) {
  const drafts = readDrafts(paperId);
  if (draft) drafts[id] = draft;
  else delete drafts[id];
  writeUnsaved(draftsKey(paperId), drafts);
}
