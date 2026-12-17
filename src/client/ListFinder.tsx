import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Search } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  maxListEntries, paperListEstimateSchema, paperListStateSchema, splitPaperList, type ListCandidate, type ListRow,
} from "../shared/paper-list";
import { projectDetailsSchema, type ProjectDetails } from "../shared/projects";
import { libraryJson, libraryRequest } from "./libraryRequest";
import { formatCost } from "./money";
import { showToast } from "./toasts";
import { readUnsaved, writeUnsaved } from "./unsaved";

const papersCount = (count: number) => `${count} ${count === 1 ? "paper" : "papers"}`;
const byLabels = { pmid: "Matched by PMID", doi: "Matched by DOI", pmcid: "Matched by PMC id" } as const;
const pubMedSearch = (entry: string) => `https://pubmed.ncbi.nlm.nih.gov/?term=${encodeURIComponent(entry.slice(0, 300))}`;

function Candidate({ candidate }: { candidate: ListCandidate }) {
  const authors = candidate.authors.length > 2 ? `${candidate.authors[0]} and ${candidate.authors.length - 1} more` : candidate.authors.join(" and ");
  const href = candidate.pmid ? `https://pubmed.ncbi.nlm.nih.gov/${candidate.pmid}/` : candidate.doi ? `https://doi.org/${candidate.doi}` : null;
  return (
    <span className="list-candidate">
      {href ? <a href={href} target="_blank" rel="noreferrer">{candidate.title}</a> : <strong>{candidate.title}</strong>}
      <small>{[authors, candidate.journal, candidate.year].filter(Boolean).join(", ")}</small>
      {candidate.inProject ? <span className="status-label" data-status="done">In this project</span>
        : candidate.paperId && <span className="status-label">In your library</span>}
    </span>
  );
}

/** The papers found for a list, one row per entry, to choose from (M68). */
function ListReview({ project, rows, onSave, close, again }: {
  project: ProjectDetails; rows: ListRow[]; onSave: (project: ProjectDetails) => void; close: () => void; again: () => void;
}) {
  // The chosen candidate of each entry: a single sure match is chosen, several wait for the owner.
  const [chosen, setChosen] = useState<Record<number, string | null>>(() => Object.fromEntries(rows.map((row) => {
    const only = row.candidates.length === 1 && !row.candidates[0].inProject ? row.candidates[0].key : null;
    return [row.n, row.status === "several" ? null : only];
  })));
  const [cloud, setCloud] = useState(true);
  const picks = rows.flatMap((row) => chosen[row.n] ? [{ n: row.n, key: chosen[row.n]! }] : []);
  // An entry listed twice is one paper.
  const papers = new Set(picks.map(({ key }) => key)).size;
  const found = rows.filter(({ status }) => status !== "not_found" && status !== "failed").length;
  const add = useMutation({
    mutationFn: () => libraryRequest(`/api/projects/${project.id}/paper-list/add`, projectDetailsSchema, libraryJson("POST", { picks, cloud })),
    onSuccess: (updated) => {
      showToast({ title: `${papersCount(papers)} added to this project` }, 6_000);
      onSave(updated);
      close();
    },
  });

  return (
    <div className="finder-review list-review">
      <header>
        <div>
          <h2>Found {found} of {papersCount(rows.length)}</h2>
          <p className="help-text">Reader took each paper by the DOI or PMID in your list, or by its title, and checked the title, year and first author against PubMed or Crossref.
            Check the ones matched by title.</p>
        </div>
        <button type="button" className="secondary-action" disabled={add.isPending} onClick={again}>Look up another list</button>
      </header>
      <ol className="finder-list" aria-label="Papers from your list">
        {rows.map((row) => {
          const pick = chosen[row.n] ?? null;
          const set = (key: string | null) => setChosen((all) => ({ ...all, [row.n]: key }));
          const only = row.candidates.length === 1 ? row.candidates[0] : null;
          return (
            // Only a row with one paper fades when it is not chosen: a row to choose in, or one not found, stays readable.
            <li key={row.n} data-chosen={only && !only.inProject ? !!pick : undefined} data-status={row.status}>
              {only && !only.inProject
                ? <input type="checkbox" aria-label={`Add ${only.title}`} checked={!!pick} disabled={add.isPending} onChange={(event) => set(event.target.checked ? only.key : null)} />
                : <span aria-hidden="true" />}
              <div>
                <p className="list-entry"><span>{row.n}.</span> {row.entry}</p>
                {row.status === "not_found" && (
                  <p className="list-status">Not found{row.read?.title
                    ? <>: looked for “{row.read.title}”{[row.read.firstAuthor, row.read.year].filter(Boolean).length ? ` (${[row.read.firstAuthor, row.read.year].filter(Boolean).join(", ")})` : ""}.</>
                    : "."}{" "}
                    <a href={pubMedSearch(row.read?.title ?? row.entry)} target="_blank" rel="noreferrer">Search PubMed</a></p>
                )}
                {row.status === "failed" && (
                  <p className="list-status list-failed">PubMed or Crossref did not answer for this one. Look up the list again, or <a href={pubMedSearch(row.entry)} target="_blank" rel="noreferrer">search PubMed</a>.</p>
                )}
                {only && (
                  <>
                    <p className="list-status">{row.how === "title" ? "Matched by title. Check that it is the same paper." : byLabels[row.how as keyof typeof byLabels]}</p>
                    <Candidate candidate={only} />
                  </>
                )}
                {row.status === "several" && (
                  <fieldset className="list-choices">
                    <legend className="list-status">Several papers fit. Choose one.</legend>
                    {row.candidates.map((candidate) => (
                      <label key={candidate.key}>
                        <input type="radio" name={`entry-${row.n}`} checked={pick === candidate.key} disabled={candidate.inProject || add.isPending} onChange={() => set(candidate.key)} />
                        <Candidate candidate={candidate} />
                      </label>
                    ))}
                    <label><input type="radio" name={`entry-${row.n}`} checked={!pick} disabled={add.isPending} onChange={() => set(null)} />None of these</label>
                    {row.more > 0 && <small>{row.more === 1 ? "1 more paper fits" : `${row.more} more papers fit`}. Add the year or a DOI to the citation to find the right one.</small>}
                  </fieldset>
                )}
              </div>
            </li>
          );
        })}
      </ol>
      <footer>
        {add.isError && <p className="reading-error" role="alert">{add.error.message}</p>}
        <label><input type="checkbox" checked={cloud} disabled={add.isPending} onChange={(event) => setCloud(event.target.checked)} />Let Claude read the new papers. The evidence table needs this.</label>
        <button type="button" className="primary-action" disabled={!papers || add.isPending} onClick={() => add.mutate()}>
          {add.isPending ? "Adding…" : papers ? `Add ${papersCount(papers)}` : "Nothing selected"}
        </button>
      </footer>
    </div>
  );
}

/** Find these papers (M68): paste a list, and Reader finds exactly those papers. */
export default function ListFinder({ project, onSave, close }: { project: ProjectDetails; onSave: (project: ProjectDetails) => void; close: () => void }) {
  const queryClient = useQueryClient();
  const base = `/api/projects/${project.id}/paper-list`;
  const stateKey = ["paper-list", project.id];
  const textKey = `project-list:${project.id}`;
  const [text, setText] = useState(() => readUnsaved<string>(textKey) ?? "");
  useEffect(() => writeUnsaved(textKey, text), [textKey, text]);
  const [editing, setEditing] = useState(false);
  const state = useQuery({
    queryKey: stateKey,
    queryFn: ({ signal }) => libraryRequest(base, paperListStateSchema, { signal }),
    retry: false,
    refetchInterval: ({ state: { data } }) => data?.running ? 1000 : false,
  });
  const entries = useMemo(() => splitPaperList(text), [text]);
  // The cost is asked once typing pauses.
  const [settled, setSettled] = useState(text);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(text), 400);
    return () => clearTimeout(timer);
  }, [text]);
  const fits = entries.length > 0 && entries.length <= maxListEntries;
  const estimate = useQuery({
    queryKey: ["paper-list-estimate", project.id, settled],
    queryFn: ({ signal }) => libraryRequest(`${base}/estimate`, paperListEstimateSchema, { ...libraryJson("POST", { text: settled }), signal }),
    enabled: fits && settled === text,
    retry: false,
  });
  const find = useMutation({
    mutationFn: () => libraryRequest(base, paperListStateSchema, libraryJson("POST", { text })),
    onSuccess: (next) => { setEditing(false); queryClient.setQueryData(stateKey, next); },
  });
  const running = state.data?.running ?? false;
  const wasRunning = useRef(false);
  useEffect(() => {
    if (wasRunning.current && !running) void queryClient.invalidateQueries({ queryKey: ["ai-settings"] });
    wasRunning.current = running;
  }, [running, queryClient]);
  const rows = state.data?.rows;
  const cost = estimate.data && settled === text ? estimate.data : null;

  if (state.isPending) return <p role="status">Loading…</p>;
  if (running) {
    return (
      <div className="evidence-progress" role="status">
        <span className="chat-dots" aria-hidden="true"><i /><i /><i /></span>
        <span>{state.data?.step}. You can leave this page.</span>
      </div>
    );
  }
  if (rows && !editing) return <ListReview key={rows.map(({ n, entry }) => `${n}:${entry}`).join("|")} project={project} rows={rows} onSave={onSave} close={close} again={() => setEditing(true)} />;

  return (
    <form className="search-form" onSubmit={(event) => { event.preventDefault(); if (fits && !find.isPending) find.mutate(); }}>
      <h2>Find these papers</h2>
      {state.data?.error && <p className="reading-error" role="alert">{state.data.error}</p>}
      <label className="form-field">
        Papers to find
        <textarea rows={10} autoFocus value={text} disabled={find.isPending} maxLength={200_000} onChange={(event) => setText(event.target.value)}
          placeholder={"1. Author A, Author B. Title of the article. Journal. 2020;12:34-56.\n10.1000/xyz123\nPMID: 12345678"} />
        <small>Paste a reference list, titles, DOIs, PMIDs or links: one paper per line or per numbered entry, up to {maxListEntries}.</small>
      </label>
      {entries.length > 0 && (
        <div className="finder-count" role="status">
          <strong>{papersCount(entries.length)} in this list.</strong>{" "}
          {entries.length > maxListEntries ? `Paste at most ${maxListEntries} at a time.`
            : cost ? (cost.reading === 0 ? "Each has a DOI or PMID, so Reader looks them up directly."
              : `Claude reads the ${cost.reading} without a DOI or PMID${cost.costMicros === null ? "" : `, for about ${formatCost(cost.costMicros)}`}, then Reader looks each one up.`)
              : null}
        </div>
      )}
      <div className="search-actions">
        <button type="submit" className="primary-action" disabled={!fits || find.isPending}>
          <Search size={16} aria-hidden="true" />{find.isPending ? "Starting…" : fits ? `Find these ${papersCount(entries.length)}` : "Find these papers"}
        </button>
        {rows && <button type="button" className="text-action" disabled={find.isPending} onClick={() => setEditing(false)}>Back to the last list</button>}
      </div>
      {(find.error ?? estimate.error) && <p className="reading-error" role="alert">{(find.error ?? estimate.error)!.message}</p>}
    </form>
  );
}
