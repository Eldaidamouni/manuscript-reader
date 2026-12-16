import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, ChevronRight } from "lucide-react";
import { useEffect, useState } from "react";
import { z } from "zod";
import { evidenceColumns } from "../shared/evidence";
import type { SummaryFieldKey } from "../shared/projects";
import { synthesisViewSchema, type Capsule, type SynthesisItem, type SynthesisView } from "../shared/synthesis";
import { aiSettingsKey } from "./aiRequest";
import Dialog from "./Dialog";
import { libraryJson, libraryRequest } from "./libraryRequest";
import { formatCost } from "./money";

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;
const openKey = (projectId: string) => `reader-across-papers:${projectId}`;

function readOpen(projectId: string) {
  try { return localStorage.getItem(openKey(projectId)) === "open"; } catch { return false; }
}

/** "Checked" or "Not checked", and "Abstract only" when a value was read from the abstract. */
const mark = ({ checked, abstractOnly }: { checked: boolean; abstractOnly: boolean }) =>
  `${checked ? "Checked" : "Not checked"}${abstractOnly ? " · Abstract only" : ""}`;

function CapsuleLine({ capsule }: { capsule: Capsule }) {
  return (
    <li>
      <a href={`/paper/${capsule.paperId}`}>{capsule.study}</a>{" "}
      {capsule.parts.length > 0 ? (
        <>
          {capsule.parts.map(({ key, text }) => <span key={key}><b>{evidenceColumns[key]}:</b> {text} </span>)}
          <small data-checked={capsule.checked}>{mark(capsule)}</small>
        </>
      ) : <small>{capsule.read ? "No values for these columns yet" : "Not read yet"}</small>}
    </li>
  );
}

function Statement({ item, canOpen, openCell, remove, busy }: {
  item: SynthesisItem; canOpen: (paperId: string) => boolean; openCell: (paperId: string, key: SummaryFieldKey) => void;
  remove: () => void; busy: boolean;
}) {
  return (
    <li>
      <p>{item.text}</p>
      {item.reason && <p className="help-text">Possible reason: {item.reason}</p>}
      <div className="across-statement-footer">
        {item.cites.map(({ paperId, field, study }) => {
          const open = canOpen(paperId);
          return (
            <button type="button" key={`${paperId}:${field}`} className="across-chip" aria-label={`${study}: ${evidenceColumns[field]}`}
              disabled={!open} title={open ? undefined : "This paper is not in the table now."} onClick={() => openCell(paperId, field)}>
              {study} · {evidenceColumns[field]}
            </button>
          );
        })}
        <small data-checked={item.checked}>{mark(item)}</small>
        <button type="button" className="text-action" disabled={busy} onClick={remove}>Remove</button>
      </div>
    </li>
  );
}

/**
 * "Across these papers": each paper in one line and what papers do not report, built by Reader from the table,
 * and Claude's comparison of the table's values, kept only where Reader can check it.
 */
export function AcrossPapers({ projectId, canOpen, openCell }: {
  projectId: string; canOpen: (paperId: string) => boolean; openCell: (paperId: string, key: SummaryFieldKey) => void;
}) {
  const queryClient = useQueryClient();
  const [expanded, setExpanded] = useState(() => readOpen(projectId));
  const [deleting, setDeleting] = useState(false);
  useEffect(() => {
    try { localStorage.setItem(openKey(projectId), expanded ? "open" : "closed"); } catch { /* The panel still works. */ }
  }, [projectId, expanded]);
  // Under the table's key, so a change to the table refreshes it.
  const queryKey = ["evidence", projectId, "synthesis"];
  const url = `/api/projects/${projectId}/synthesis`;
  const view = useQuery({
    queryKey, enabled: expanded, retry: false,
    queryFn: ({ signal }) => libraryRequest(url, synthesisViewSchema, { signal }),
  });
  const show = (data: SynthesisView) => queryClient.setQueryData(queryKey, data);
  const compare = useMutation({
    mutationFn: () => libraryRequest(url, synthesisViewSchema, libraryJson("POST", {})),
    onSuccess: (data) => { show(data); void queryClient.invalidateQueries({ queryKey: aiSettingsKey }); },
  });
  const removeItem = useMutation({
    mutationFn: (id: string) => libraryRequest(`${url}/items/${id}`, synthesisViewSchema, { method: "DELETE" }),
    onSuccess: show,
  });
  const deleteAll = useMutation({
    mutationFn: () => libraryRequest(url, z.unknown(), { method: "DELETE" }),
    onSuccess: () => { setDeleting(false); void queryClient.invalidateQueries({ queryKey }); },
  });

  const data = view.data;
  const comparison = data?.comparison ?? null;
  const plan = data?.compare;
  const cost = plan && plan.costMicros !== null ? ` (about ${formatCost(plan.costMicros)})` : "";
  const statements = (items: SynthesisItem[], label: string) => items.length > 0 && (
    <>
      <h4>{label}</h4>
      <ul className="across-statements" aria-label={label}>
        {items.map((item) => (
          <Statement key={item.id} item={item} canOpen={canOpen} openCell={openCell} busy={removeItem.isPending}
            remove={() => removeItem.mutate(item.id)} />
        ))}
      </ul>
    </>
  );

  return (
    <section className="across-papers" data-expanded={expanded}>
      <h2>
        <button type="button" className="across-toggle" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {expanded ? <ChevronDown size={16} aria-hidden="true" /> : <ChevronRight size={16} aria-hidden="true" />}Across these papers
        </button>
      </h2>
      {expanded && (
        <div role="region" aria-label="Across these papers" className="across-body">
          {view.isPending && <p role="status">Loading…</p>}
          {view.isError && <p role="alert" className="reading-error">{view.error.message}</p>}
          {data && (
            <>
              <h3>Each paper</h3>
              {data.capsules.length ? (
                <ul className="across-capsules" aria-label="Each paper">
                  {data.capsules.map((capsule) => <CapsuleLine key={capsule.paperId} capsule={capsule} />)}
                </ul>
              ) : <p className="help-text">No papers in the table.</p>}
              <p className="help-text">Built by Reader from the table: what it studies, data source, sample size and main result.</p>

              {data.gaps.length > 0 && (
                <>
                  <h3>Not reported by</h3>
                  <ul className="across-gaps" aria-label="Not reported by">
                    {data.gaps.map(({ key, papers }) => (
                      <li key={key}><b>{evidenceColumns[key]}:</b> {papers.map(({ study }) => study).join(", ")}</li>
                    ))}
                  </ul>
                </>
              )}

              <h3>Where they agree and differ</h3>
              {comparison ? (
                <>
                  <p className="help-text">
                    Built from {plural(comparison.papers, "paper", "papers")}: {[
                      plural(comparison.counts.checked, "checked value", "checked values"),
                      `${comparison.counts.unchecked} unchecked`,
                      ...comparison.counts.abstract ? [`${comparison.counts.abstract} from the abstract only`] : [],
                    ].join(", ")}. Writing still uses only values you check.
                  </p>
                  {comparison.stale && <p className="across-stale" role="status">The table has changed since this comparison. Compare again.</p>}
                  {comparison.overview && <p className="across-overview">{comparison.overview}</p>}
                  {statements(comparison.agree, "They agree")}
                  {statements(comparison.differ, "They differ")}
                  {!comparison.agree.length && !comparison.differ.length && (
                    <p className="help-text">No statements to show.</p>
                  )}
                  {comparison.dropped > 0 && (
                    <p className="help-text">
                      Reader left out {plural(comparison.dropped, "statement", "statements")} it could not check against the table.
                    </p>
                  )}
                  {removeItem.isError && <p role="alert" className="reading-error">{removeItem.error.message}</p>}
                </>
              ) : (
                <p className="help-text">
                  Claude compares the values in the table{plan?.papers ? ` for ${plural(plan.papers, "paper", "papers")}` : ""}, with their quotes,
                  never the papers’ text. Unchecked values are used and marked.
                </p>
              )}
              {plan && plan.skipped.length > 0 && (
                <p className="help-text">
                  Not sent, because of their AI access:{" "}
                  {plan.skipped.map(({ paperId, study, reason }, index) => (
                    <span key={paperId} title={reason}>{index ? ", " : ""}{study}</span>
                  ))}.
                </p>
              )}
              {plan?.blocked && <p className="help-text">{plan.blocked}</p>}
              {compare.isPending && <p role="status">Claude is comparing {plural(plan?.papers ?? 0, "paper", "papers")}…</p>}
              {compare.isError && <p role="alert" className="reading-error">{compare.error.message}</p>}
              <div className="across-actions">
                <button type="button" className="secondary-action" disabled={!!plan?.blocked || compare.isPending} onClick={() => compare.mutate()}>
                  {compare.isPending ? "Comparing…" : `${comparison ? "Compare again" : "Compare papers"}${cost}`}
                </button>
                {comparison && (
                  <button type="button" className="text-action" disabled={compare.isPending} onClick={() => setDeleting(true)}>Delete comparison</button>
                )}
              </div>
            </>
          )}
        </div>
      )}
      {deleting && (
        <Dialog title="Delete comparison" close={() => setDeleting(false)} busy={deleteAll.isPending}>
          <div className="dialog-form">
            <p>Delete this comparison? The table does not change. You can compare the papers again{cost}.</p>
            {deleteAll.isError && <p role="alert" className="reading-error">{deleteAll.error.message}</p>}
            <div className="dialog-actions">
              <button type="button" className="secondary-action" disabled={deleteAll.isPending} onClick={() => setDeleting(false)}>Cancel</button>
              <button type="button" className="primary-action" disabled={deleteAll.isPending} onClick={() => deleteAll.mutate()}>
                {deleteAll.isPending ? "Deleting…" : "Delete"}
              </button>
            </div>
          </div>
        </Dialog>
      )}
    </section>
  );
}
