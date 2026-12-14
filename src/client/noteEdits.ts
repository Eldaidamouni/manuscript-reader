import type { QueryClient } from "@tanstack/react-query";
import { ulid } from "ulid";
import { noteSchema } from "../shared/library";
import type { Note } from "../shared/library";
import type { NoteEntry } from "../shared/notes";
import { fetchReader, libraryJson } from "./libraryRequest";
import { placesWithDrafts, readDrafts, storeDraft, type NoteDraft } from "./noteDrafts";

/** On the Notes screen a note also carries its paper and passage, so that Undo can show it as it was. */
export type WrittenNote = Note & Partial<NoteEntry>;

export interface NoteEdit {
  note: WrittenNote;
  /** The server does not have this note yet. */
  fresh: boolean;
  /** "found" is text from another editor that was never saved. It waits for a choice. */
  state: "typing" | "saving" | "failed" | "found";
  error?: string;
}
export type NoteFields = Partial<Pick<WrittenNote, "bodyMd" | "tags" | "sectionHint" | "noteType" | "paperId" | "pageNumber" | "paper" | "projectIds">>;

interface Options {
  send: (edit: NoteEdit) => Promise<Note>;
  saved: (note: Note, edit: NoteEdit) => void;
  readDrafts: (paperId: string | null) => Record<string, NoteDraft>;
  writeDraft: (paperId: string | null, id: string, draft: NoteDraft | null) => void;
  /** The pause in typing after which a note is saved, in milliseconds. */
  wait?: number;
}

const fieldsOf = ({ bodyMd, tags, sectionHint, noteType }: Note) => ({ bodyMd, tags, sectionHint, noteType });
export const isBlank = ({ bodyMd }: Note) => !bodyMd.trim();

/** A saved note with its unsaved edit on top. */
export function withEdit<Value extends WrittenNote>(note: Value, edit: NoteEdit | undefined): Value {
  if (!edit) return note;
  const { paperId, pageNumber, paper = null, projectIds = [] } = edit.note;
  return { ...note, ...fieldsOf(edit.note), ...(paperId !== note.paperId && { paperId, pageNumber, paper, projectIds }) };
}

/** What is typed in notes and not saved yet. Each note has one request at a time, and the newest text goes last. */
export function createNoteEdits({ send, saved, readDrafts: drafts, writeDraft, wait = 700 }: Options) {
  let edits: Record<string, NoteEdit> = {};
  const listeners = new Set<() => void>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const running = new Map<string, Promise<void>>();
  /** Where the text of a found note is stored. */
  const sources = new Map<string, { paperId: string | null; key: string }>();
  const onServer = new Set<string>();

  function put(id: string, edit: NoteEdit | null) {
    const next = { ...edits };
    if (edit) next[id] = edit;
    else delete next[id];
    edits = next;
    for (const listener of listeners) listener();
  }
  function keepDraft({ note, fresh }: NoteEdit) {
    writeDraft(note.paperId, note.id, isBlank(note) ? null : {
      noteId: fresh ? undefined : note.id, body: note.bodyMd, tags: note.tags.join(", "), noteType: note.noteType,
      sectionHint: note.sectionHint ?? "", changedAt: Date.now(), auto: note,
    });
  }
  function clearTimer(id: string) {
    clearTimeout(timers.get(id));
    timers.delete(id);
  }
  function release(id: string) {
    const source = sources.get(id);
    if (source) writeDraft(source.paperId, source.key, null);
    sources.delete(id);
  }

  async function run(id: string) {
    try {
      for (;;) {
        const edit = edits[id];
        if (!edit || edit.state === "found" || isBlank(edit.note)) return;
        put(id, { ...edit, state: "saving", error: undefined });
        const result = await send(edit);
        onServer.add(id);
        saved(result, edit);
        const now = edits[id];
        if (!now) return;
        if (now.note === edit.note) {
          writeDraft(edit.note.paperId, id, null);
          put(id, null);
          return;
        }
        put(id, { ...now, fresh: false, state: "typing" });
        keepDraft(edits[id]);
      }
    } catch (error) {
      if (edits[id]) put(id, { ...edits[id], state: "failed", error: error instanceof Error ? error.message : "Reader could not save this note." });
    } finally {
      // In the same step as the last look at the text. A change after that starts a new save.
      running.delete(id);
    }
  }

  function save(id: string) {
    clearTimer(id);
    const known = running.get(id);
    if (known) return known;
    const started = run(id);
    if (edits[id]?.state === "saving") running.set(id, started);
    return started;
  }

  function change(base: WrittenNote, fields: NoteFields, fresh = false) {
    const known = edits[base.id];
    const edit: NoteEdit = { note: { ...(known?.note ?? base), ...fields }, fresh: known?.fresh ?? fresh, state: known?.state === "saving" ? "saving" : "typing" };
    release(base.id);
    // Drafts are kept by paper, and the note may have just moved to another one.
    const from = (known?.note ?? base).paperId;
    if (from !== edit.note.paperId) writeDraft(from, base.id, null);
    put(base.id, edit);
    keepDraft(edit);
    clearTimer(base.id);
    timers.set(base.id, setTimeout(() => void save(base.id), wait));
  }

  return {
    current: () => edits,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    change,
    save,
    saveAll: () => { for (const id of Object.keys(edits)) void save(id); },
    /** Save text that another editor left behind. */
    keep: (id: string) => {
      if (edits[id]) change(edits[id].note, {});
      void save(id);
    },
    /** Give up what is not saved. A running request ends first, so that nothing arrives after this. */
    discard: async (id: string) => {
      clearTimer(id);
      release(id);
      if (edits[id]) writeDraft(edits[id].note.paperId, id, null);
      put(id, null);
      await running.get(id);
    },
    /** A save of this note was answered, so the server may have it although a list does not. */
    wasSaved: (id: string) => onServer.has(id),
    /** Pick up what an earlier visit to this paper could not save. */
    load: (paperId: string | null, notes: WrittenNote[]) => {
      const taken = new Set([...sources.values()].flatMap((source) => source.paperId === paperId ? [source.key] : []));
      for (const [key, draft] of Object.entries(drafts(paperId))) {
        if (edits[key] || taken.has(key)) continue;
        const known = notes.find(({ id }) => id === draft.noteId);
        if (draft.auto) {
          put(key, { note: draft.auto, fresh: !draft.noteId, state: "typing" });
          void save(key);
          continue;
        }
        const base: WrittenNote = known ?? {
          id: ulid(), paperId, highlightId: draft.highlight?.id ?? null, pageNumber: draft.highlight?.pageNumber ?? null,
          bodyMd: "", noteType: "paper", sectionHint: null, aiWritten: false, tags: [],
        };
        sources.set(base.id, { paperId, key });
        put(base.id, {
          note: {
            ...base, bodyMd: draft.body, noteType: draft.noteType, sectionHint: draft.sectionHint || null,
            tags: draft.tags.split(",").map((tag) => tag.trim()).filter(Boolean),
          },
          fresh: !known, state: "found",
        });
      }
    },
  };
}
export type NoteEdits = ReturnType<typeof createNoteEdits>;

/** The browser finishes a request of this size even when the page closes. */
const keepaliveLimit = 60_000;

async function sendNote({ note, fresh }: NoteEdit): Promise<Note> {
  /** Returns null when the note, or its highlight, is not there any more. */
  const request = async (method: "POST" | "PATCH", url: string, data: object) => {
    const init = libraryJson(method, data);
    const response = await fetchReader(url, { ...init, keepalive: new Blob([init.body as string]).size < keepaliveLimit });
    if (response.ok) return noteSchema.parse(await response.json());
    if (response.status === 404 || response.status === 409 || (response.status === 400 && "highlightId" in data && data.highlightId)) return null;
    const answer = await response.json().catch(() => null) as { error?: unknown } | null;
    throw new Error(typeof answer?.error === "string" ? answer.error : "Reader could not save this note.");
  };
  const fields = fieldsOf(note);
  const url = `/api/notes/${note.id}`;
  // A note about a passage stays with its paper, so only the others say where they belong.
  const change = () => request("PATCH", url, note.highlightId ? fields : { ...fields, paperId: note.paperId });
  const post = (highlightId: string | null) => request("POST", note.paperId ? `/api/papers/${note.paperId}/notes` : "/api/notes", { id: note.id, highlightId, ...fields });
  // A highlight that was removed in the meantime does not stop its note.
  const create = async () => await post(note.highlightId) ?? (note.highlightId ? await post(null) : null);
  /** It was deleted elsewhere. What was typed afterwards brings it back. */
  const bringBack = async () => (await fetchReader(`${url}/restore`, { method: "POST" })).ok ? change() : null;
  // The server can have a note that counts as new here, when its answer was lost.
  const result = await (fresh ? create() : change()) ?? (fresh ? await change() : null) ?? await bringBack() ?? (fresh ? null : await create());
  if (!result) throw new Error(note.paperId ? "Reader could not find this paper." : "Reader could not save this note.");
  return result;
}

const allKey = ["notes", "all"];
const placeKey = (note: Note) => ["notes", note.paperId ?? "none"];

/** Put a saved note into the lists that are open, without changing their order. */
function showSaved(queryClient: QueryClient, note: Note, { note: written, fresh }: NoteEdit) {
  queryClient.setQueryData<Note[]>(placeKey(note), (notes) => notes && (notes.some(({ id }) => id === note.id)
    ? notes.map((item) => item.id === note.id ? note : item) : [...notes, note]));
  // It may have belonged to another paper before.
  queryClient.setQueriesData<Note[]>({ queryKey: ["notes"], predicate: ({ queryKey: [, place] }) => place !== "all" && place !== placeKey(note)[1] },
    (notes) => notes?.some(({ id }) => id === note.id) ? notes.filter(({ id }) => id !== note.id) : notes);
  const entries = queryClient.getQueryData<NoteEntry[]>(allKey);
  const before = entries?.find(({ id }) => id === note.id);
  const changed = { ...note, updatedAt: new Date().toISOString() };
  if (entries && before) {
    const moved = before.paperId !== note.paperId;
    const entry = { ...before, ...changed, ...(moved && { paper: written.paper ?? null, projectIds: [] }) };
    queryClient.setQueryData<NoteEntry[]>(allKey, entries.map((item) => item.id === note.id ? entry : item));
    if (moved) for (const queryKey of [allKey, ["papers"]]) void queryClient.invalidateQueries({ queryKey });
  } else if (entries && (written.paper || !note.paperId)) {
    const { quote = null, color = null, paper = null, projectIds = [] } = written;
    queryClient.setQueryData<NoteEntry[]>(allKey, [{ ...changed, quote, color, paper, projectIds }, ...entries]);
  } else void queryClient.invalidateQueries({ queryKey: allKey });
  // A list that was asked for before this save would bring the older text back.
  for (const queryKey of [placeKey(note), allKey]) if (queryClient.isFetching({ queryKey })) void queryClient.invalidateQueries({ queryKey });
  if (fresh) void queryClient.invalidateQueries({ queryKey: ["papers"] });
}

let store: NoteEdits | undefined;

/** One store for every screen. It outlives them, so that leaving neither drops the last words nor lets an older save arrive last. */
export function noteEdits(queryClient: QueryClient): NoteEdits {
  store ??= createNoteEdits({ send: sendNote, saved: (note, edit) => showSaved(queryClient, note, edit), readDrafts, writeDraft: storeDraft });
  return store;
}

/** Pick up the unsaved notes of every paper. */
export function loadEveryDraft(edits: NoteEdits, notes: WrittenNote[]) {
  for (const paperId of placesWithDrafts()) edits.load(paperId, notes);
}

/** Delete a note, also from the lists that are open. One that is already gone counts as deleted. */
export async function deleteNote(queryClient: QueryClient, note: Note) {
  for (const queryKey of [placeKey(note), allKey]) queryClient.setQueryData<Note[]>(queryKey, (list) => list?.filter(({ id }) => id !== note.id));
  try {
    const response = await fetchReader(`/api/notes/${note.id}`, { method: "DELETE" });
    if (!response.ok && response.status !== 404) throw new Error("Reader could not delete this note.");
  } finally {
    for (const queryKey of [["notes"], ["papers"]]) void queryClient.invalidateQueries({ queryKey });
  }
}
