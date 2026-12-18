import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { FileSearch, ListOrdered, Network } from "lucide-react";
import { useEffect, useState } from "react";
import { citationFits, citationStateSchema, citedByShown, type CitationCandidate, type CitationResult } from "../shared/follow-citations";
import { projectDetailsSchema, type ProjectDetails } from "../shared/projects";
import { libraryJson, libraryRequest } from "./libraryRequest";
import { formatCost } from "./money";
import { showToast } from "./toasts";
import { readUnsaved, writeUnsaved } from "./unsaved";

const papersCount = (count: number) => `${count} ${count === 1 ? "paper" : "papers"}`;
const fitOrder = { strong: 0, possible: 1, off_topic: 2 } as const;
const byFit = (left: CitationCandidate, right: CitationCandidate) =>
  (left.fit ? fitOrder[left.fit] : 3) - (right.fit ? fitOrder[right.fit] : 3) || right.citedBy.length - left.citedBy.length;

function CandidateRow({ candidate, result, total, project, onSave }: {
  candidate: CitationCandidate; result: CitationResult; total: number; project: ProjectDetails; onSave: (project: ProjectDetails) => void;
}) {
  const queryClient = useQueryClient();
  const add = useMutation({
    mutationFn: () => libraryRequest(`/api/projects/${project.id}/citations/add`, projectDetailsSchema, libraryJson("POST", { key: candidate.key, cloud: true })),
    onSuccess: (updated) => {
      showToast({ title: "Added to this project" }, 5_000);
      onSave(updated);
      void queryClient.invalidateQueries({ queryKey: ["citations", project.id] });
    },
  });
  const href = candidate.pmid ? `https://pubmed.ncbi.nlm.nih.gov/${candidate.pmid}/` : candidate.doi ? `https://doi.org/${candidate.doi}` : null;
  const citing = candidate.citedBy.map((paperId) => result.studies[paperId] ?? "A removed paper");
  return (
    <li className="citation-row">
      <div>
        <span className="list-candidate">
          {href ? <a href={href} target="_blank" rel="noreferrer">{candidate.title ?? "Untitled"}</a> : <strong>{candidate.title ?? "Untitled"}</strong>}
          <small>{[candidate.firstAuthor, candidate.journal, candidate.year].filter(Boolean).join(", ")}</small>
        </span>
        <p className="citation-count"><strong>Cited by {candidate.citedBy.length} of {total}</strong> <small>{citing.join(", ")}</small></p>
        {candidate.fit && (
          <p className="citation-fit"><span className="citation-fit-label" data-fit={candidate.fit}>{citationFits[candidate.fit]}</span>{candidate.reason && <> {candidate.reason}</>}</p>
        )}
      </div>
      <div className="citation-add">
        {candidate.added ? <span className="status-label" data-status="done">In this project</span>
          : !candidate.canAdd ? <small>No PubMed or DOI record</small>
          : <>
              {candidate.paperId && <span className="status-label">In your library</span>}
              <button type="button" className="secondary-action" disabled={add.isPending} onClick={() => add.mutate()}>{add.isPending ? "Adding…" : "Add"}</button>
            </>}
        {add.error && <p className="reading-error" role="alert">{add.error.message}</p>}
      </div>
    </li>
  );
}

/** Follow citations (M82): the papers this project's papers cite, by how many of them cite each. */
export default function CitationFinder({ project, onSave }: { project: ProjectDetails; onSave: (project: ProjectDetails) => void }) {
  const queryClient = useQueryClient();
  const base = `/api/projects/${project.id}/citations`;
  const stateKey = ["citations", project.id];
  const state = useQuery({
    queryKey: stateKey,
    queryFn: ({ signal }) => libraryRequest(base, citationStateSchema, { signal }),
    retry: false,
    refetchInterval: ({ state: { data } }) => data?.running ? 1000 : false,
  });
  const start = useMutation({
    mutationFn: () => libraryRequest(base, citationStateSchema, libraryJson("POST", {})),
    onSuccess: (next) => queryClient.setQueryData(stateKey, next),
  });
  const stop = useMutation({
    mutationFn: () => libraryRequest(`${base}/stop`, citationStateSchema, libraryJson("POST", {})),
    onSuccess: (next) => queryClient.setQueryData(stateKey, next),
  });
  const [all, setAll] = useState(false);
  // The question to rank by starts as the project's review question, and is kept per project once typed.
  const questionKey = `citation-question:${project.id}`;
  const [question, setQuestion] = useState(() => readUnsaved<string>(questionKey) ?? "");
  useEffect(() => { if (question) writeUnsaved(questionKey, question); }, [questionKey, question]);
  const asked = question || state.data?.reviewQuestion || "";
  const fill = useMutation({
    mutationFn: () => libraryRequest(`${base}/fill`, citationStateSchema, libraryJson("POST", {})),
    onSuccess: (next) => queryClient.setQueryData(stateKey, next),
  });
  const rank = useMutation({
    mutationFn: () => libraryRequest(`${base}/rank`, citationStateSchema, libraryJson("POST", { question: asked })),
    onSuccess: (next) => queryClient.setQueryData(stateKey, next),
  });

  if (state.isPending) return <p role="status">Loading…</p>;
  if (state.isError) return <p className="reading-error" role="alert">{state.error.message}</p>;
  const { running, step, error, result } = state.data;
  if (running) {
    return (
      <div className="evidence-progress" role="status">
        <span className="chat-dots" aria-hidden="true"><i /><i /><i /></span>
        <span>{step}. You can leave this page.</span>
        <button type="button" className="text-action" disabled={stop.isPending} onClick={() => stop.mutate()}>Stop</button>
      </div>
    );
  }
  const total = result?.sources.length ?? project.papers.length;
  const cited = result?.candidates.filter(({ citedBy }) => citedBy.length >= citedByShown) ?? [];
  const shown = result?.rankedFor ? [...cited].sort(byFit) : cited;
  const ranking = state.data.rank;
  const filling = state.data.fill;
  const readPdfs = result?.sources.filter(({ pdf }) => pdf?.matched !== null && pdf?.matched !== undefined) ?? [];
  const rest = result?.candidates.filter(({ citedBy }) => citedBy.length < citedByShown) ?? [];
  const unknown = result?.sources.filter(({ references }) => references === null) ?? [];
  const without = result?.sources.filter(({ references }) => references === 0) ?? [];

  return (
    <div className="finder-review citation-finder">
      <header>
        <div>
          <h2>Follow citations</h2>
          <p className="help-text">Reader asks OpenAlex, a free index of scholarly papers, for the references of each paper in this project and counts how many of
            your papers cite each one. It sends each paper’s DOI or PMID, nothing else. Claude is used only if you ask it to rank them.</p>
        </div>
        <button type="button" className={result ? "secondary-action" : "primary-action"} disabled={start.isPending} onClick={() => start.mutate()}>
          <Network size={16} aria-hidden="true" />{start.isPending ? "Starting…" : result ? "Follow again" : `Find what these ${papersCount(project.papers.length)} cite`}
        </button>
      </header>
      {error && <p className="reading-error" role="alert">{error}</p>}
      {start.error && <p className="reading-error" role="alert">{start.error.message}</p>}
      {result && (
        <>
          <p className="finder-count" role="status">
            <strong>{shown.length === 1 ? "1 paper is" : `${shown.length} papers are`} cited by {citedByShown} or more of your {papersCount(total)}.</strong>{" "}
            {result.inProject > 0 && `References that are already in this project are left out (${result.inProject}).`}
          </p>
          {shown.length === 0 && <p className="help-text">No paper is cited by more than one of them.</p>}
          {filling && (
            <div className="citation-fill">
              <p className="help-text">
                For {papersCount(filling.papers)}, the PDF prints clearly more references than OpenAlex lists. Reader can read the {filling.entries === 1 ? "reference" : `${filling.entries} references`} OpenAlex is missing
                from the PDF and look each up in PubMed{filling.reading > 0 ? `; Claude reads the ${filling.reading} without a DOI or PMID` : ""}.
                {filling.leftOut.length > 0 && <> Their AI access keeps {filling.leftOut.join(", ")} from Claude: only references with a DOI or PMID are looked up there.</>}
              </p>
              {filling.reading > 0 && filling.costMicros === null
                ? <p className="help-text">Add your Claude key in Settings to read them.</p>
                : (
                  <button type="button" className="secondary-action" disabled={fill.isPending} onClick={() => fill.mutate()}>
                    <FileSearch size={16} aria-hidden="true" />
                    {fill.isPending ? "Starting…" : `Read the missing references${filling.reading > 0 && filling.costMicros !== null ? ` (about ${formatCost(filling.costMicros)})` : " (no Claude)"}`}
                  </button>
                )}
              {fill.error && <p className="reading-error" role="alert">{fill.error.message}</p>}
            </div>
          )}
          {ranking && ranking.papers > 0 && (
            <form className="citation-rank" onSubmit={(event) => { event.preventDefault(); if (asked.trim() && ranking.costMicros !== null) rank.mutate(); }}>
              <label className="form-field">
                {result.rankedFor ? "Ranked by fit to" : "Rank by fit to"}
                <textarea rows={2} maxLength={2000} value={asked} onChange={(event) => setQuestion(event.target.value)}
                  placeholder="Does this marker predict cardiovascular events?" />
                <small>Claude reads the title and abstract of the {papersCount(ranking.papers)} cited most and judges how well each fits this question. It sees no counts and none of your papers’ text.</small>
              </label>
              {ranking.costMicros === null
                ? <p className="help-text">Add your Claude key in Settings to rank them.</p>
                : (
                  <button type="submit" className="secondary-action" disabled={rank.isPending || !asked.trim()}>
                    <ListOrdered size={16} aria-hidden="true" />
                    {rank.isPending ? "Starting…" : `${result.rankedFor ? "Rank again" : `Rank ${papersCount(ranking.papers)} by fit`} (about ${formatCost(ranking.costMicros)})`}
                  </button>
                )}
              {rank.error && <p className="reading-error" role="alert">{rank.error.message}</p>}
            </form>
          )}
          <ol className="finder-list citation-list" aria-label="Papers cited by this project's papers">
            {(all ? [...shown, ...rest] : shown).map((candidate) => (
              <CandidateRow key={candidate.key} candidate={candidate} result={result} total={total} project={project} onSave={onSave} />
            ))}
          </ol>
          {rest.length > 0 && (
            <button type="button" className="text-action" onClick={() => setAll(!all)}>
              {all ? "Show only papers cited more than once" : `Show all (${rest.length} more, each cited once)`}
            </button>
          )}
          {(unknown.length > 0 || without.length > 0 || readPdfs.length > 0) && (
            <p className="help-text citation-sources">
              {unknown.length > 0 && <>OpenAlex does not know {unknown.map(({ paperId }) => result.studies[paperId]).join(", ")}. </>}
              {without.length > 0 && <>OpenAlex lists no references for {without.map(({ paperId }) => result.studies[paperId]).join(", ")}. </>}
              {readPdfs.length > 0 && <>Read from the PDF: {readPdfs.map(({ paperId, pdf }) => `${result.studies[paperId]} (${pdf!.matched} of ${pdf!.entries} references found)`).join(", ")}.</>}
            </p>
          )}
        </>
      )}
    </div>
  );
}
