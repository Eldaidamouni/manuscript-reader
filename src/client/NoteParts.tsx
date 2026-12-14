import { useQuery } from "@tanstack/react-query";
import { Ellipsis, FileText, Quote, Tag, Telescope, Trash2, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { MouseEvent, ReactNode } from "react";
import { sectionHintSchema } from "../shared/library";
import type { Note } from "../shared/library";
import { noteEntrySchema } from "../shared/notes";
import { sectionLabels } from "./labels";
import { libraryRequest } from "./libraryRequest";
import MarkdownEditor from "./MarkdownEditor";
import type { NoteFields } from "./noteEdits";
import type { useNoteWriting } from "./noteWriting";
import { useMenu } from "./useMenu";

export type NoteParts = ReturnType<ReturnType<typeof useNoteWriting>["partsOf"]>;

function AddTag({ tags, add, done }: { tags: string[]; add: (tags: string[]) => void; done: () => void }) {
  const [text, setText] = useState<string | null>(null);
  const known = useQuery({
    queryKey: ["notes", "all"],
    queryFn: ({ signal }) => libraryRequest("/api/notes/all", noteEntrySchema.array(), { signal }),
    enabled: text !== null,
    retry: false,
  });
  if (text === null) return <button type="button" className="note-chip" onClick={() => setText("")}><Tag size={13} aria-hidden="true" />Add tag</button>;
  const has = (list: string[], tag: string) => list.some((item) => item.toLowerCase() === tag.toLowerCase());
  const suggestions = [...new Set(known.data?.flatMap((note) => note.tags))].filter((tag) => !has(tags, tag)).sort((left, right) => left.localeCompare(right));
  const take = (value: string) => {
    const next = [...tags];
    for (const tag of value.split(",").map((part) => part.trim())) if (tag && !has(next, tag) && next.length < 100) next.push(tag);
    if (next.length > tags.length) add(next);
  };
  return (
    <>
      <input className="note-chip" aria-label="New tag" list="note-tags" autoFocus maxLength={100} value={text} placeholder="Tag"
        onChange={({ target: { value } }) => {
          const end = value.lastIndexOf(",");
          if (end >= 0) take(value.slice(0, end));
          setText(value.slice(end + 1).trimStart());
        }}
        onBlur={() => { take(text); setText(null); }}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            take(text);
            setText("");
          } else if (event.key === "Escape") {
            // Only the field closes. The note stays open.
            event.stopPropagation();
            setText(null);
            done();
          }
        }} />
      <datalist id="note-tags">{suggestions.map((tag) => <option value={tag} key={tag} />)}</datalist>
    </>
  );
}

/** The text of a note with its tags and section. It saves itself. */
function NoteWriter({ note, change, finish }: { note: Note; change: (fields: NoteFields) => void; finish: () => void }) {
  const form = useRef<HTMLFormElement>(null);
  /** A control that disappears would leave the focus on the page, where Cmd+Z undoes highlights. */
  const backToText = () => form.current?.querySelector<HTMLElement>(".cm-content")?.focus();
  return (
    <form className="note-writer" ref={form} onSubmit={(event) => { event.preventDefault(); finish(); }}
      onKeyDown={(event) => {
        // With a menu open, Escape closes only the menu. Safari leaves the focus in the text when the menu is clicked.
        if (event.key === "Escape" && !document.querySelector(".note-menu[open]")) finish();
      }}>
      <MarkdownEditor value={note.bodyMd} onChange={(bodyMd) => change({ bodyMd })} disabled={false} placeholder="Write a note…" />
      <div className="note-chips">
        {note.tags.map((tag) => (
          <span className="note-chip" key={tag}>{tag}
            <button type="button" aria-label={`Remove tag ${tag}`} onClick={() => { change({ tags: note.tags.filter((item) => item !== tag) }); backToText(); }}><X size={12} aria-hidden="true" /></button>
          </span>
        ))}
        <AddTag tags={note.tags} add={(tags) => change({ tags })} done={backToText} />
        <select className="note-chip" aria-label="Manuscript section" value={note.sectionHint ?? ""}
          onChange={({ target: { value } }) => change({ sectionHint: value ? sectionHintSchema.parse(value) : null })}>
          <option value="">{note.sectionHint ? "No section" : "Section"}</option>
          {sectionHintSchema.options.map((value) => <option value={value} key={value}>{sectionLabels[value]}</option>)}
        </select>
      </div>
    </form>
  );
}

/** A note as it is read. A click on the text starts writing. */
export function NoteContent({ parts: { note, edit, open, change, finish, save, keep, discard }, start, children }: { parts: NoteParts; start: () => void; children: ReactNode }) {
  function clickText(event: MouseEvent) {
    // Text can still be selected and copied without opening the note.
    if ((event.target as Element).closest("button") || window.getSelection()?.isCollapsed === false) return;
    start();
  }
  return (
    <>
      {open ? <NoteWriter note={note} change={change} finish={finish} /> : (
        <>
          <div className="note-text" onClick={clickText}>{children}</div>
          <button type="button" className="text-action note-edit" onClick={start}>Edit note</button>
          {note.tags.length > 0 && <div className="note-chips" aria-label="Tags">{note.tags.map((tag) => <span className="note-chip" key={tag}>{tag}</span>)}</div>}
        </>
      )}
      {edit?.state === "failed" && (
        <p className="reading-error" role="alert">Not saved. {edit.error} Your text is kept in this browser.{" "}
          <button type="button" className="text-action" onClick={save}>Try again</button></p>
      )}
      {edit?.state === "found" && (
        <p className="note-found">This text was not saved.{" "}
          <button type="button" className="text-action" onClick={keep}>Keep</button>{" "}
          <button type="button" className="text-action" onClick={discard}>Discard</button></p>
      )}
    </>
  );
}

/** Whether the open note is saved. */
export const savingLabel = ({ note, edit, open, saved }: NoteParts) => !open ? ""
  : (edit?.state === "typing" && note.bodyMd.trim()) || edit?.state === "saving" ? "Saving…" : !edit && saved ? "Saved" : "";

/** What is done less often. */
export function NoteMenu({ remove, turnIntoClaim, lookup, changePaper }: { remove: () => void; turnIntoClaim?: () => void; lookup?: () => void; changePaper?: () => void }) {
  const menu = useMenu();
  const choose = (action: () => void) => () => {
    if (menu.current) menu.current.open = false;
    action();
  };
  return (
    <details className="menu note-menu" ref={menu}>
      <summary className="icon-action" aria-label="More actions for this note" title="More"><Ellipsis size={16} aria-hidden="true" /></summary>
      <nav>
        {turnIntoClaim && <button type="button" onClick={choose(turnIntoClaim)}><Quote size={15} aria-hidden="true" />Turn into claim</button>}
        {lookup && <button type="button" onClick={choose(lookup)}><Telescope size={15} aria-hidden="true" />PubMed searches</button>}
        {changePaper && <button type="button" onClick={choose(changePaper)}><FileText size={15} aria-hidden="true" />Change paper</button>}
        {(turnIntoClaim ?? lookup ?? changePaper) && <hr />}
        <button type="button" className="danger" onClick={choose(remove)}><Trash2 size={15} aria-hidden="true" />Delete note</button>
      </nav>
    </details>
  );
}

/** What a note says about itself besides its text. */
export const noteLabels = (note: Note) => [
  note.noteType === "claim" ? "Claim" : note.noteType === "question" ? "Question" : "", note.aiWritten ? "AI-written" : "",
].filter(Boolean);

/** A claim already holds its quotation. */
export const showsQuote = (note: Note) => !(note.noteType === "claim" && note.bodyMd.startsWith(">"));

export function NoteNotice({ text, undo }: { text: string; undo: () => void }) {
  // The deleted note had the focus. Undo takes it, unless the reader has gone on to something else.
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (document.activeElement === document.body) button.current?.focus();
  }, [text]);
  return (
    <div className="notes-notice" onKeyDown={(event) => {
      if (event.key.toLowerCase() !== "z" || !(event.metaKey || event.ctrlKey) || event.shiftKey) return;
      // The paper has its own undo, for highlights.
      event.preventDefault();
      event.stopPropagation();
      undo();
    }}>
      <span role="status">{text}</span>
      <button type="button" className="text-action" ref={button} onClick={undo}>Undo</button>
    </div>
  );
}
