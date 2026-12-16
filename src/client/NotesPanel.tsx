import { useQuery } from "@tanstack/react-query";
import { Download, Ellipsis, Plus, Search } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { ulid } from "ulid";
import { libraryHighlightSchema, noteSchema } from "../shared/library";
import DraftOffer, { draftOffers } from "./DraftOffer";
import type { LibraryHighlight, Note } from "../shared/library";
import { noteTypeLabels, sectionLabels } from "./labels";
import { libraryRequest } from "./libraryRequest";
import NoteCard from "./NoteCard";
import { NoteNotice } from "./NoteParts";
import { useNoteWriting } from "./noteWriting";
import { useMenu } from "./useMenu";

interface NotesPanelProps {
  paperId: string;
  requestedHighlight?: LibraryHighlight | null;
  onRequestHandled?: () => void;
  /** Go to a highlight. "ifHidden" leaves the paper where it is when the highlight can be seen. */
  onJumpToHighlight?: (highlightId: string, when?: "always" | "ifHidden") => void;
  onLookupHighlight?: (highlightId: string, pageNumber: number) => void;
}

const noNotes: Note[] = [];
const wordsOf = (note: Note, highlight?: LibraryHighlight) => [
  note.bodyMd, highlight?.kind === "text" && highlight.quote, note.sectionHint && sectionLabels[note.sectionHint], noteTypeLabels[note.noteType], ...note.tags,
].filter(Boolean).join("\n").toLowerCase();

export default function NotesPanel({ paperId, requestedHighlight, onRequestHandled, onJumpToHighlight, onLookupHighlight }: NotesPanelProps) {
  const [query, setQuery] = useState("");
  const menu = useMenu();
  const notes = useQuery({
    queryKey: ["notes", paperId],
    queryFn: ({ signal }) => libraryRequest(`/api/papers/${paperId}/notes`, noteSchema.array(), { signal }),
    retry: false,
  });
  const highlights = useQuery({
    queryKey: ["paper-highlights", paperId],
    queryFn: ({ signal }) => libraryRequest(`/api/papers/${paperId}/highlights`, libraryHighlightSchema.array(), { signal }),
    retry: false,
  });
  // "Draft a paragraph from this note?" once per note written on a paper that is in a project (M57).
  const [offer, setOffer] = useState<Note | null>(null);
  const { store, notes: unordered, latest, start, openId, problem, notice, partsOf } = useNoteWriting(notes.data ?? noNotes, paperId, (note) => {
    if (!draftOffers.offered(note.id)) setOffer(note);
  });
  const all = unordered
    // Ids grow with time, so a note keeps its place while it is saved, deleted, and brought back.
    .sort((left, right) => (left.pageNumber ?? Number.MAX_SAFE_INTEGER) - (right.pageNumber ?? Number.MAX_SAFE_INTEGER) || (left.id < right.id ? -1 : 1));
  const highlightOf = (note: Note) => highlights.data?.find(({ id }) => id === note.highlightId);
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const shown = all.filter((note) => note.id === openId || words.every((word) => wordsOf(note, highlightOf(note)).includes(word)));

  const loaded = useRef(false);
  useEffect(() => {
    if (loaded.current || !notes.data) return;
    loaded.current = true;
    store.load(paperId, notes.data);
  }, [store, paperId, notes.data]);
  const draft = (highlight?: LibraryHighlight): Note => ({
    id: ulid(), paperId, highlightId: highlight?.id ?? null, pageNumber: highlight?.pageNumber ?? null,
    bodyMd: "", noteType: highlight ? "highlight" : "paper", sectionHint: null, aiWritten: false, tags: [],
  });

  useEffect(() => {
    if (!requestedHighlight || !notes.data) return;
    const own = latest.current.notes.filter(({ highlightId }) => highlightId === requestedHighlight.id);
    setQuery("");
    latest.current.start(own.find(({ noteType }) => noteType !== "claim") ?? own.at(0) ?? draft(requestedHighlight));
    onRequestHandled?.();
  }, [requestedHighlight, notes.data, onRequestHandled, latest]);

  return (
    <section className="notes-panel" aria-label="Notes">
      <h2>Notes</h2>
      {(all.length > 0 || notice) && (
        <div className="notes-top">
          {all.length > 0 && (
            <div className="notes-toolbar">
              <label className="search-field"><Search size={15} aria-hidden="true" />
                <input type="search" aria-label="Search these notes" placeholder="Search these notes" value={query} onChange={(event) => setQuery(event.target.value)} /></label>
              <details className="menu" ref={menu}>
                <summary className="icon-action" aria-label="More actions for all notes" title="More"><Ellipsis size={17} aria-hidden="true" /></summary>
                <nav><a href={`/api/papers/${paperId}/notes.md`} download onClick={() => { if (menu.current) menu.current.open = false; }}><Download size={15} aria-hidden="true" />Export notes</a></nav>
              </details>
            </div>
          )}
          {notice && <NoteNotice {...notice} />}
        </div>
      )}
      {problem && <p role="alert" className="reading-error">{problem}</p>}
      {offer && offer.id !== openId && (
        <DraftOffer key={offer.id} note={offer} done={() => setOffer(null)}
          save={async () => { await store.save(offer.id); return !store.current()[offer.id]; }} />
      )}
      {notes.isPending && <p role="status">Loading notes…</p>}
      {notes.isError && (
        <p role="alert" className="reading-error">
          {notes.error.message}{" "}
          <button type="button" className="text-action" onClick={() => void notes.refetch()}>Retry</button>
        </p>
      )}
      {notes.isSuccess && all.length === 0 && <p className="notes-empty">Select text in the paper and choose Note, or write a note about the whole paper.</p>}
      {all.length > 0 && shown.length === 0 && <p className="notes-empty">No notes match.</p>}
      {shown.length > 0 && (
        <ul className="note-list">
          {shown.map((note) => {
            const { id, highlightId, pageNumber } = note;
            return (
              <NoteCard key={id} parts={partsOf(note)} highlight={highlightOf(note)}
                start={() => {
                  start(note);
                  if (highlightId) onJumpToHighlight?.(highlightId, "ifHidden");
                }}
                jump={highlightId && onJumpToHighlight ? () => onJumpToHighlight(highlightId) : undefined}
                lookup={highlightId && pageNumber && onLookupHighlight ? () => onLookupHighlight(highlightId, pageNumber) : undefined} />
            );
          })}
        </ul>
      )}
      <button type="button" className="text-action note-new" disabled={!notes.isSuccess} onClick={() => { setQuery(""); start(draft()); }}>
        <Plus size={15} aria-hidden="true" />Note about the whole paper
      </button>
    </section>
  );
}
