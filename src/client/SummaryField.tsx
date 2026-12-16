import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState, type ReactNode } from "react";
import { numberPointers, paperSummarySchema, summaryFieldLabels } from "../shared/projects";
import type { SummaryFieldKey, SummaryFields } from "../shared/projects";
import { libraryJson, libraryRequest } from "./libraryRequest";
import type { Passage } from "./passage";
import { readUnsaved, writeUnsaved } from "./unsaved";
import "./ai.css";
import "./projects.css";

type Edits = Partial<Record<SummaryFieldKey, string>>;

/** The edits without one field's. */
export function without(edits: Edits, key: SummaryFieldKey): Edits {
  const next = { ...edits };
  delete next[key];
  return next;
}

/** One paper's summary and the edits to it that are not saved yet. The Summary tab and the evidence table share it. */
export function usePaperSummary(paperId: string, enabled = true) {
  const queryClient = useQueryClient();
  const queryKey = ["paper-summary", paperId];
  const url = `/api/papers/${paperId}/summary`;
  const [edits, setEdits] = useState<Edits>(() => readUnsaved<Edits>(`summary:${paperId}`) ?? {});
  useEffect(() => writeUnsaved(`summary:${paperId}`, edits), [paperId, edits]);
  const summary = useQuery({
    queryKey,
    queryFn: ({ signal }) => libraryRequest(url, paperSummarySchema, { signal }),
    enabled,
    retry: false,
  });
  const save = useMutation({
    mutationFn: ({ key, field }: { key: SummaryFieldKey; field: NonNullable<SummaryFields[SummaryFieldKey]> }) =>
      libraryRequest(url, paperSummarySchema, libraryJson("PUT", { fields: { [key]: field } })),
    onSuccess: (saved, request) => {
      queryClient.setQueryData(queryKey, saved);
      void queryClient.invalidateQueries({ queryKey: ["evidence"] });
      setEdits((current) => without(current, request.key));
    },
  });
  return { queryKey, url, summary, edits, setEdits, save };
}

/** A note about a value's numbers, with each page it names as a link to that page. */
function NumberNote({ warning, onJumpToPage }: { warning: string; onJumpToPage: (pageNumber: number, passage?: Passage) => void }) {
  let at = 0;
  const parts: ReactNode[] = [];
  for (const { numbers, pageNumber, start, end } of numberPointers(warning)) {
    parts.push(warning.slice(at, start));
    parts.push(
      <button key={start} type="button" className="ai-page-reference" aria-label={`${numbers.join(" and ")} on page ${pageNumber}`}
        // The page marks digits only, so a negative number is looked for without its sign.
        onClick={() => onJumpToPage(pageNumber, { quotes: [], numbers: numbers.map((number) => number.replace(/^-/u, "")) })}>
        {warning.slice(start, end)}
      </button>,
    );
    at = end;
  }
  parts.push(warning.slice(at));
  return <p className="summary-warning">{parts}</p>;
}

export default function SummaryField({ fieldKey: key, saved, edit, onEdit, onDiscard, onSave, onJumpToPage, disabled, wide = false }: {
  fieldKey: SummaryFieldKey;
  saved: SummaryFields[SummaryFieldKey];
  edit: string | undefined;
  onEdit: (text: string) => void;
  /** Drop the edit that is not saved, back to the saved value. */
  onDiscard: () => void;
  onSave: (field: NonNullable<SummaryFields[SummaryFieldKey]>) => void;
  /** A quotation also gives its position among the field's quotations. */
  onJumpToPage: (pageNumber: number, passage?: Passage, index?: number) => void;
  disabled: boolean;
  /** Shown alone in a dialog, where confirming is the main action. */
  wide?: boolean;
}) {
  const edited = edit !== undefined;
  // A removed value is kept below the field, so the reader can restore it or write their own.
  const removed = saved?.status === "dismissed" ? saved : undefined;
  const text = edit ?? (removed ? "" : saved?.text ?? "");
  const label = summaryFieldLabels[key];
  const confirmed = !edited && saved?.status === "confirmed";
  const suggested = !edited && saved?.status === "ai_suggested";
  const pageNumber = removed ? null : saved?.pageNumber ?? null;
  const quotes = removed ? [] : saved?.evidence ?? [];
  return (
    <div className="summary-cell">
      <label className="form-field">
        {label}
        <textarea rows={Math.min(24, Math.max(2, Math.ceil(text.length / (wide ? 75 : 32))))} value={text} maxLength={20_000} disabled={disabled}
          onChange={(event) => onEdit(event.target.value)} />
      </label>
      <div className="summary-cell-meta">
        {edited && <span className="reading-badge">Edited, not confirmed</span>}
        {confirmed && <span className="status-label" data-status="done">Confirmed</span>}
        {suggested && <span className="reading-badge summary-suggestion">AI suggested</span>}
        {!removed && saved?.source === "abstract" && <span className="reading-badge">From the abstract</span>}
        {pageNumber && !quotes.length && (
          <button type="button" className="text-action" onClick={() => onJumpToPage(pageNumber)}>
            Page {pageNumber}
          </button>
        )}
      </div>
      {suggested && saved?.warning && <NumberNote warning={saved.warning} onJumpToPage={onJumpToPage} />}
      {!!quotes.length && (
        <details className="summary-evidence" open={!confirmed} key={saved?.status}>
          <summary>{quotes.length === 1 ? `Quote from the ${saved?.source === "abstract" ? "abstract" : "paper"}`
            : `${quotes.length} quotes from the ${saved?.source === "abstract" ? "abstract" : "paper"}`}</summary>
          {quotes.map(({ quote, pageNumber: page }, index) => (
            <blockquote key={index}>
              {quote}{" "}
              {/* A quote from the abstract has no page to open. */}
              {page === null ? <span className="summary-source">Abstract</span> : (
                <button type="button" className="ai-page-reference" aria-label={`Page ${page}`} onClick={() => onJumpToPage(page, { quotes: [quote], numbers: [] }, index)}>p. {page}</button>
              )}
            </blockquote>
          ))}
        </details>
      )}
      {removed && (
        <div className="summary-removed">
          <p><strong>Removed value</strong>{removed.removedFrom === "confirmed" ? " (you had checked it)" : " (Claude’s suggestion)"}</p>
          <p className="summary-removed-text">{removed.text}</p>
          <button type="button" className="secondary-action" aria-label={`Restore ${label}`} disabled={disabled}
            onClick={() => onSave({ text: removed.text, status: removed.removedFrom ?? "ai_suggested", pageNumber: removed.pageNumber })}>
            Restore
          </button>
        </div>
      )}
      <div className="summary-cell-actions">
        {!confirmed && (!removed || edited) && (
          <button type="button" className={wide ? "primary-action" : "secondary-action"} aria-label={`Confirm ${label}`} disabled={disabled || !text.trim()}
            onClick={() => onSave({ text: text.trim(), status: "confirmed", pageNumber })}>
            Confirm
          </button>
        )}
        {(confirmed || suggested) && saved && (
          // Remove keeps the value, so it can be restored. Nothing here deletes it.
          <button type="button" className="text-action" aria-label={`Remove ${label}`} disabled={disabled}
            onClick={() => onSave({ text: saved.text, status: "dismissed", pageNumber: saved.pageNumber })}>
            Remove
          </button>
        )}
        {edited && (
          <button type="button" className="text-action" aria-label={`Undo edit of ${label}`} disabled={disabled} onClick={onDiscard}>
            Undo edit
          </button>
        )}
      </div>
    </div>
  );
}
