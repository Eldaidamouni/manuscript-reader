import { useIsMutating, useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { evidenceKeys } from "../shared/evidence";
import type { Paper } from "../shared/library";
import { paperSummarySchema } from "../shared/projects";
import { libraryJson, libraryRequest } from "./libraryRequest";
import Dialog from "./Dialog";
import SummaryField, { usePaperSummary, without } from "./SummaryField";
import type { Passage } from "./passage";

export default function PaperSummary({ paper, active, onJumpToPage }: {
  paper: Paper;
  active: boolean;
  onJumpToPage: (pageNumber: number, passage?: Passage) => void;
}) {
  const queryClient = useQueryClient();
  const { queryKey, url, summary, edits, setEdits, save } = usePaperSummary(paper.id, active);
  const suggesting = useIsMutating({ mutationKey: ["suggest-summary", paper.id] }) > 0;
  const suggest = useMutation({
    mutationKey: ["suggest-summary", paper.id],
    mutationFn: () => libraryRequest(`${url}/suggest`, paperSummarySchema, libraryJson("POST", {})),
    onSuccess: (saved) => {
      queryClient.setQueryData(queryKey, saved);
      void queryClient.invalidateQueries({ queryKey: ["evidence"] });
    },
  });
  const [clearing, setClearing] = useState(false);
  // Remove this paper's unchecked values; checked ones stay, and each removed one can be restored.
  const clear = useMutation({
    mutationFn: () => libraryRequest(`${url}/suggestions`, paperSummarySchema, { method: "DELETE" }),
    onSuccess: (saved) => {
      queryClient.setQueryData(queryKey, saved);
      void queryClient.invalidateQueries({ queryKey: ["evidence"] });
      setClearing(false);
    },
  });
  const pending = save.isPending || suggesting || clear.isPending;
  const suggestions = Object.values(summary.data?.fields ?? {}).filter((field) => field?.status === "ai_suggested").length;
  const hasSuggestions = suggestions > 0;
  // A paper without searchable text is read from its abstract.
  const fromAbstract = !(paper.fileSha256 && paper.hasTextLayer) && !!paper.abstract?.trim();
  const canSuggest = (!!paper.fileSha256 && paper.hasTextLayer || fromAbstract) && paper.aiPolicy !== "no_ai";

  return (
    <section className="notes-panel summary-panel" aria-label="Structured summary">
      <h2>Structured summary</h2>
      <button type="button" className="secondary-action" disabled={!canSuggest || pending || !summary.isSuccess}
        onClick={() => { save.reset(); suggest.mutate(); }}>
        {suggesting ? `Reading the ${fromAbstract ? "abstract" : "paper"}…` : hasSuggestions ? "Suggest again" : fromAbstract ? "Suggest from abstract" : "Suggest from paper"}
      </button>
      <p className="project-meta">Claude fills in what the paper reports. Check each value against its quotes, then confirm it.
        Only confirmed values are used in manuscript drafts.{hasSuggestions && " Suggesting again replaces values you haven’t confirmed."}</p>
      {hasSuggestions && (
        <button type="button" className="text-action" disabled={pending} onClick={() => { clear.reset(); setClearing(true); }}>
          Remove Claude’s unchecked values ({suggestions})
        </button>
      )}
      {fromAbstract && canSuggest && <p className="project-meta">This paper has no searchable PDF, so Claude reads its abstract. Check each value against the full paper.</p>}
      {!canSuggest && <p className="project-meta">Suggestions require a selectable PDF or an abstract, and permission to use AI.</p>}
      {clearing && (
        <Dialog title="Remove Claude’s unchecked values" close={() => setClearing(false)} busy={clear.isPending}>
          <div className="dialog-form">
            <p>Remove {suggestions} {suggestions === 1 ? "value" : "values"} Claude suggested for this paper? Values you checked stay.</p>
            <p className="help-text">The values leave this paper’s evidence table rows in every project. Each one can be restored here.</p>
            {clear.isError && <p role="alert" className="reading-error">{clear.error.message}</p>}
            <div className="dialog-actions">
              <button type="button" className="secondary-action" disabled={clear.isPending} onClick={() => setClearing(false)}>Cancel</button>
              <button type="button" className="primary-action" disabled={clear.isPending} onClick={() => clear.mutate()}>
                {clear.isPending ? "Removing…" : "Remove"}
              </button>
            </div>
          </div>
        </Dialog>
      )}
      {summary.isPending && <p role="status">Loading summary…</p>}
      {summary.isError && (
        <p role="alert" className="reading-error">
          {summary.error.message}{" "}
          <button type="button" className="text-action" onClick={() => void summary.refetch()}>Retry</button>
        </p>
      )}
      {(save.error || suggest.error) && <p role="alert" className="reading-error">{save.error?.message ?? suggest.error?.message}</p>}
      {summary.data && evidenceKeys.map((key) => (
        <SummaryField key={key} fieldKey={key} saved={summary.data.fields[key]} edit={edits[key]} disabled={pending}
          onEdit={(text) => setEdits({ ...edits, [key]: text })} onDiscard={() => setEdits(without(edits, key))}
          onSave={(field) => { suggest.reset(); save.mutate({ key, field }); }} onJumpToPage={onJumpToPage} />
      ))}
    </section>
  );
}
