import { useIsMutating, useMutation, useQueryClient } from "@tanstack/react-query";
import { evidenceKeys } from "../shared/evidence";
import type { Paper } from "../shared/library";
import { paperSummarySchema } from "../shared/projects";
import { libraryJson, libraryRequest } from "./libraryRequest";
import SummaryField, { usePaperSummary } from "./SummaryField";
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
  const pending = save.isPending || suggesting;
  const hasSuggestions = Object.values(summary.data?.fields ?? {}).some((field) => field?.status === "ai_suggested");
  const canSuggest = !!paper.fileSha256 && paper.hasTextLayer && paper.aiPolicy !== "no_ai";

  return (
    <section className="notes-panel summary-panel" aria-label="Structured summary">
      <h2>Structured summary</h2>
      <button type="button" className="secondary-action" disabled={!canSuggest || pending || !summary.isSuccess}
        onClick={() => { save.reset(); suggest.mutate(); }}>
        {suggesting ? "Reading the paper…" : hasSuggestions ? "Suggest again" : "Suggest from paper"}
      </button>
      <p className="project-meta">Claude fills in what the paper reports. Check each value against its quotes, then confirm it.
        Only confirmed values are used in manuscript drafts.{hasSuggestions && " Suggesting again replaces values you haven’t confirmed."}</p>
      {!canSuggest && <p className="project-meta">Suggestions require a selectable PDF and permission to use AI.</p>}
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
          onEdit={(text) => setEdits({ ...edits, [key]: text })}
          onSave={(field) => { suggest.reset(); save.mutate({ key, field }); }} onJumpToPage={onJumpToPage} />
      ))}
    </section>
  );
}
