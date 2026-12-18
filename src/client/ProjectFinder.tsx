import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Sparkles } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { z } from "zod";
import { articleCountSchema, maxRanked, projectArticlesSchema } from "../shared/literature";
import type { LiteratureSearch } from "../shared/literature";
import { projectDetailsSchema } from "../shared/projects";
import type { ProjectDetails } from "../shared/projects";
import { libraryJson, libraryRequest } from "./libraryRequest";
import { formatCost } from "./money";
import CitationFinder from "./CitationFinder";
import ListFinder from "./ListFinder";
import { showToast } from "./toasts";
import { readUnsaved, writeUnsaved } from "./unsaved";
import "./literature.css";

const proposalSchema = z.object({ query: z.string() });
const articles = (count: number) => `${count.toLocaleString()} ${count === 1 ? "article" : "articles"}`;
interface Draft { topic: string; query: string | null; wanted: number }

function Review({ project, search, onSave, change, close }: {
  project: ProjectDetails;
  search: LiteratureSearch;
  onSave: (project: ProjectDetails) => void;
  change: () => void;
  close: () => void;
}) {
  const members = new Set(project.papers.map(({ id }) => id));
  const inProject = (paperId: string | null) => !!paperId && members.has(paperId);
  const available = search.results.filter(({ addedPaperId }) => !inProject(addedPaperId));
  const [dropped, setDropped] = useState<Set<string>>(new Set());
  const [cloud, setCloud] = useState(true);
  const chosen = available.filter(({ pmid }) => !dropped.has(pmid));
  const add = useMutation({
    mutationFn: () => libraryRequest(`/api/projects/${project.id}/articles/add`, projectDetailsSchema, libraryJson("POST", {
      searchId: search.id, pmids: chosen.map(({ pmid }) => pmid), cloud,
    })),
    onSuccess: (updated) => {
      showToast({ title: `${articles(chosen.length)} added to this project` }, 6_000);
      onSave(updated);
      close();
    },
  });

  return (
    <div className="finder-review">
      <header>
        <div>
          <h2>{articles(search.results.length)} for this project</h2>
          <p className="help-text">
            {search.matched !== null && `PubMed has ${articles(search.matched)} for this search. `}
            {search.matched !== null && search.considered !== null && search.matched > search.considered
              ? `Claude read the abstracts of the ${search.considered} that PubMed put first, not the other ${(search.matched - search.considered).toLocaleString()}, and chose these.`
              : "Claude read all their abstracts and chose these."} It has not read the full papers.
          </p>
        </div>
        <button type="button" className="secondary-action" disabled={add.isPending} onClick={change}>Change search</button>
      </header>
      <ol className="finder-list" aria-label="Suggested articles">
        {search.results.map((article) => {
          const member = inProject(article.addedPaperId);
          return (
            <li key={article.pmid} data-chosen={!member && !dropped.has(article.pmid)}>
              <input type="checkbox" aria-label={`Include ${article.title}`} disabled={member || add.isPending} checked={member || !dropped.has(article.pmid)}
                onChange={(event) => {
                  const next = new Set(dropped);
                  if (event.target.checked) next.delete(article.pmid);
                  else next.add(article.pmid);
                  setDropped(next);
                }} />
              <div>
                <a href={`https://pubmed.ncbi.nlm.nih.gov/${article.pmid}/`} target="_blank" rel="noreferrer">{article.title}</a>
                <small>{[article.authors.length > 2 ? `${article.authors[0]} and ${article.authors.length - 1} more` : article.authors.join(" and "), article.journal, article.year].filter(Boolean).join(", ")}</small>
                {article.reason && <p>{article.reason}</p>}
                {member ? <span className="status-label" data-status="done">In this project</span> : article.addedPaperId && <span className="status-label">In your library</span>}
                {article.abstract && <details><summary>Abstract</summary><p>{article.abstract}</p></details>}
              </div>
            </li>
          );
        })}
      </ol>
      <footer>
        {add.isError && <p className="reading-error" role="alert">{add.error.message}</p>}
        <label><input type="checkbox" checked={cloud} disabled={add.isPending} onChange={(event) => setCloud(event.target.checked)} />Let Claude read the new papers. The evidence table needs this.</label>
        <button type="button" className="primary-action" disabled={!chosen.length || add.isPending} onClick={() => add.mutate()}>
          {add.isPending ? "Adding…" : chosen.length ? `Add ${articles(chosen.length)}` : "Nothing selected"}
        </button>
      </footer>
    </div>
  );
}

function SearchSetup({ project, draft, change, started, cancel }: {
  project: ProjectDetails;
  draft: Draft;
  change: (draft: Draft) => void;
  started: () => void;
  cancel?: () => void;
}) {
  const { topic, query, wanted } = draft;
  const count = useMutation({
    mutationFn: (text: string) => libraryRequest("/api/literature/count", articleCountSchema, libraryJson("POST", { query: text })),
  });
  const propose = useMutation({
    mutationFn: () => libraryRequest("/api/literature/propose", proposalSchema, libraryJson("POST", { question: topic.trim() })),
    onSuccess: (proposal) => { change({ ...draft, query: proposal.query }); count.mutate(proposal.query); },
  });
  const find = useMutation({
    mutationFn: () => libraryRequest(`/api/projects/${project.id}/articles`, projectArticlesSchema, libraryJson("POST", { topic: topic.trim(), query: query?.trim(), wanted })),
    onSuccess: started,
  });
  // A changed search needs a new count before it is used.
  const counted = count.data && count.variables === query?.trim() ? count.data : undefined;
  const busy = propose.isPending || find.isPending;
  const validNumber = Number.isInteger(wanted) && wanted >= 1 && wanted <= 50;
  const error = propose.error ?? count.error ?? find.error;

  return (
    <form className="search-form" onSubmit={(event) => {
      event.preventDefault();
      if (busy || count.isPending) return;
      if (query === null) { if (topic.trim()) propose.mutate(); }
      else if (!counted) { if (query.trim()) count.mutate(query.trim()); }
      else if (counted.count && validNumber && topic.trim()) find.mutate();
    }}>
      <h2>Find articles for this project</h2>
      <label className="form-field">
        What is it about?
        <textarea rows={3} autoFocus value={topic} disabled={busy} maxLength={10_000} onChange={(event) => change({ ...draft, topic: event.target.value })} />
        <small>Name the exposure, the outcome, and the people. Claude uses this to write the search and to choose articles.</small>
      </label>
      {query !== null && (
        <label className="form-field">
          PubMed search
          <textarea rows={Math.min(7, Math.max(2, Math.ceil(query.length / 90)))} value={query} disabled={busy} maxLength={4_000}
            onChange={(event) => change({ ...draft, query: event.target.value })} onBlur={() => { if (query.trim() && !counted && !count.isPending) count.mutate(query.trim()); }} />
        </label>
      )}
      {counted && (
        <div className="finder-count" role="status">
          <strong>PubMed has {articles(counted.count)} for this search.</strong>
          {counted.count === 0 ? " Use fewer terms, or join alternatives with OR."
            : counted.count > 2000 ? ` That is broad. Claude will read only the ${maxRanked} that PubMed puts first, so a narrower search may serve you better.`
              : counted.count > maxRanked ? ` Claude will read the ${maxRanked} that PubMed puts first. The other ${(counted.count - maxRanked).toLocaleString()} are left out and can include key papers, so narrow the search or run two.` : " Claude will read them all."}
        </div>
      )}
      {counted && counted.count > 0 && (
        <label className="finder-wanted">
          Keep the best
          <input type="number" min={1} max={50} aria-label="Number of articles" value={Number.isNaN(wanted) ? "" : wanted} disabled={busy} onChange={(event) => change({ ...draft, wanted: event.target.valueAsNumber })} />
          articles{!validNumber && <span className="reading-error">Choose 1 to 50.</span>}
        </label>
      )}
      <div className="search-actions">
        {query === null ? (
          <button type="submit" className="primary-action" disabled={!topic.trim() || busy}><Sparkles size={16} aria-hidden="true" />{propose.isPending ? "Writing the search…" : "Write PubMed search"}</button>
        ) : counted ? (
          <button type="submit" className="primary-action" disabled={!counted.count || !validNumber || !topic.trim() || busy}>
            <Sparkles size={16} aria-hidden="true" />{find.isPending ? "Starting…" : validNumber ? `Find the best ${wanted}` : "Find the best"}
          </button>
        ) : (
          <button type="submit" className="primary-action" disabled={!query.trim() || count.isPending || busy}>{count.isPending ? "Counting…" : "Count articles"}</button>
        )}
        {query === null
          ? <button type="button" className="text-action" disabled={busy} onClick={() => change({ ...draft, query: "" })}>Type my own search</button>
          : <button type="button" className="text-action" disabled={!topic.trim() || busy} onClick={() => propose.mutate()}>{propose.isPending ? "Writing…" : "Write it again"}</button>}
        {cancel && <button type="button" className="text-action" disabled={busy} onClick={cancel}>Cancel</button>}
        {counted && counted.count > 0 && <small>{counted.costMicros === null ? "Uses your AI provider." : `Costs about ${formatCost(counted.costMicros)}.`}</small>}
      </div>
      {error && <p className="reading-error" role="alert">{error.message}</p>}
    </form>
  );
}

/** Look for articles on PubMed, rank them for the project, and add the chosen ones. */
export default function ProjectFinder({ project, onSave, close }: { project: ProjectDetails; onSave: (project: ProjectDetails) => void; close: () => void }) {
  const queryClient = useQueryClient();
  const stateKey = ["project-articles", project.id];
  const draftKey = `project-find:${project.id}`;
  const state = useQuery({
    queryKey: stateKey,
    queryFn: ({ signal }) => libraryRequest(`/api/projects/${project.id}/articles`, projectArticlesSchema, { signal }),
    retry: false,
    refetchInterval: ({ state: { data } }) => data?.running ? 1000 : false,
  });
  const [draft, setDraft] = useState<Draft>(() => ({ topic: project.name, query: null, wanted: 15, ...readUnsaved<Partial<Draft>>(draftKey) }));
  useEffect(() => writeUnsaved(draftKey, draft), [draftKey, draft]);
  const [changing, setChanging] = useState(false);
  const running = state.data?.running ?? false;
  const wasRunning = useRef(false);
  useEffect(() => {
    if (wasRunning.current && !running) void queryClient.invalidateQueries({ queryKey: ["ai-settings"] });
    wasRunning.current = running;
  }, [running, queryClient]);
  const search = state.data?.search;
  // Search a topic, find the papers of a pasted list (M68), or follow the project's citations (M82). Kept per project.
  const modeKey = `project-find-mode:${project.id}`;
  const [mode, setMode] = useState<"topic" | "list" | "citations">(() => {
    const saved = readUnsaved<string>(modeKey);
    return saved === "list" || saved === "citations" ? saved : "topic";
  });
  useEffect(() => writeUnsaved(modeKey, mode), [modeKey, mode]);
  const modes = (
    <div className="finder-modes" role="radiogroup" aria-label="How to find articles">
      {([["topic", "Search a topic"], ["list", "Find these papers"], ["citations", "Follow citations"]] as const).map(([value, label]) => (
        <label key={value} data-checked={mode === value}>
          <input type="radio" name={`finder-mode-${project.id}`} checked={mode === value} onChange={() => setMode(value)} />{label}
        </label>
      ))}
    </div>
  );

  if (mode === "citations") {
    return (
      <section className="project-tab" aria-label="Find articles">
        <button type="button" className="text-action finder-back" onClick={close}><ArrowLeft size={15} aria-hidden="true" />Project papers</button>
        {modes}
        <CitationFinder project={project} onSave={onSave} />
      </section>
    );
  }
  if (mode === "list") {
    return (
      <section className="project-tab" aria-label="Find articles">
        <button type="button" className="text-action finder-back" onClick={close}><ArrowLeft size={15} aria-hidden="true" />Project papers</button>
        {modes}
        <ListFinder project={project} onSave={onSave} close={close} />
      </section>
    );
  }
  return (
    <section className="project-tab" aria-label="Find articles">
      <button type="button" className="text-action finder-back" onClick={close}><ArrowLeft size={15} aria-hidden="true" />Project papers</button>
      {modes}
      {state.isPending && <p role="status">Loading…</p>}
      {state.isError && <p className="reading-error" role="alert">{state.error.message}</p>}
      {state.data?.error && <p className="reading-error" role="alert">{state.data.error}</p>}
      {running && (
        <div className="evidence-progress" role="status">
          <span className="chat-dots" aria-hidden="true"><i /><i /><i /></span>
          <span>{state.data?.step}. This can take a minute, and you can leave this page.</span>
        </div>
      )}
      {state.data && !running && (search && !changing && !state.data.error
        ? <Review key={search.id} project={project} search={search} onSave={onSave} change={() => {
            setDraft({ ...draft, topic: search.question, query: search.query });
            setChanging(true);
          }} close={close} />
        : <SearchSetup project={project} draft={draft} change={setDraft} cancel={changing ? () => setChanging(false) : undefined}
            started={() => { setChanging(false); void queryClient.invalidateQueries({ queryKey: stateKey }); }} />)}
    </section>
  );
}
