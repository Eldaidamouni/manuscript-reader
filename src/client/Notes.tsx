import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, Plus, Search } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { ulid } from "ulid";
import type { Note, Paper } from "../shared/library";
import { filterNotes, noPaper, noteEntrySchema, noteFilterKeys, readNoteFilters } from "../shared/notes";
import type { NoteEntry, NoteFilters } from "../shared/notes";
import { studyLabel } from "../shared/passages";
import { projectSchema } from "../shared/projects";
import { sectionLabels } from "./labels";
import { libraryRequest } from "./libraryRequest";
import { literatureUrl } from "./literatureContext";
import Markdown from "./Markdown";
import { swatches } from "./MarkerTool";
import { navigate, replaceUrl } from "./navigation";
import { isBlank, loadEveryDraft } from "./noteEdits";
import type { WrittenNote } from "./noteEdits";
import DraftOffer, { draftOffers } from "./DraftOffer";
import { NoteContent, noteLabels, NoteMenu, NoteNotice, savingLabel, showsQuote, type NoteParts } from "./NoteParts";
import { useNoteWriting } from "./noteWriting";
import PaperPicker from "./PaperPicker";
import { noteUrl } from "./paperUrl";
import { plainText } from "./plainText";
import { useGrowingList } from "./useGrowingList";
import "./notes.css";

const notesKey = ["notes", "all"];
const day = (date: string) => new Date(date).toLocaleDateString(undefined, { dateStyle: "medium" });
const noNotes: NoteEntry[] = [];
const noFilters: NoteFilters = { q: "", paper: "", project: "", tag: "" };
const source = (note: NoteEntry) => [note.paper?.study ?? "No paper", note.pageNumber && `page ${note.pageNumber}`].filter(Boolean).join(", ");

function NoteDetail({ note, parts, start }: { note: NoteEntry; parts: NoteParts; start: () => void }) {
  const { paperId, highlightId, pageNumber, quote } = note;
  const article = useRef<HTMLElement>(null);
  const [picking, setPicking] = useState(false);
  function choosePaper(paper: Paper | null) {
    parts.change({
      paperId: paper?.id ?? null, pageNumber: null, paper: paper && { title: paper.title, study: studyLabel(paper) }, projectIds: [],
      // A claim or a question stays one. The other types only say whether there is a paper.
      ...(["paper", "free", "highlight"].includes(note.noteType) && { noteType: paper ? "paper" : "free" }),
    });
    parts.save();
  }
  const closePicker = () => {
    setPicking(false);
    // Writing goes on where it was.
    requestAnimationFrame(() => article.current?.querySelector<HTMLElement>(".cm-content")?.focus());
  };
  const details = [parts.open || !note.sectionHint ? "" : sectionLabels[note.sectionHint], ...noteLabels(note)].filter(Boolean).join(", ");
  return (
    <article className="note-detail" aria-label="Note" data-note={note.id} ref={article}>
      <header>
        <h2>{note.paper?.title ?? "No paper"}</h2>
        {paperId && <a className="secondary-action" href={noteUrl(note)}>{pageNumber ? `Open page ${pageNumber}` : "Open paper"}</a>}
        {!paperId && <button type="button" className="secondary-action" onClick={() => setPicking(true)}>Choose paper</button>}
        <NoteMenu remove={parts.remove} changePaper={paperId && !highlightId ? () => setPicking(true) : undefined} turnIntoClaim={highlightId ? parts.claim(quote) : undefined}
          lookup={paperId && highlightId && pageNumber ? () => navigate(literatureUrl({ paperId, highlightId, pageNumber })) : undefined} />
      </header>
      {quote && showsQuote(note) && <blockquote className="note-quote" style={note.color ? { borderColor: swatches[note.color] } : undefined}>{quote}</blockquote>}
      <NoteContent parts={parts} start={start}><Markdown text={note.bodyMd} /></NoteContent>
      <footer>
        {note.updatedAt && <small>{details && `${details}. `}Changed {day(note.updatedAt)}</small>}
        <small>{savingLabel(parts)}</small>
      </footer>
      {picking && <PaperPicker current={paperId} choose={choosePaper} close={closePicker} />}
    </article>
  );
}

export default function Notes() {
  const [filters, setFilters] = useState(() => readNoteFilters(new URLSearchParams(window.location.search)));
  const [chosen, setChosen] = useState(() => new URLSearchParams(window.location.search).get("note"));
  const notes = useQuery({
    queryKey: notesKey,
    queryFn: ({ signal }) => libraryRequest("/api/notes/all", noteEntrySchema.array(), { signal }),
    retry: false,
  });
  const projects = useQuery({
    queryKey: ["projects"],
    queryFn: ({ signal }) => libraryRequest("/api/projects", projectSchema.array(), { signal }),
    retry: false,
  });
  const active = new URLSearchParams(noteFilterKeys.filter((key) => filters[key]).map((key) => [key, filters[key]])).toString();

  useEffect(() => {
    // Back from a paper returns to the same note and filters.
    const query = new URLSearchParams(active);
    if (chosen) query.set("note", chosen);
    replaceUrl(query.size ? `/notes?${query}` : "/notes");
  }, [active, chosen]);
  // "Draft a paragraph from this note?" once per note written on a paper that is in a project (M57).
  const [offer, setOffer] = useState<Note | null>(null);
  const { store, notes: written, start, openId, problem, notice, partsOf } = useNoteWriting(notes.data ?? noNotes, undefined, (note) => {
    if (note.paperId && !draftOffers.offered(note.id)) setOffer(note);
  });
  const loaded = useRef(false);
  // Home leads here with ?new. The address loses it at once, so that a reload does not start another note.
  const [wantsNew] = useState(() => new URLSearchParams(window.location.search).has("new"));
  const latestWriteNew = useRef<() => void>(undefined);
  useEffect(() => { latestWriteNew.current = writeNew; });
  useEffect(() => {
    if (loaded.current || !notes.data) return;
    loaded.current = true;
    loadEveryDraft(store, notes.data);
    if (wantsNew) latestWriteNew.current?.();
  }, [store, notes.data, wantsNew]);

  // The server puts the last change first. The order seen first is kept, so that a note does not move away while it is written.
  const order = useRef<string[]>([]);
  const all = useMemo(() => {
    const seen = new Set(order.current);
    order.current = [...written.map(({ id }) => id).filter((id) => !seen.has(id)), ...order.current];
    const rank = new Map(order.current.map((id, index) => [id, index]));
    const entry = (note: WrittenNote): NoteEntry => {
      const sibling = note.paperId && !note.paper ? written.find(({ paperId, paper }) => paperId === note.paperId && paper) : undefined;
      return { updatedAt: "", quote: null, color: null, paper: sibling?.paper ?? null, projectIds: sibling?.projectIds ?? [], ...note };
    };
    return written.map(entry).sort((left, right) => (rank.get(left.id) ?? 0) - (rank.get(right.id) ?? 0));
  }, [written]);
  const shown = useMemo(() => {
    const matching = new Set(filterNotes(all, filters));
    return all.filter((note) => note.id === openId || matching.has(note));
  }, [all, filters, openId]);
  const papers = useMemo(() => [...new Map(all.flatMap(({ paperId, paper }) => paperId && paper ? [[paperId, paper] as const] : []))]
    .sort(([, left], [, right]) => left.study.localeCompare(right.study)), [all]);
  const tags = useMemo(() => [...new Map(all.flatMap((note) => note.tags.map((tag) => [tag.toLowerCase(), tag] as const))).values()]
    .sort((left, right) => left.localeCompare(right)), [all]);
  const list = useGrowingList(shown, active);
  // Wide windows always show a note. Narrow ones show the list until a note is chosen.
  const opened = shown.find(({ id }) => id === chosen);
  const selected = opened ?? shown.at(0);

  function setFilter(key: keyof NoteFilters, value: string) {
    setFilters({ ...filters, [key]: value });
  }
  function write(note: WrittenNote) {
    setChosen(note.id);
    start(note);
  }
  function writeNew() {
    // Filters could hide the new note.
    setFilters(noFilters);
    write({ id: ulid(), paperId: null, highlightId: null, pageNumber: null, bodyMd: "", noteType: "free", sectionHint: null, aiWritten: false, tags: [] });
  }

  return (
    <main className="library notes-screen" data-open={!!opened}>
      <header className="page-heading">
        <h1>Notes</h1>
        {all.some((note) => !isBlank(note)) && <span className="page-count">{shown.length === all.length ? all.length : `${shown.length} of ${all.length}`}</span>}
        <div className="heading-actions">
          {shown.length > 0 && <a className="secondary-action" href={`/api/notes/all.md${active && `?${active}`}`} download>{active ? "Export these" : "Export"}</a>}
          <button type="button" className="primary-action" disabled={!notes.isSuccess} onClick={writeNew}><Plus size={16} aria-hidden="true" />New note</button>
        </div>
      </header>
      {notes.isPending && <p role="status">Loading notes…</p>}
      {notes.isError && (
        <p role="alert" className="reading-error">
          {notes.error.message}{" "}<button type="button" className="text-action" onClick={() => void notes.refetch()}>Retry</button>
        </p>
      )}
      {all.length > 0 && (
        <form className="notes-filters" role="search" aria-label="Notes" onSubmit={(event) => event.preventDefault()}>
          <label className="search-field">
            <Search size={17} aria-hidden="true" />
            <input type="search" aria-label="Search notes" placeholder="Search notes, quotes, and papers" value={filters.q} onChange={(event) => setFilter("q", event.target.value)} />
          </label>
          <select aria-label="Paper" value={filters.paper} onChange={(event) => setFilter("paper", event.target.value)}>
            <option value="">Any paper</option>
            <option value={noPaper}>No paper</option>
            {papers.map(([id, paper]) => <option value={id} key={id}>{paper.study}: {paper.title}</option>)}
          </select>
          {!!projects.data?.length && (
            <select aria-label="Project" value={filters.project} onChange={(event) => setFilter("project", event.target.value)}>
              <option value="">Any project</option>
              {projects.data.map(({ id, name }) => <option value={id} key={id}>{name}</option>)}
            </select>
          )}
          {tags.length > 0 && (
            <select aria-label="Tag" value={filters.tag} onChange={(event) => setFilter("tag", event.target.value)}>
              <option value="">Any tag</option>
              {tags.map((tag) => <option value={tag} key={tag}>{tag}</option>)}
            </select>
          )}
          {active && <button type="button" className="text-action" onClick={() => setFilters(noFilters)}>Clear</button>}
        </form>
      )}
      {notes.isSuccess && all.length === 0 && (
        <div className="empty-state">
          <h2>No notes yet</h2>
          <p>Select text in a paper and choose Note, or start here with an idea that isn’t tied to one paper.</p>
        </div>
      )}
      {problem && <p role="alert" className="reading-error">{problem}</p>}
      {notice && <NoteNotice {...notice} />}
      {offer && offer.id !== openId && (
        <DraftOffer key={offer.id} note={offer} done={() => setOffer(null)}
          save={async () => { await store.save(offer.id); return !store.current()[offer.id]; }} />
      )}
      {all.length > 0 && (
        <div className="notes-columns">
          <ul className="notes-index" aria-label="All notes">
            {list.shown.map((note) => (
              <li key={note.id}>
                <button type="button" aria-current={note.id === selected?.id ? "true" : undefined} onClick={() => setChosen(note.id)}>
                  <span>{plainText(note.bodyMd) || "New note"}</span>
                  <small>{source(note)}{["failed", "found"].includes(store.current()[note.id]?.state) && <em>Not saved</em>}</small>
                </button>
              </li>
            ))}
            {list.more && <li ref={list.end} aria-hidden="true" />}
            {all.length > 0 && shown.length === 0 && <li className="notes-none">No notes match. Try fewer filters or a different word.</li>}
          </ul>
          <div className="notes-reading">
            <button type="button" className="text-action notes-back" onClick={() => setChosen(null)}><ArrowLeft size={15} aria-hidden="true" />All notes</button>
            {selected && <NoteDetail key={selected.id} note={selected} parts={partsOf(selected)} start={() => write(selected)} />}
          </div>
        </div>
      )}
    </main>
  );
}
