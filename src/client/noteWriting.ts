import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { deleteNote, isBlank, noteEdits, withEdit, type NoteFields, type WrittenNote } from "./noteEdits";

/** A claim begins with the passage it rests on. */
export const claimMarkdown = ({ quote, pageNumber }: { quote: string | null; pageNumber: number | null }, body: string) =>
  [quote === null ? "> Area highlight" : quote.split("\n").map((line) => `> ${line}`).join("\n"), pageNumber && `Page ${pageNumber}`, body].filter(Boolean).join("\n\n");

/**
 * Write notes in place. Both the panel beside a paper and the Notes screen use this.
 * `saved` are the notes of the server. Without `paperId`, unsaved notes of every paper are included.
 */
export function useNoteWriting<Value extends WrittenNote>(saved: Value[], paperId?: string, onWritten?: (note: WrittenNote) => void) {
  const queryClient = useQueryClient();
  const store = noteEdits(queryClient);
  const edits = useSyncExternalStore(store.subscribe, store.current);
  /** The note being written, as it was when it was opened. */
  const [open, setOpen] = useState<WrittenNote | null>(null);
  const [changed, setChanged] = useState(false);
  const [notice, setNotice] = useState<{ text: string; undo: () => void } | null>(null);
  const [problem, setProblem] = useState("");
  const known = new Set(saved.map(({ id }) => id));
  const unsaved = Object.values(edits).map(({ note }) => note).filter((note) => !known.has(note.id) && (paperId === undefined || note.paperId === paperId));
  const started = open && !known.has(open.id) && !edits[open.id] ? [open] : [];
  /** New notes first. */
  const notes: WrittenNote[] = [...started, ...unsaved, ...saved.map((note) => withEdit(note, edits[note.id]))];

  function remove(note: WrittenNote) {
    if (open?.id === note.id) setOpen(null);
    setProblem("");
    const deleted = store.discard(note.id).then(() => deleteNote(queryClient, note)).catch((error: unknown) => {
      setNotice(null);
      setProblem(error instanceof Error ? error.message : "Reader could not delete this note.");
    });
    setNotice({ text: "Note deleted", undo: () => void deleted.then(() => {
      // Saving a deleted note brings it back.
      store.change(note, {});
      void store.save(note.id).then(() => queryClient.invalidateQueries({ queryKey: ["papers"] }));
    }) });
  }

  function finish() {
    if (!open) return;
    setOpen(null);
    const now = notes.find(({ id }) => id === open.id) ?? open;
    if (!isBlank(now)) {
      void store.save(open.id);
      // Only a note that was written in, not one opened to read.
      if (changed) onWritten?.(now);
    }
    // A note that never had text goes without a word. One that was emptied can be brought back.
    else if (isBlank(open)) {
      void store.discard(open.id).then(() => known.has(open.id) || store.wasSaved(open.id) ? deleteNote(queryClient, open) : undefined).catch(() => undefined);
    } else remove(open);
  }

  function start(note: WrittenNote) {
    if (open?.id === note.id) return;
    finish();
    setOpen(note);
    setChanged(false);
    setNotice(null);
    setProblem("");
  }

  function turnIntoClaim(note: WrittenNote, quote: string | null) {
    if (open?.id === note.id) setOpen(null);
    store.change(note, { noteType: "claim", bodyMd: claimMarkdown({ quote, pageNumber: note.pageNumber }, note.bodyMd) });
    void store.save(note.id);
    setNotice({ text: "Turned into a claim", undo: () => {
      store.change(note, { noteType: note.noteType, bodyMd: note.bodyMd });
      void store.save(note.id);
    } });
  }

  const latest = useRef({ start, finish, notes, open });
  useEffect(() => { latest.current = { start, finish, notes, open }; });

  useEffect(() => {
    window.addEventListener("pagehide", store.saveAll);
    return () => {
      window.removeEventListener("pagehide", store.saveAll);
      // Nothing would offer Undo after this, so an emptied note keeps what was saved last.
      const { open: left, notes: shown } = latest.current;
      if (left && isBlank(shown.find(({ id }) => id === left.id) ?? left)) void store.discard(left.id);
      store.saveAll();
    };
  }, [store]);

  // Finish on a click, not on the press: the notes move, and a press that started the click must still find its target.
  const openId = open?.id;
  useEffect(() => {
    if (!openId) return;
    const clicked = (event: MouseEvent) => {
      // A link to another screen ends the writing when this one closes.
      if (event.target instanceof Element && event.target.closest("a[href^='/']:not([download])")) return;
      const inside = event.composedPath().some((element) => element instanceof HTMLElement && element.dataset.note === openId);
      if (!inside) latest.current.finish();
    };
    document.addEventListener("click", clicked, true);
    return () => document.removeEventListener("click", clicked, true);
  }, [openId]);

  return {
    store, notes, latest, start, openId, problem,
    notice: notice && { text: notice.text, undo: () => { notice.undo(); setNotice(null); } },
    /** What a note on the screen needs to be read, written, and deleted. */
    partsOf: (note: WrittenNote) => ({
      note, edit: edits[note.id], open: note.id === openId, saved: changed, finish,
      change: (fields: NoteFields) => { setChanged(true); store.change(note, fields, !known.has(note.id) && !store.wasSaved(note.id)); },
      save: () => void store.save(note.id), keep: () => store.keep(note.id), discard: () => void store.discard(note.id), remove: () => remove(note),
      /** Only for a note on a passage that is not a claim yet. */
      claim: (quote: string | null) => note.noteType === "claim" ? undefined : () => turnIntoClaim(note, quote),
    }),
  };
}
