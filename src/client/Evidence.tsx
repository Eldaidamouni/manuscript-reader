import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, ChevronDown, Ellipsis, Sparkles } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { z } from "zod";
import {
  evidenceColumns, evidenceCoverageSchema, evidenceKeys, evidenceProgressSchema, evidenceRemoveCountSchema, evidenceRowSchema, evidenceSorts,
  evidenceSortSchema, leftOutPaperSchema,
} from "../shared/evidence";
import type { EvidenceCoverage, EvidenceProgress, EvidenceRow } from "../shared/evidence";
import { suggestionLabel } from "../shared/projects";
import type { SummaryFieldKey } from "../shared/projects";
import { AcrossPapers } from "./AcrossPapers";
import { AddPdfButton } from "./AddPaper";
import { aiSettingsKey } from "./aiRequest";
import Dialog from "./Dialog";
import { readView, rowsToFill, saveView, valuesToConfirm } from "./evidenceView";
import { libraryJson, libraryRequest } from "./libraryRequest";
import { GetPdfs } from "./GetPdfs";
import { formatCost } from "./money";
import { navigate } from "./navigation";
import SummaryField, { usePaperSummary, without } from "./SummaryField";
import { useGrowingList } from "./useGrowingList";
import "./evidence.css";

const papersText = (count: number) => `${count} ${count === 1 ? "paper" : "papers"}`;
const have = (count: number) => `${count} ${count === 1 ? "has" : "have"}`;
const valuesText = (count: number) => `${count} ${count === 1 ? "value" : "values"}`;
/** Claude's unchecked values in a row, in every column, shown or not. */
const unchecked = (row: EvidenceRow) => Object.values(row.cells).filter((cell) => cell?.status === "ai_suggested").length;

/** The likely cost of reading these papers, or null when the model has no known price. */
function readingCost(rows: EvidenceRow[]) {
  const costs = rows.map(({ costMicros }) => costMicros);
  return costs.includes(null) ? null : costs.reduce<number>((sum, value) => sum + (value ?? 0), 0);
}

type OpenCell = { row: EvidenceRow; column: SummaryFieldKey };

/** How Claude has read a paper, under its name. */
const readingLabels = { pdf: "Full text", abstract: "Abstract only", none: "Not read yet" };

function CellDialog({ cell: { row, column }, next, close }: { cell: OpenCell; next: (() => void) | null; close: () => void }) {
  const { summary, edits, setEdits, save } = usePaperSummary(row.paperId);
  return (
    <Dialog title={`${evidenceColumns[column]}: ${row.study}`} close={close} busy={save.isPending} wide>
      <p className="evidence-cell-title"><a href={`/paper/${row.paperId}`}>{row.title}</a></p>
      {row.projectCount > 1 && (
        <p className="help-text">Shared with {row.projectCount} projects. This value belongs to the paper, so a change here shows in each of them.</p>
      )}
      {summary.isPending && <p role="status">Loading…</p>}
      {(summary.error || save.error) && <p role="alert" className="reading-error">{summary.error?.message ?? save.error?.message}</p>}
      {summary.data && (
        <SummaryField wide fieldKey={column} saved={summary.data.fields[column]} edit={edits[column]} disabled={save.isPending}
          onEdit={(text) => setEdits({ ...edits, [column]: text })} onDiscard={() => setEdits(without(edits, column))} onSave={(field) => save.mutate({ key: column, field })}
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

/** The papers to read: those with a blank cell in the columns shown, or, read again, the chosen paper whatever it holds. */
type Filling = { rows: EvidenceRow[]; again?: boolean };

function FillDialog({ projectId, filling: { rows, again = false }, columns, close, started }: {
  projectId: string; filling: Filling; columns: SummaryFieldKey[]; close: () => void; started: (progress: EvidenceProgress) => void;
}) {
  const { readable, skipped } = again
    ? { readable: rows.filter(({ blocked }) => !blocked), skipped: rows.filter(({ blocked }) => blocked) }
    : rowsToFill(rows, columns);
  const cost = readingCost(readable);
  const abstracts = readable.filter(({ readsAbstract }) => readsAbstract).length;
  const start = useMutation({
    mutationFn: () => libraryRequest("/api/evidence/fill", evidenceProgressSchema, libraryJson("POST", {
      projectId, paperIds: readable.map(({ paperId }) => paperId),
    })),
    onSuccess: (progress) => { started(progress); close(); },
  });
  return (
    <Dialog title={again ? "Read this paper again" : "Fill blank cells"} close={close} busy={start.isPending}>
      <div className="dialog-form">
        {readable.length > 0 ? (
          <>
            <p>Claude will read {papersText(readable.length)} for all columns, including those not shown.{" "}
              {cost === null ? "Reader doesn’t know this model’s price." : `This will cost about ${formatCost(cost)}.`}</p>
            {abstracts > 0 && (
              <p className="help-text">{readable.length === 1 ? "It has no PDF with searchable text, so Claude reads its abstract."
                : abstracts === readable.length ? "They have no PDF with searchable text, so Claude reads their abstracts."
                  : `${abstracts} of them ${abstracts === 1 ? "has" : "have"} no PDF with searchable text, so Claude reads ${abstracts === 1 ? "its abstract" : "their abstracts"}.`}{" "}
                An abstract gives fewer columns, and each value is marked “From the abstract”.</p>
            )}
            <p className="help-text">Replaces Claude’s earlier unchecked values, and those Clear table removed. Checked values stay, and so do values you removed one at a time.
              New values are suggestions: click one to check it against its quotes and confirm it.</p>
          </>
        ) : <p>{skipped.length ? "Claude can’t read any of the papers with blank cells." : "There are no blank cells to fill in these columns."}</p>}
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

/** Ask Claude for the quotes its values lack (M76), after showing how many and the likely cost. The values never change. */
function QuotesDialog({ projectId, quotes, close, started }: {
  projectId: string; quotes: EvidenceCoverage["quotes"]; close: () => void; started: (progress: EvidenceProgress) => void;
}) {
  const start = useMutation({
    mutationFn: () => libraryRequest(`/api/projects/${projectId}/evidence/quotes`, evidenceProgressSchema, libraryJson("POST", { paperIds: quotes.paperIds })),
    onSuccess: (progress) => { started(progress); close(); },
  });
  return (
    <Dialog title="Find missing quotes" close={close} busy={start.isPending}>
      <div className="dialog-form">
        <p>{valuesText(quotes.values)} in {papersText(quotes.paperIds.length)} {quotes.values === 1 ? "states numbers that the paper prints but its quotes don’t hold."
          : "state numbers that the paper prints but their quotes don’t hold."}
          Claude will look again at only the pages that print them and quote them.{" "}
          {quotes.costMicros === null ? "Reader doesn’t know this model’s price." : `This will cost about ${formatCost(quotes.costMicros)}.`}</p>
        <p className="help-text">The values don’t change. Reader keeps a quote only when it is on its page and holds the number. A number still without a quote stays marked.</p>
        {start.isError && <p role="alert" className="reading-error">{start.error.message}</p>}
        <div className="dialog-actions">
          <button type="button" className="secondary-action" disabled={start.isPending} onClick={close}>Cancel</button>
          <button type="button" className="primary-action" disabled={start.isPending} onClick={() => start.mutate()}>
            {start.isPending ? "Starting…" : "Find quotes"}
          </button>
        </div>
      </div>
    </Dialog>
  );
}

/** Confirm a paper's values whose quotes Reader checked (M76), after listing them. The reader decides; Reader never confirms by itself. */
function ConfirmCheckedDialog({ row, close }: { row: EvidenceRow; close: () => void }) {
  const queryClient = useQueryClient();
  const values = evidenceKeys.flatMap((key) => {
    const cell = row.cells[key];
    // The whole value, not the short form: it is what the reader confirms.
    return cell?.checked ? [{ key, text: cell.text }] : [];
  });
  const confirm = useMutation({
    mutationFn: () => libraryRequest(`/api/papers/${row.paperId}/summary/confirm-checked`, z.unknown(), libraryJson("POST", {})),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["evidence"] });
      void queryClient.invalidateQueries({ queryKey: ["paper-summary"] });
      close();
    },
  });
  return (
    <Dialog title={`Confirm checked values: ${row.study}`} close={close} busy={confirm.isPending}>
      <div className="dialog-form">
        <p>Reader found each number in {values.length === 1 ? "this value" : `these ${values.length} values`} in quotes on the paper’s pages:</p>
        <ul className="evidence-confirm-list">{values.map(({ key, text }) => <li key={key}><strong>{evidenceColumns[key]}:</strong> {text}</li>)}</ul>
        <p className="help-text">That checks the quotes, not Claude’s reading of them. Confirm when the values say what the paper says. Values with a note stay unconfirmed.</p>
        {confirm.isError && <p role="alert" className="reading-error">{confirm.error.message}</p>}
        <div className="dialog-actions">
          <button type="button" className="secondary-action" disabled={confirm.isPending} onClick={close}>Cancel</button>
          <button type="button" className="primary-action" disabled={confirm.isPending || !values.length} onClick={() => confirm.mutate()}>
            {confirm.isPending ? "Confirming…" : `Confirm ${valuesText(values.length)}`}
          </button>
        </div>
      </div>
    </Dialog>
  );
}

function FillProgress({ projectId }: { projectId: string }) {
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
  const { running = false, done = 0, total = 0, current, failures = [], stopped, kind = "read" } = progress.data ?? {};
  const elsewhere = !!progress.data && progress.data.projectId !== projectId;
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

  // One fill runs at a time. Another project's progress is not shown here, but it holds this table's reading.
  if (elsewhere) return running ? <p className="evidence-progress" role="status">Reader is reading papers for another project.</p> : null;
  if (running) return (
    <div className="evidence-progress" role="status">
      <span className="chat-dots" aria-hidden="true"><i /><i /><i /></span>
      <span>{kind === "quotes" ? "Finding quotes in" : "Reading"} {current ?? "the next paper"} ({Math.min(done + 1, total)} of {total}). You can leave this page.</span>
      <button type="button" className="text-action" disabled={stop.isPending} onClick={() => stop.mutate()}>{stop.isPending ? "Stopping…" : "Stop"}</button>
    </div>
  );
  if (!total || hidden) return null;
  return (
    <div className="evidence-progress" role="status" data-problem={!!stopped || failures.length > 0}>
      <div>
        <span>{stopped ? `Stopped after ${done} of ${papersText(total)}. ${stopped}`
          : kind === "quotes" ? `Looked for missing quotes in ${papersText(total)}.` : `Finished reading ${papersText(total)}.`}</span>
        {!stopped && failures.length > 0 && <ul>{failures.map(({ paperId, study, error }) => <li key={paperId}>{study}: {error}</li>)}</ul>}
      </div>
      <button type="button" className="text-action" onClick={() => setHidden(true)}>Hide</button>
    </div>
  );
}

/**
 * Remove Claude's unchecked values from the whole table or from one paper, after showing how many.
 * The count comes from the same server function that removes them.
 */
function ClearDialog({ projectId, paperIds, close }: { projectId: string; paperIds?: string[]; close: () => void }) {
  const queryClient = useQueryClient();
  const scope = paperIds ? `?paperIds=${paperIds.join(",")}` : "";
  const count = useQuery({
    queryKey: ["evidence", projectId, "remove", scope],
    queryFn: ({ signal }) => libraryRequest(`/api/projects/${projectId}/evidence/remove${scope}`, evidenceRemoveCountSchema, { signal }),
    retry: false,
    gcTime: 0,
  });
  const remove = useMutation({
    mutationFn: () => libraryRequest(`/api/projects/${projectId}/evidence/remove`, evidenceRemoveCountSchema,
      libraryJson("POST", paperIds ? { paperIds } : {})),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["evidence", projectId] });
      void queryClient.invalidateQueries({ queryKey: ["paper-summary"] });
      close();
    },
  });
  const { values = 0, papers = 0 } = count.data ?? {};
  return (
    <Dialog title={paperIds ? "Remove Claude’s unchecked values" : "Clear table"} close={close} busy={remove.isPending}>
      <div className="dialog-form">
        {count.isPending && <p role="status">Counting values…</p>}
        {count.isError && <p role="alert" className="reading-error">{count.error.message}</p>}
        {count.isSuccess && (values > 0 ? (
          <>
            <p>Remove {valuesText(values)} Claude suggested for {papersText(papers)}? Values you checked stay.</p>
            <p className="help-text">These values belong to each paper, so they also leave its Summary tab and any other project.
              You can bring them back with Show removed, or have Claude read their cells again with Fill blank cells. Values in columns that are not shown are removed too; show those columns to see them.</p>
          </>
        ) : <p>There are no unchecked values to remove.</p>)}
        {remove.isError && <p role="alert" className="reading-error">{remove.error.message}</p>}
        <div className="dialog-actions">
          <button type="button" className="secondary-action" disabled={remove.isPending} onClick={close}>{values > 0 ? "Cancel" : "Close"}</button>
          {values > 0 && (
            <button type="button" className="primary-action" disabled={remove.isPending} onClick={() => remove.mutate()}>
              {remove.isPending ? "Removing…" : "Remove"}
            </button>
          )}
        </div>
      </div>
    </Dialog>
  );
}

const leftOutResult = z.object({ paperId: z.string(), leftOut: z.boolean() });

/** Leave a paper out of this project's table, or bring it back. The paper stays in the project. */
function useLeaveOut(projectId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ paperId, leftOut }: { paperId: string; leftOut: boolean }) =>
      libraryRequest(`/api/projects/${projectId}/papers/${paperId}`, leftOutResult, libraryJson("PUT", { leftOut })),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ["evidence", projectId] }),
  });
}

function RowMenu({ row, busy, readAgain, confirmChecked, removeValues, leaveOut }: {
  row: EvidenceRow; busy: boolean; readAgain: () => void; confirmChecked: () => void; removeValues: () => void; leaveOut: () => void;
}) {
  // The button that opened the menu. The menu is drawn on the page itself (M64): inside the table's sticky study column,
  // the study cells of the rows below were drawn over it, and the scrolling box would cut it off.
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const [place, setPlace] = useState<{ top: number; left: number } | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!anchor) return;
    const close = () => setAnchor(null);
    const away = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!list.current?.contains(target) && !button.current?.contains(target)) close();
    };
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") close(); };
    document.addEventListener("pointerdown", away);
    document.addEventListener("keydown", escape);
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("pointerdown", away);
      document.removeEventListener("keydown", escape);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
    };
  }, [anchor]);
  // Below the button, or above it when the window has no room below; never past the window's right edge.
  useLayoutEffect(() => {
    if (!anchor || !list.current) { setPlace(null); return; }
    const { width, height } = list.current.getBoundingClientRect();
    const gap = 4;
    const below = anchor.bottom + gap;
    const top = below + height > window.innerHeight - gap && anchor.top - gap - height >= gap ? anchor.top - gap - height : below;
    setPlace({ top, left: Math.max(gap, Math.min(anchor.left, window.innerWidth - width - gap)) });
  }, [anchor]);
  const count = unchecked(row);
  const checked = Object.values(row.cells).filter((cell) => cell?.checked).length;
  const choose = (action: () => void) => () => { setAnchor(null); action(); };
  return (
    <div className="evidence-row-menu">
      <button type="button" ref={button} className="icon-action" aria-label={`More for ${row.study}`} aria-expanded={!!anchor}
        onClick={(event) => setAnchor(anchor ? null : event.currentTarget.getBoundingClientRect())}>
        <Ellipsis size={16} aria-hidden="true" />
      </button>
      {anchor && createPortal(
        <nav ref={list} className="evidence-row-actions" aria-label={`Actions for ${row.study}`}
          style={place ?? { top: anchor.bottom + 4, left: anchor.left, visibility: "hidden" }}>
          <a href={`/paper/${row.paperId}`}>Check in the paper</a>
          <button type="button" disabled={busy || !!row.blocked} title={row.blocked ?? undefined} onClick={choose(readAgain)}>Read this paper again</button>
          <button type="button" disabled={!checked} onClick={choose(confirmChecked)}>Confirm checked values ({checked})</button>
          <button type="button" disabled={!count} onClick={choose(removeValues)}>Remove Claude’s unchecked values ({count})</button>
          <button type="button" onClick={choose(leaveOut)}>Leave out of table</button>
        </nav>,
        document.body,
      )}
    </div>
  );
}

/** Papers left out of the table, each one click from coming back. */
function LeftOut({ projectId }: { projectId: string }) {
  const [open, setOpen] = useState(false);
  const leaveOut = useLeaveOut(projectId);
  const papers = useQuery({
    queryKey: ["evidence", projectId, "left-out"],
    queryFn: ({ signal }) => libraryRequest(`/api/projects/${projectId}/evidence/left-out`, leftOutPaperSchema.array(), { signal }),
    retry: false,
  });
  const list = papers.data ?? [];
  if (!list.length) return null;
  return (
    <div className="evidence-progress" role="group" aria-label="Papers left out of the table">
      <div>
        <button type="button" className="text-action" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? "Hide left-out papers" : `Show left-out papers (${list.length})`}
        </button>
        {open && (
          <ul className="evidence-left-out">
            {list.map(({ paperId, study, title }) => (
              <li key={paperId}>
                <a href={`/paper/${paperId}`} title={title}>{study}</a>
                <button type="button" className="text-action" aria-label={`Bring back ${study}`} disabled={leaveOut.isPending}
                  onClick={() => leaveOut.mutate({ paperId, leftOut: false })}>Bring back</button>
              </li>
            ))}
          </ul>
        )}
        {leaveOut.isError && <p role="alert" className="reading-error">{leaveOut.error.message}</p>}
      </div>
    </div>
  );
}

/** What Claude has read of the project's papers, with a way to read the rest that have text. */
function Coverage({ coverage, rows, columns, busy, read, getPdfs, findQuotes }: {
  coverage: EvidenceCoverage; rows: EvidenceRow[]; columns: SummaryFieldKey[]; busy: boolean; read: (rows: EvidenceRow[]) => void;
  getPdfs: () => void; findQuotes: () => void;
}) {
  const { total, read: done, withoutPdf, withAbstract, freeCopy, scanned, toRead } = coverage;
  // Only papers the fill dialog will read: Claude may read them now, and they have a blank cell it may fill in the columns shown.
  const unread = rowsToFill(rows.filter(({ paperId }) => toRead.includes(paperId)), columns).readable;
  const cost = readingCost(unread);
  // "all" and "it" when the count covers every paper without a PDF.
  const share = (count: number, one: string, many: string) =>
    count === withoutPdf ? (count === 1 ? `it ${one}` : `all ${many}`) : `${count} ${count === 1 ? one : many}`;
  const options = [
    withAbstract > 0 && share(withAbstract, "can be read from its abstract", "can be read from their abstract"),
    freeCopy > 0 && share(freeCopy, "is free to download", "are free to download"),
  ].filter(Boolean);
  return (
    <p className="evidence-coverage" role="status" aria-label="What Claude has read">
      <span>Claude has read {done} of {papersText(total)}.</span>
      {withoutPdf > 0 && <span> {have(withoutPdf)} no PDF{options.length ? `: ${options.join(", and ")}` : ""}.</span>}
      {scanned > 0 && <span> {have(scanned)} no searchable text.</span>}
      {withoutPdf > 0 && <button type="button" className="text-action" onClick={getPdfs}>Get PDFs</button>}
      {unread.length > 0 && (
        <button type="button" className="text-action" disabled={busy} onClick={() => read(unread)}>
          Read {papersText(unread.length)}{cost === null ? "" : ` (about ${formatCost(cost)})`}
        </button>
      )}
      {coverage.quotes.values > 0 && (
        <button type="button" className="text-action" disabled={busy} onClick={findQuotes}>
          Find missing quotes for {valuesText(coverage.quotes.values)}
        </button>
      )}
    </p>
  );
}

/** A project's table. There is no table of the whole library. */
export function EvidenceTable({ projectId }: { projectId: string }) {
  const queryClient = useQueryClient();
  // The project page is keyed by project, so a view is never written under another project's name.
  const [{ columns, sort }, setView] = useState(() => readView(projectId));
  const [confirmedOnly, setConfirmedOnly] = useState(false);
  const [open, setOpen] = useState<OpenCell | null>(null);
  const [filling, setFilling] = useState<Filling | null>(null);
  // Remove Claude's unchecked values: of the whole table (no ids) or of one paper.
  const [clearing, setClearing] = useState<{ paperIds?: string[] } | null>(null);
  const [getting, setGetting] = useState(false);
  const [findingQuotes, setFindingQuotes] = useState(false);
  const [confirming, setConfirming] = useState<EvidenceRow | null>(null);
  const [showRemoved, setShowRemoved] = useState(false);
  // A file dropped beside a row's Add PDF attaches nothing; the table says where to drop it.
  const [missedDrop, setMissedDrop] = useState(false);
  const leaveOut = useLeaveOut(projectId);
  useEffect(() => saveView(projectId, { columns, sort }), [projectId, columns, sort]);
  // The export reuses this query, so it never asks for removed values.
  const query = new URLSearchParams({ projectId, sort }).toString();
  const table = useQuery({
    queryKey: ["evidence", projectId, sort, showRemoved],
    queryFn: ({ signal }) => libraryRequest(`/api/evidence?${query}${showRemoved ? "&removed=1" : ""}`, evidenceRowSchema.array(), { signal }),
    placeholderData: (previous) => previous,
    retry: false,
  });
  const coverage = useQuery({
    queryKey: ["evidence", projectId, "coverage"],
    queryFn: ({ signal }) => libraryRequest(`/api/projects/${projectId}/evidence/coverage`, evidenceCoverageSchema, { signal }),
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
  // Every removed value counts, also those in hidden columns: Clear table removes Claude's values in every field.
  const removedCount = rows.reduce((sum, row) => sum + row.removed.length, 0);
  const hiddenRemoved = rows.flatMap((row) => row.removed.filter((key) => !columns.includes(key)));
  const hiddenColumns = evidenceKeys.filter((key) => hiddenRemoved.includes(key)).map((key) => evidenceColumns[key]);
  // With nothing left to show, the switch goes away and turns itself off. It waits for fresh rows: rows cached from
  // before a remove would count none and turn the switch off as soon as it is turned on.
  const settled = table.isSuccess && !table.isFetching;
  useEffect(() => { if (settled && !removedCount) setShowRemoved(false); }, [settled, removedCount]);
  const exportUrl = (format: string) =>
    `/api/evidence/export/${format}?${query}&fields=${columns.join(",")}${confirmedOnly ? "&confirmed=1" : ""}`;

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
      <button type="button" className="primary-action" disabled={!rows.length || progress.data?.running} onClick={() => setFilling({ rows })}>
        <Sparkles size={16} aria-hidden="true" />Fill blank cells
      </button>
      <button type="button" className="secondary-action" disabled={!rows.length} onClick={() => setClearing({})}>Clear table…</button>
      <details className="menu">
        <summary className="secondary-action">Export table<ChevronDown size={16} aria-hidden="true" /></summary>
        <nav aria-label="Export evidence table">
          <a href={exportUrl("xlsx")} download>Excel</a>
          <a href={exportUrl("docx")} download>Word</a>
          <label><input type="checkbox" checked={confirmedOnly} onChange={(event) => setConfirmedOnly(event.target.checked)} />Confirmed values only</label>
          <small>Other values are marked “Not confirmed”.</small>
        </nav>
      </details>
    </div>
  );

  // While a row has Add PDF, a file dropped anywhere else on the table is caught here, so it never reaches the general import.
  const catchesDrops = rows.some(({ hasFile }) => !hasFile);
  return (
    <div className="evidence-page"
      onDragOver={(event) => { if (catchesDrops && event.dataTransfer.types.includes("Files")) event.preventDefault(); }}
      onDrop={(event) => {
        if (!catchesDrops || !event.dataTransfer.files.length) return;
        event.preventDefault();
        event.stopPropagation();
        setMissedDrop(true);
      }}>
      {coverage.data && coverage.data.total > 0 && (
        <Coverage coverage={coverage.data} rows={rows} columns={columns} busy={!!progress.data?.running} read={(unread) => setFilling({ rows: unread })}
          getPdfs={() => setGetting(true)} findQuotes={() => setFindingQuotes(true)} />
      )}
      {rows.length > 0 && (
        <AcrossPapers projectId={projectId} canOpen={(paperId) => rows.some((row) => row.paperId === paperId)}
          openCell={(paperId, column) => {
            const row = rows.find((candidate) => candidate.paperId === paperId);
            if (row) setOpen({ row, column });
          }} />
      )}
      <div className="evidence-filters">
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
        {(removedCount > 0 || showRemoved) && (
          <label className="evidence-show-removed">
            <input type="checkbox" checked={showRemoved} onChange={(event) => setShowRemoved(event.target.checked)} />Show removed ({removedCount})
          </label>
        )}
        {showRemoved && hiddenRemoved.length > 0 && (
          <span className="help-text">
            {hiddenRemoved.length === 1
              ? `1 removed value is in a column that is not shown (${hiddenColumns.join(", ")}). Show it under Columns to see it.`
              : `${hiddenRemoved.length} removed values are in ${hiddenColumns.length === 1 ? "a column that is not shown" : "columns that are not shown"} (${hiddenColumns.join(", ")}). Show ${hiddenColumns.length === 1 ? "it" : "them"} under Columns to see them.`}
          </span>
        )}
        {count}{actions}
      </div>
      {missedDrop && (
        <p className="evidence-progress" role="status">
          <span>Nothing was added. To add a PDF to a paper, drop it on its Add PDF button.</span>
          <button type="button" className="text-action" onClick={() => setMissedDrop(false)}>Hide</button>
        </p>
      )}
      <FillProgress projectId={projectId} />
      <LeftOut projectId={projectId} />
      {leaveOut.isError && <p role="alert" className="reading-error">{leaveOut.error.message}</p>}
      {table.isPending && <p role="status">Loading table…</p>}
      {table.isError && (
        <p role="alert" className="reading-error">
          {table.error.message}{" "}<button type="button" className="text-action" onClick={() => void table.refetch()}>Retry</button>
        </p>
      )}
      {table.data?.length === 0 && (
        <div className="empty-state"><h2>No papers here yet</h2><p>Add papers to this project to compare them.</p></div>
      )}
      {rows.length > 0 && (
        <div className="evidence-scroll" role="region" aria-label="Evidence table" tabIndex={0}>
          <table className="evidence-table">
            <thead><tr><th scope="col">Study</th>{columns.map((key) => <th scope="col" key={key} data-column={key}>{evidenceColumns[key]}</th>)}</tr></thead>
            <tbody>
              {list.shown.map((row) => (
                <tr key={row.paperId}>
                  <th scope="row">
                    <div className="evidence-row-heading">
                      <a href={`/paper/${row.paperId}`}>{row.study}</a>
                      <RowMenu row={row} busy={!!progress.data?.running} readAgain={() => setFilling({ rows: [row], again: true })}
                        confirmChecked={() => setConfirming(row)}
                        removeValues={() => setClearing({ paperIds: [row.paperId] })}
                        leaveOut={() => leaveOut.mutate({ paperId: row.paperId, leftOut: true })} />
                    </div>
                    {row.title !== row.study && <small>{row.title}</small>}
                    <div className="evidence-row-reading">
                      <span data-reading={row.reading ?? "none"}>{readingLabels[row.reading ?? "none"]}</span>
                      {row.hasFile && row.acceptedManuscript && (
                        <span className="evidence-manuscript" title="Its page numbers differ from the journal’s.">Accepted manuscript</span>
                      )}
                      {!row.hasFile && <AddPdfButton paper={{ id: row.paperId, aiPolicy: row.aiPolicy }} label={row.study} />}
                      {!row.hasFile && row.freeCopyUrl && <a href={row.freeCopyUrl} target="_blank" rel="noreferrer">Open free copy</a>}
                    </div>
                  </th>
                  {columns.map((key) => {
                    const cell = row.cells[key];
                    const state = !cell ? "blank" : cell.status === "confirmed" ? "confirmed" : cell.status === "dismissed" ? "removed" : "not confirmed";
                    return (
                      <td key={key}>
                        <button type="button" className="evidence-cell" data-state={state} data-checked={cell?.checked || undefined}
                          onClick={() => setOpen({ row, column: key })}
                          aria-label={`${evidenceColumns[key]}, ${row.study}, ${state}${cell ? `: ${cell.text}` : ""}`}>
                          {/* Claude's short form when there is one. The dialog shows the whole value. */}
                          {cell ? <span className="evidence-text">{cell.brief ?? cell.text}</span> : <span className="evidence-add">Add</span>}
                          {cell?.status === "confirmed" && (
                            <small><Check size={13} aria-hidden="true" />Confirmed{cell.source === "abstract" && ", from the abstract"}</small>
                          )}
                          {cell?.status === "ai_suggested" && <small>{cell.checked ? "Quotes checked" : suggestionLabel(cell.warning)}</small>}
                          {cell?.status === "dismissed" && <small>Removed</small>}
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
      {clearing && <ClearDialog projectId={projectId} paperIds={clearing.paperIds} close={() => setClearing(null)} />}
      {getting && <GetPdfs rows={rows.filter(({ hasFile }) => !hasFile)} close={() => setGetting(false)} />}
      {findingQuotes && coverage.data && (
        <QuotesDialog projectId={projectId} quotes={coverage.data.quotes} close={() => setFindingQuotes(false)}
          started={(state) => {
            queryClient.setQueryData(progressKey, state);
            void queryClient.invalidateQueries({ queryKey: progressKey });
          }} />
      )}
      {confirming && <ConfirmCheckedDialog row={confirming} close={() => setConfirming(null)} />}
      {filling && <FillDialog projectId={projectId} filling={filling} columns={columns} close={() => setFilling(null)}
        started={(started) => {
          // Show the fill as running at once. A read that ends before the next poll would otherwise look like the last fill,
          // and the table would not refresh.
          queryClient.setQueryData(progressKey, started);
          void queryClient.invalidateQueries({ queryKey: progressKey });
        }} />}
    </div>
  );
}
