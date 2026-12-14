import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { paperSummarySchema, summaryFieldLabels } from "../shared/projects";
import type { SummaryFieldKey, SummaryFields } from "../shared/projects";
import { libraryJson, libraryRequest } from "./libraryRequest";
import type { Passage } from "./passage";
import { readUnsaved, writeUnsaved } from "./unsaved";
import "./ai.css";
import "./projects.css";

type Edits = Partial<Record<SummaryFieldKey, string>>;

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
      setEdits((current) => {
        const next = { ...current };
        delete next[request.key];
        return next;
      });
    },
  });
  return { queryKey, url, summary, edits, setEdits, save };
}

export default function SummaryField({ fieldKey: key, saved, edit, onEdit, onSave, onJumpToPage, disabled, wide = false }: {
  fieldKey: SummaryFieldKey;
  saved: SummaryFields[SummaryFieldKey];
  edit: string | undefined;
  onEdit: (text: string) => void;
  onSave: (field: NonNullable<SummaryFields[SummaryFieldKey]>) => void;
  /** A quotation also gives its position among the field's quotations. */
  onJumpToPage: (pageNumber: number, passage?: Passage, index?: number) => void;
  disabled: boolean;
  /** Shown alone in a dialog, where confirming is the main action. */
  wide?: boolean;
}) {
  const edited = edit !== undefined;
  const text = edit ?? saved?.text ?? "";
  const label = summaryFieldLabels[key];
  const confirmed = !edited && saved?.status === "confirmed";
  const suggested = !edited && saved?.status === "ai_suggested";
  const pageNumber = saved?.pageNumber ?? null;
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
        {pageNumber && !saved?.evidence?.length && (
          <button type="button" className="text-action" onClick={() => onJumpToPage(pageNumber)}>
            Page {pageNumber}
          </button>
        )}
      </div>
      {suggested && saved?.warning && <p className="summary-warning">{saved.warning}</p>}
      {!!saved?.evidence?.length && (
        <details className="summary-evidence" open={!confirmed} key={saved.status}>
          <summary>{saved.evidence.length === 1 ? "Quote from the paper" : `${saved.evidence.length} quotes from the paper`}</summary>
          {saved.evidence.map(({ quote, pageNumber: page }, index) => (
            <blockquote key={index}>
              {quote}{" "}
              <button type="button" className="ai-page-reference" aria-label={`Page ${page}`} onClick={() => onJumpToPage(page, { quotes: [quote], numbers: [] }, index)}>p. {page}</button>
            </blockquote>
          ))}
        </details>
      )}
      <div className="summary-cell-actions">
        {!confirmed && (
          <button type="button" className={wide ? "primary-action" : "secondary-action"} aria-label={`Confirm ${label}`} disabled={disabled || !text.trim()}
            onClick={() => onSave({ text: text.trim(), status: "confirmed", pageNumber })}>
            Confirm
          </button>
        )}
        {(saved?.text || edited) && (
          <button type="button" className="text-action" aria-label={`Clear ${label}`} disabled={disabled}
            onClick={() => onSave({ text: "", status: "empty", pageNumber: null })}>
            Clear
          </button>
        )}
      </div>
    </div>
  );
}
