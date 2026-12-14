import { useEffect, useRef, useState } from "react";
import type { LibraryHighlight } from "../shared/library";
import { sectionLabels } from "./labels";
import Markdown from "./Markdown";
import { swatches } from "./MarkerTool";
import { NoteContent, noteLabels, NoteMenu, savingLabel, showsQuote, type NoteParts } from "./NoteParts";

function NoteBody({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const long = text.length > 320 || text.split("\n").length > 7;
  return (
    <>
      <div className="note-preview" data-clipped={long && !open}><Markdown text={text} /></div>
      {long && <button type="button" className="text-action" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? "Show less" : "Show more"}</button>}
    </>
  );
}

/** A note in the panel beside its paper. */
export default function NoteCard({ parts, highlight, start, jump, lookup }: {
  parts: NoteParts; highlight?: LibraryHighlight; start: () => void; jump?: () => void; lookup?: () => void;
}) {
  const { note, open, claim } = parts;
  const card = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (open) void card.current?.scrollIntoView({ block: "nearest" });
  }, [open]);
  const place = note.pageNumber ? `Page ${note.pageNumber}` : "Whole paper";
  const quoted = highlight && showsQuote(note) ? highlight : undefined;
  return (
    <li className="note-card" data-open={open} data-note={note.id} ref={card}>
      <header>
        {highlight && <i className="highlight-dot" style={{ background: swatches[highlight.color] }} />}
        {jump ? <button type="button" className="text-action" onClick={jump}>{place}</button> : <b>{place}</b>}
        {[!open && note.sectionHint ? sectionLabels[note.sectionHint] : "", ...noteLabels(note)].filter(Boolean).map((label) => <span key={label}>{label}</span>)}
        <small>{savingLabel(parts)}</small>
        <NoteMenu remove={parts.remove} lookup={lookup} turnIntoClaim={highlight && claim(highlight.kind === "text" ? highlight.quote : null)} />
      </header>
      {quoted && (
        <blockquote style={{ borderColor: swatches[quoted.color] }} title={jump && "Show in the paper"} onClick={jump}>
          {quoted.kind === "text" ? quoted.quote : <img src={quoted.imageDataUrl} alt={`Marked area on page ${quoted.pageNumber}`} />}
        </blockquote>
      )}
      <NoteContent parts={parts} start={start}><NoteBody text={note.bodyMd} /></NoteContent>
    </li>
  );
}
