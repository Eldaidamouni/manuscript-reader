import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, ChevronDown, Sparkles } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  evidenceColumns, evidenceKeys, evidenceProgressSchema, evidenceRowSchema, evidenceSorts, evidenceSortSchema, isFillable,
} from "../shared/evidence";
import type { EvidenceRow } from "../shared/evidence";
import { projectSchema, suggestionLabel } from "../shared/projects";
import type { SummaryFieldKey } from "../shared/projects";
import { aiSettingsKey } from "./aiRequest";
import Dialog from "./Dialog";
import { readView, valuesToConfirm, viewKey } from "./evidenceView";
import { libraryJson, libraryRequest } from "./libraryRequest";
import { formatCost } from "./money";
import { navigate, replaceUrl } from "./navigation";
import SummaryField, { usePaperSummary } from "./SummaryField";
import { useGrowingList } from "./useGrowingList";
import "./evidence.css";

const papersText = (count: number) => `${count} ${count === 1 ? "paper" : "papers"}`;

type OpenCell = { row: EvidenceRow; column: SummaryFieldKey };

function CellDialog({ cell: { row, column }, next, close }: { cell: OpenCell; next: (() => void) | null; close: () => void }) {
  const { summary, edits, setEdits, save } = usePaperSummary(row.paperId);
  return (
    <Dialog title={`${evidenceColumns[column]}: ${row.study}`} close={close} busy={save.isPending} wide>
      <p className="evidence-cell-title"><a href={`/paper/${row.paperId}`}>{row.title}</a></p>
      {summary.isPending && <p role="status">Loading…</p>}
      {(summary.error || save.error) && <p role="alert" className="reading-error">{summary.error?.message ?? save.error?.message}</p>}
      {summary.data && (
        <SummaryField wide fieldKey={column} saved={summary.data.fields[column]} edit={edits[column]} disabled={save.isPending}
          onEdit={(text) => setEdits({ ...edits, [column]: text })} onSave={(field) => save.mutate({ key: column, field })}
          onJumpToPage={(pageNumber, _passage, index) =>
            navigate(`/paper/${row.paperId}?page=${pageNumber}${index === undefined ? "" : `&evidence=${column}.${index}`}`)} />
      )}
      <div className="dialog-actions">
        {next && <button type="button" className="secondary-action" disabled={save.isPending} onClick={next}>Next unconfirmed value</button>}
        <button type="button" className="secondary-action" disabled={save.isPending} onClick={close}>Done</button>
      </div>
    </Dialog>
  );
}

function FillDialog({ rows, columns, close, started }: {
  rows: EvidenceRow[]; columns: SummaryFieldKey[]; close: () => void; started: () => void;
}) {
  const fields = columns.filter(isFillable);
  const incomplete = rows.filter(({ cells }) => fields.some((key) => !cells[key]));
  const readable = incomplete.filter(({ blocked }) => !blocked);
  const skipped = incomplete.filter(({ blocked }) => blocked);
  const costs = readable.map(({ costMicros }) => costMicros);
  const cost = costs.includes(null) ? null : costs.reduce<number>((sum, value) => sum + (value ?? 0), 0);
  const start = useMutation({
    mutationFn: () => libraryRequest("/api/evidence/fill", evidenceProgressSchema, libraryJson("POST", {
      paperIds: readable.map(({ paperId }) => paperId), fields,
    })),
    onSuccess: () => { started(); close(); },
  });
  return (
    <Dialog title="Fill blank cells" close={close} busy={start.isPending}>
      <div className="dialog-form">
        {readable.length > 0 ? (
          <>
            <p>Claude will read {papersText(readable.length)} and fill the blank cells in the columns shown.{" "}
              {cost === null ? "Reader doesn’t know this model’s price." : `This will cost about ${formatCost(cost)}.`}</p>
            <p className="help-text">Your existing values won’t change. New values are suggestions: click one to check it against its quotes and confirm it.</p>
          </>
        ) : <p>{incomplete.length ? "Claude can’t read any of the papers with blank cells." : "There are no blank cells to fill in these columns."}</p>}
        {skipped.length > 0 && (
          <details className="evidence-skipped" open={!readable.length}>
            <summary>{papersText(skipped.length)} will be skipped</summary>
            <ul>{skipped.map((row) => <li key={row.paperId}><a href={`/paper/${row.paperId}`}>{row.study}</a><small>{row.blocked}</small></li>)}</ul>
          </details>
        )}
        {start.isError && <p role="alert" className="reading-error">{start.error.message}</p>}
        <div className="dialog-actions">
          <button type="button" className="secondary-action" disabled={start.isPending} onClick={close}>{readable.length ? "Cancel" : "Close"}</button>
          {readable.length > 0 && (
            <button type="button" className="primary-action" disabled={start.isPending} onClick={() => start.mutate()}>
              {start.isPending ? "Starting…" : `Read ${papersText(readable.length)}`}
            </button>
          )}
        </div>
      </div>
    </Dialog>
  );
}

const progressKey = ["evidence-fill"];

function FillProgress() {
  const queryClient = useQueryClient();
  const [hidden, setHidden] = useState(false);
  const progress = useQuery({
    queryKey: progressKey,
    queryFn: ({ signal }) => libraryRequest("/api/evidence/fill", evidenceProgressSchema, { signal }),
    retry: false,
    refetchInterval: ({ state }) => state.data?.running ? 1000 : false,
  });
  const stop = useMutation({
    mutationFn: () => libraryRequest("/api/evidence/fill/stop", evidenceProgressSchema, libraryJson("POST", {})),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: progressKey }),
  });
  const { running = false, done = 0, total = 0, current, failures = [], stopped } = progress.data ?? {};
  const seen = useRef("");
  useEffect(() => {
    // Show each paper's values as they arrive.
    const state = `${running}:${done}`;
    if (seen.current && seen.current !== state) {
      void queryClient.invalidateQueries({ queryKey: ["evidence"] });
      void queryClient.invalidateQueries({ queryKey: ["paper-summary"] });
      void queryClient.invalidateQueries({ queryKey: aiSettingsKey });
    }
    seen.current = state;
    if (running) setHidden(false);
  }, [running, done, queryClient]);

  if (running) return (
    <div className="evidence-progress" role="status">
      <span className="chat-dots" aria-hidden="true"><i /><i /><i /></span>
      <span>Reading {current ?? "the next paper"} ({Math.min(done + 1, total)} of {total}). You can leave this page.</span>
      <button type="button" className="text-action" disabled={stop.isPending} onClick={() => stop.mutate()}>{stop.isPending ? "Stopping…" : "Stop"}</button>
    </div>
  );
  if (!total || hidden) return null;
  return (
    <div className="evidence-progress" role="status" data-problem={!!stopped || failures.length > 0}>
      <div>
        <span>{stopped ? `Stopped after ${done} of ${papersText(total)}. ${stopped}` : `Finished reading ${papersText(total)}.`}</span>
        {!stopped && failures.length > 0 && <ul>{failures.map(({ paperId, study, error }) => <li key={paperId}>{study}: {error}</li>)}</ul>}
      </div>
      <button type="button" className="text-action" onClick={() => setHidden(true)}>Hide</button>
    </div>
  );
}

/** The table on its own screen, or inside a project when projectId is given. */
export function EvidenceTable({ projectId: fixedProject }: { projectId?: string }) {
  const queryClient = useQueryClient();
  const [chosenProject, setProjectId] = useState(() => new URLSearchParams(window.location.search).get("projectId") ?? "");
  const projectId = fixedProject ?? chosenProject;
  const [{ columns, sort }, setView] = useState(readView);
  const [confirmedOnly, setConfirmedOnly] = useState(false);
  const [open, setOpen] = useState<OpenCell | null>(null);
  const [filling, setFilling] = useState(false);
  useEffect(() => localStorage.setItem(viewKey, JSON.stringify({ columns, sort })), [columns, sort]);
  const query = new URLSearchParams({ sort, ...(projectId ? { projectId } : {}) }).toString();
  const table = useQuery({
    queryKey: ["evidence", query],
    queryFn: ({ signal }) => libraryRequest(`/api/evidence?${query}`, evidenceRowSchema.array(), { signal }),
    placeholderData: (previous) => previous,
    retry: false,
  });
  const projects = useQuery({
    queryKey: ["projects"],
    queryFn: ({ signal }) => libraryRequest("/api/projects", projectSchema.array(), { signal }),
    retry: false,
  });
  const progress = useQuery({
    queryKey: progressKey,
    queryFn: ({ signal }) => libraryRequest("/api/evidence/fill", evidenceProgressSchema, { signal }),
    retry: false,
  });
  const rows = table.data ?? [];
  const list = useGrowingList(rows, query);
  const unconfirmed = valuesToConfirm(rows, columns);
  const exportUrl = (format: string) =>
    `/api/evidence/export/${format}?${query}&fields=${columns.join(",")}${confirmedOnly ? "&confirmed=1" : ""}`;

  function chooseProject(id: string) {
    const url = new URL(window.location.href);
    if (id) url.searchParams.set("projectId", id);
    else url.searchParams.delete("projectId");
    replaceUrl(url);
    setProjectId(id);
  }
  function nextCell({ row, column }: OpenCell) {
    const order = rows.flatMap(({ paperId }) => columns.map((key) => `${paperId}:${key}`));
    const at = (cell: OpenCell) => order.indexOf(`${cell.row.paperId}:${cell.column}`);
    const others = unconfirmed.filter((cell) => cell.row.paperId !== row.paperId || cell.column !== column);
    return others.find((cell) => at(cell) > at({ row, column })) ?? others[0];
  }
  const next = open && nextCell(open);

  const count = rows.length > 0 && (
    <span className="page-count">{papersText(rows.length)}{unconfirmed.length > 0 && `, ${unconfirmed.length} ${unconfirmed.length === 1 ? "value" : "values"} to confirm`}</span>
  );
  const actions = (
    <div className="heading-actions">
      <button type="button" className="primary-action" disabled={!rows.length || progress.data?.running} onClick={() => setFilling(true)}>
        <Sparkles size={16} aria-hidden="true" />Fill blank cells
      </button>
      <details className="menu">
        <summary className="secondary-action">{fixedProject ? "Export table" : "Export"}<ChevronDown size={16} aria-hidden="true" /></summary>
        <nav aria-label="Export evidence table">
          <a href={exportUrl("xlsx")} download>Excel</a>
          <a href={exportUrl("docx")} download>Word</a>
          <label><input type="checkbox" checked={confirmedOnly} onChange={(event) => setConfirmedOnly(event.target.checked)} />Confirmed values only</label>
          <small>Other values are marked “Not confirmed”.</small>
        </nav>
      </details>
    </div>
  );

  return (
    <div className="evidence-page">
      {!fixedProject && <header className="page-heading"><h1>Evidence table</h1>{count}{actions}</header>}
      <div className="evidence-filters">
        {!fixedProject && (
          <select aria-label="Project" value={projectId} onChange={(event) => chooseProject(event.target.value)}>
            <option value="">All papers</option>
            {projectId && !projects.data?.some(({ id }) => id === projectId) && <option value={projectId}>Selected project</option>}
            {projects.data?.map(({ id, name }) => <option value={id} key={id}>{name}</option>)}
          </select>
        )}
        <select aria-label="Order" value={sort} onChange={(event) => setView({ columns, sort: evidenceSortSchema.parse(event.target.value) })}>
          {Object.entries(evidenceSorts).map(([value, label]) => <option value={value} key={value}>{label}</option>)}
        </select>
        <details className="menu">
          <summary className="secondary-action">Columns<ChevronDown size={16} aria-hidden="true" /></summary>
          <nav aria-label="Columns">
            {evidenceKeys.map((key) => (
              <label key={key}>
                <input type="checkbox" checked={columns.includes(key)} disabled={columns.length === 1 && columns.includes(key)}
                  onChange={(event) => setView({ sort, columns: evidenceKeys.filter((column) => column === key ? event.target.checked : columns.includes(column)) })} />
                {evidenceColumns[key]}
              </label>
            ))}
          </nav>
        </details>
        {fixedProject && <>{count}{actions}</>}
      </div>
      <FillProgress />
      {table.isPending && <p role="status">Loading table…</p>}
      {table.isError && (
        <p role="alert" className="reading-error">
          {table.error.message}{" "}<button type="button" className="text-action" onClick={() => void table.refetch()}>Retry</button>
        </p>
      )}
      {table.data?.length === 0 && (
        <div className="empty-state"><h2>No papers here yet</h2><p>{projectId ? "Add papers to this project to compare them." : "Add papers to your library to compare them."}</p></div>
      )}
      {rows.length > 0 && (
        <div className="evidence-scroll" role="region" aria-label="Evidence table" tabIndex={0}>
          <table className="evidence-table">
            <thead><tr><th scope="col">Study</th>{columns.map((key) => <th scope="col" key={key} data-column={key}>{evidenceColumns[key]}</th>)}</tr></thead>
            <tbody>
              {list.shown.map((row) => (
                <tr key={row.paperId}>
                  <th scope="row"><a href={`/paper/${row.paperId}`}>{row.study}</a>{row.title !== row.study && <small>{row.title}</small>}</th>
                  {columns.map((key) => {
                    const cell = row.cells[key];
                    const state = !cell ? "blank" : cell.status === "confirmed" ? "confirmed" : "not confirmed";
                    return (
                      <td key={key}>
                        <button type="button" className="evidence-cell" data-state={state} onClick={() => setOpen({ row, column: key })}
                          aria-label={`${evidenceColumns[key]}, ${row.study}, ${state}${cell ? `: ${cell.text}` : ""}`}>
                          {cell ? <span className="evidence-text">{cell.text}</span> : <span className="evidence-add">Add</span>}
                          {cell?.status === "confirmed" && <small><Check size={13} aria-hidden="true" />Confirmed</small>}
                          {cell?.status === "ai_suggested" && <small>{suggestionLabel(cell.warning)}</small>}
                        </button>
                      </td>
                    );
                  })}
                </tr>
              ))}
              {list.more && <tr ref={list.end}><td colSpan={columns.length + 1} /></tr>}
            </tbody>
          </table>
        </div>
      )}
      {open && <CellDialog key={`${open.row.paperId}:${open.column}`} cell={open} close={() => setOpen(null)} next={next ? () => setOpen(next) : null} />}
      {filling && <FillDialog rows={rows} columns={columns} close={() => setFilling(false)}
        started={() => void queryClient.invalidateQueries({ queryKey: progressKey })} />}
    </div>
  );
}

export default function Evidence() {
  return <main className="library evidence-screen"><EvidenceTable /></main>;
}
