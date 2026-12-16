import { useIsMutating, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { literatureSearchSchema, type LiteratureSearch } from "../shared/literature";
import { projectDetailsSchema, type ProjectDetails } from "../shared/projects";
import { evidenceQuerySchema, libraryCandidatesSchema, maxStronger, strongerPool, studyDesign, type LibraryCandidate } from "../shared/stronger-evidence";
import type { CitedSentence } from "./citedSentence";
import { ownTextConsentCode } from "../shared/manuscript-assist";
import { libraryJson, libraryRequest, ReaderRequestError } from "./libraryRequest";
import { useOwnTextConsent } from "./OwnTextConsent";
import { consentQuestion } from "./ownTextWording";
import { chipLabel, citationSpans } from "./manuscriptMarks";
import { MatchText, shortLead } from "./paperMatches";
import { showToast } from "./toasts";
import "./stronger-evidence.css";

/**
 * The PubMed search and its studies for each sentence, for as long as this window is open, so closing the panel,
 * opening a paper or a slip of a key does not throw away what Claude was paid to choose.
 */
const pubMedParts = new Map<string, { query: string; search: LiteratureSearch | null }>();
const partKey = (projectId: string, sentence: string) => `${projectId}\n${sentence}`;
/** Adding goes one paper at a time: adding a library paper sends the whole list of project papers. */
const addKey = (projectId: string) => ["stronger-add", projectId];

const byline = ({ authors, journal, year }: { authors: string[]; journal: string | null; year: number | null }) =>
  [authors.length > 2 ? `${authors[0]} and ${authors.length - 1} more` : authors.join(" and "), journal, year].filter(Boolean).join(", ");

/** The sentence with each citation named by its papers: the page's numbers would say nothing here. */
function shownSentence(sentence: string, papers: ProjectDetails["papers"]) {
  let shown = "";
  let at = 0;
  for (const span of citationSpans(sentence)) {
    shown += sentence.slice(at, span.from) + chipLabel(span.keys, papers).label;
    at = span.to;
  }
  return shown + sentence.slice(at);
}

const paperLink = (candidate: LibraryCandidate, terms: string[]) => candidate.place?.kind === "page" && candidate.place.pageNumber
  ? `/paper/${candidate.paperId}?${new URLSearchParams({ page: String(candidate.place.pageNumber), words: terms.join(" ") })}`
  : `/paper/${candidate.paperId}`;

function LibraryList({ project, claim, members, save }: {
  project: ProjectDetails;
  claim: CitedSentence;
  members: Set<string>;
  save: (paperIds: string[]) => Promise<void>;
}) {
  const found = useQuery({
    queryKey: ["stronger-library", project.id, claim.sentence, claim.sourcePaperIds],
    queryFn: ({ signal }) => libraryRequest(`/api/projects/${project.id}/stronger/library`, libraryCandidatesSchema,
      { ...libraryJson("POST", { sentence: claim.sentence, sourcePaperIds: claim.sourcePaperIds }), signal }),
    retry: false,
  });
  const add = useMutation({ mutationKey: addKey(project.id), mutationFn: (paperId: string) => save([...project.papers.map(({ id }) => id), paperId]) });
  const adding = useIsMutating({ mutationKey: addKey(project.id) }) > 0;

  if (found.isPending) return <p role="status">Looking through your library…</p>;
  if (found.isError) return <p className="reading-error" role="alert">{found.error.message}</p>;
  const { terms, candidates } = found.data;
  if (!candidates.length) return <p className="help-text">No other paper in your library has this sentence’s words.</p>;
  return (
    <>
      {add.isError && <p className="reading-error" role="alert">{add.error.message}</p>}
      <ol className="stronger-list" aria-label="Papers in your library">
        {candidates.map((candidate) => {
          const member = members.has(candidate.paperId);
          return (
            <li key={candidate.paperId}>
              <a href={paperLink(candidate, terms)}>{candidate.title}</a>
              <small>{byline(candidate)}</small>
              {candidate.place && (
                <p className="stronger-place">
                  <span>{candidate.place.kind === "abstract" ? "Abstract" : candidate.place.kind === "note" ? "Note" : `p. ${candidate.place.pageNumber}`}: </span>
                  <MatchText parts={shortLead(candidate.place.parts)} />
                </p>
              )}
              <div className="stronger-row-actions">
                {member
                  ? <span className="status-label" data-status="done">{candidate.cited ? "Cited in your text" : "In this project"}</span>
                  : (
                    <button type="button" className="secondary-action" disabled={adding} onClick={() => add.mutate(candidate.paperId)}>
                      {add.isPending && add.variables === candidate.paperId ? "Adding…" : "Add to project"}
                    </button>
                  )}
              </div>
            </li>
          );
        })}
      </ol>
    </>
  );
}

function PubMedResults({ project, search, members, onAdded }: {
  project: ProjectDetails;
  search: LiteratureSearch;
  members: Set<string>;
  onAdded: (project: ProjectDetails) => void;
}) {
  const [cloud, setCloud] = useState(true);
  const add = useMutation({
    mutationKey: addKey(project.id),
    mutationFn: (pmid: string) => libraryRequest(`/api/projects/${project.id}/articles/add`, projectDetailsSchema,
      libraryJson("POST", { searchId: search.id, pmids: [pmid], cloud })),
    onSuccess: (updated) => {
      showToast({ title: "Added to this project" }, 4_000);
      onAdded(updated);
    },
  });
  const adding = useIsMutating({ mutationKey: addKey(project.id) }) > 0;
  return (
    <>
      <p className="help-text">
        {search.matched !== null && `PubMed has ${search.matched.toLocaleString()} ${search.matched === 1 ? "study" : "studies"} for this search. `}
        Claude read the abstracts of the {search.considered ?? strongerPool} that PubMed put first and chose {search.results.length === 1 ? "this one" : `these ${search.results.length}`}. It has not read the full papers.
      </p>
      <ol className="stronger-list" aria-label="Stronger studies from PubMed">
        {search.results.map((article) => {
          // The saved search does not change when a study is added, so the project's own papers say what is in it.
          const member = (!!article.addedPaperId && members.has(article.addedPaperId)) || project.papers.some(({ pmid }) => pmid === article.pmid);
          const design = studyDesign(article.publicationTypes);
          return (
            <li key={article.pmid}>
              {design && <span className="stronger-design">{design}</span>}
              <a href={`https://pubmed.ncbi.nlm.nih.gov/${article.pmid}/`} target="_blank" rel="noreferrer">{article.title}</a>
              <small>{byline(article)}</small>
              {article.reason && <p>{article.reason}</p>}
              {article.abstract && <details><summary>Abstract</summary><p>{article.abstract}</p></details>}
              <div className="stronger-row-actions">
                {member ? <span className="status-label" data-status="done">In this project</span> : (
                  <>
                    {article.addedPaperId && <span className="status-label">In your library</span>}
                    <button type="button" className="secondary-action" disabled={adding} onClick={() => add.mutate(article.pmid)}>
                      {add.isPending && add.variables === article.pmid ? "Adding…" : "Add to project"}
                    </button>
                  </>
                )}
              </div>
            </li>
          );
        })}
      </ol>
      {add.isError && <p className="reading-error" role="alert">{add.error.message}</p>}
      <label className="stronger-cloud">
        <input type="checkbox" checked={cloud} disabled={add.isPending} onChange={(event) => setCloud(event.target.checked)} />
        Let Claude read the papers you add. The evidence table needs this.
      </label>
    </>
  );
}

/** The one permission question, asked where the request was refused; a yes sends the request again. */
function AllowAndContinue({ question, pending, failed, allow }: { question: string; pending: boolean; failed: Error | null; allow: () => void }) {
  return (
    <div className="own-text-question">
      <p>{question}</p>
      <button type="button" className="primary-action" disabled={pending} onClick={allow}>Allow and continue</button>
      {failed && <p role="alert" className="reading-error">{failed.message}</p>}
    </div>
  );
}

function PubMedPart({ project, claim, members, onAdded, saved }: {
  project: ProjectDetails;
  claim: CitedSentence;
  members: Set<string>;
  onAdded: (project: ProjectDetails) => void;
  saved: () => Promise<boolean>;
}) {
  // Both requests use Claude, so each runs only on its own click and stops when the panel closes.
  const stop = useRef(new AbortController());
  useEffect(() => {
    const controller = new AbortController();
    stop.current = controller;
    return () => controller.abort();
  }, []);
  const kept = partKey(project.id, claim.sentence);
  const [query, setQueryText] = useState<string | null>(() => pubMedParts.get(kept)?.query ?? null);
  const [results, setResultsList] = useState<LiteratureSearch | null>(() => pubMedParts.get(kept)?.search ?? null);
  const setQuery = (text: string) => {
    setQueryText(text);
    pubMedParts.set(kept, { query: text, search: pubMedParts.get(kept)?.search ?? null });
  };
  const setResults = (search: LiteratureSearch) => {
    setResultsList(search);
    pubMedParts.set(kept, { query: pubMedParts.get(kept)?.query ?? search.query, search });
  };
  const claimBody = { sentence: claim.sentence, sourcePaperIds: claim.sourcePaperIds };
  // A sentence about the owner's study goes only with their permission: the panel asks in place and then goes on.
  const { consent, answer } = useOwnTextConsent(project.id);
  const needsConsent = (error: Error | null) => error instanceof ReaderRequestError && error.code === ownTextConsentCode;
  // The server judges the sentence on the saved page (rule 14), so what was typed a moment ago is saved first.
  const ready = async () => {
    if (!(await saved())) throw new Error("Your latest changes are not saved yet, so nothing was sent. See the message above the page.");
  };
  const write = useMutation({
    mutationFn: async () => {
      await ready();
      return libraryRequest(`/api/projects/${project.id}/stronger/query`, evidenceQuerySchema,
        { ...libraryJson("POST", claimBody), signal: stop.current.signal });
    },
    onSuccess: (written) => setQuery(written.query),
  });
  const search = useMutation({
    mutationFn: async (text: string) => {
      await ready();
      return libraryRequest(`/api/projects/${project.id}/stronger/pubmed`, literatureSearchSchema,
        { ...libraryJson("POST", { ...claimBody, query: text }), signal: stop.current.signal });
    },
    onSuccess: setResults,
  });

  if (query === null) {
    return (
      <>
        <p className="help-text">Claude writes a PubMed search from this sentence’s words. Your numbers and citations are left out.</p>
        {write.isError && <p className="reading-error" role="alert">{write.error.message}</p>}
        {needsConsent(write.error) ? (
          <AllowAndContinue question={consentQuestion(consent.data?.provider)} pending={answer.isPending} failed={answer.error}
            allow={() => answer.mutate(true, { onSuccess: () => write.mutate() })} />
        ) : (
          <button type="button" className="secondary-action" disabled={write.isPending} onClick={() => write.mutate()}>
            {write.isPending ? "Writing the search…" : "Also search PubMed"}
          </button>
        )}
      </>
    );
  }
  return (
    <>
      <label className="stronger-query">
        <span>PubMed search</span>
        <textarea aria-label="PubMed search" rows={4} value={query} disabled={search.isPending}
          onChange={(event) => { setQuery(event.target.value); if (search.isError) search.reset(); }} />
      </label>
      <p className="help-text">PubMed receives exactly this search. Claude then reads up to {strongerPool} abstracts and keeps at most {maxStronger} studies stronger than the current source.</p>
      {search.isError && <p className="reading-error" role="alert">{search.error.message}</p>}
      {needsConsent(search.error) && (
        <AllowAndContinue question={consentQuestion(consent.data?.provider)} pending={answer.isPending} failed={answer.error}
          allow={() => answer.mutate(true, { onSuccess: () => search.mutate(query.trim()) })} />
      )}
      <button type="button" className="primary-action" disabled={!query.trim() || search.isPending} onClick={() => search.mutate(query.trim())}>
        {search.isPending ? "Searching…" : "Search PubMed"}
      </button>
      {results && <PubMedResults project={project} search={results} members={members} onAdded={onAdded} />}
    </>
  );
}

/**
 * Find stronger evidence for one cited sentence: papers in the library first, at no cost, then PubMed on request.
 * Nothing here writes to the page; a paper reaches the text only when the author cites it.
 */
export default function StrongerEvidence({ project, claim, close, saved }: {
  project: ProjectDetails;
  claim: CitedSentence;
  close: () => void;
  /** Saves what is typed in the page now; false when it could not. */
  saved: () => Promise<boolean>;
}) {
  const queryClient = useQueryClient();
  const members = new Set(project.papers.map(({ id }) => id));
  const panel = useRef<HTMLElement>(null);
  // Below the page on a narrow window, the panel is brought into view when it opens.
  useEffect(() => {
    panel.current?.scrollIntoView({ block: "nearest" });
  }, []);
  const onAdded = (updated: ProjectDetails) => {
    queryClient.setQueryData(["project", project.id], updated);
    void queryClient.invalidateQueries({ queryKey: ["papers"] });
  };
  async function save(paperIds: string[]) {
    onAdded(await libraryRequest(`/api/projects/${project.id}/papers`, projectDetailsSchema, libraryJson("PUT", { paperIds })));
    showToast({ title: "Added to this project" }, 4_000);
  }

  return (
    <aside ref={panel} className="project-note-tray stronger-evidence" aria-label="Stronger evidence">
      <div className="note-tray-heading">
        <h2>Stronger evidence</h2>
        <button type="button" className="icon-action" aria-label="Close" title="Close" onClick={close}><X size={18} aria-hidden="true" /></button>
      </div>
      <blockquote className="stronger-sentence">{shownSentence(claim.sentence, project.papers)}</blockquote>
      <section aria-label="In your library">
        <h3>In your library</h3>
        <LibraryList project={project} claim={claim} members={members} save={save} />
      </section>
      <section aria-label="PubMed">
        <h3>PubMed</h3>
        <PubMedPart project={project} claim={claim} members={members} onAdded={onAdded} saved={saved} />
      </section>
    </aside>
  );
}
