import { useIsMutating, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, ChevronDown, Search, Sparkles } from "lucide-react";
import { Fragment, useEffect, useRef, useState } from "react";
import { z } from "zod";
import { libraryHighlightSchema, paperSchema } from "../shared/library";
import { literatureQuestionSchema, literatureSearchSchema, literatureSummarySchema, maxLoaded, pubMedPage } from "../shared/literature";
import type { LiteratureContext, LiteratureSearch } from "../shared/literature";
import { studyLabel } from "../shared/passages";
import { libraryJson, libraryRequest } from "./libraryRequest";
import { replaceUrl } from "./navigation";
import { currentLiteratureContext } from "./literatureContext";
import Markdown from "./Markdown";
import { showToast } from "./toasts";
import { useMenu } from "./useMenu";
import "./literature.css";

type Article = LiteratureSearch["results"][number];
const api = "/api/literature";
const proposalSchema = z.object({ query: z.string().min(1).max(4_000) });
const articles = (count: number) => `${count} ${count === 1 ? "article" : "articles"}`;

/** PubMed operators or field tags show that the text is already a search. */
const isPubMedQuery = (text: string) => /\b(?:AND|OR|NOT)\b|\[[a-z][a-z /:-]+\]/i.test(text) && /\b(?:AND|OR|NOT)\b|\[/.test(text);

function byline({ authors, journal, year }: Article) {
  const names = authors.length > 2 ? `${authors[0]} and ${authors.length - 1} more` : authors.join(" and ");
  return [names, journal, year].filter(Boolean).join(", ");
}

function searchTitle({ source, question }: LiteratureSearch) {
  return source === "similar" ? "Similar articles" : question;
}

/** How many more articles PubMed can give this search, as one page: 0 when there are none or Reader's ceiling is reached. */
function nextPage({ source, results, matched, considered }: LiteratureSearch) {
  if (source !== "pubmed" || results.length >= maxLoaded) return 0;
  const room = maxLoaded - results.length;
  // A search saved before the total was kept ended at 20 when PubMed had more.
  if (matched === null) return results.length >= pubMedPage ? Math.min(pubMedPage, room) : 0;
  return Math.max(0, Math.min(pubMedPage, matched - (considered ?? results.length), room));
}

function SearchForm({ context, initial, search, close }: {
  context: LiteratureContext | undefined;
  initial: { question: string; query: string | null };
  search: (input: { question: string; query: string; context?: LiteratureContext }) => Promise<unknown>;
  close?: () => void;
}) {
  const [text, setText] = useState(initial.question);
  const [query, setQuery] = useState(initial.query);
  const queryField = useRef<HTMLTextAreaElement>(null);
  const question = text.trim() || context?.selectedText?.slice(0, 10_000) || "";
  const direct = isPubMedQuery(text);
  const propose = useMutation({
    mutationFn: () => libraryRequest(`${api}/propose`, proposalSchema, libraryJson("POST", literatureQuestionSchema.parse({ question, context }))),
    onSuccess: (proposal) => setQuery(proposal.query),
  });
  const run = useMutation({ mutationFn: (sent: string) => search({ question, query: sent, context }) });
  const working = propose.isPending || run.isPending;
  const typed = text.trim().replace(/\s+/g, " ").slice(0, 4_000);

  return (
    <form className="search-form" onSubmit={(event) => {
      event.preventDefault();
      if (working) return;
      if (query?.trim()) run.mutate(query.trim());
      else if (direct) run.mutate(typed);
      else if (question) propose.mutate();
    }}>
      {context?.selectedText && (
        <blockquote className="note-quote">
          {context.selectedText}<small>{context.pageNumber ? `Selected on page ${context.pageNumber}` : "Selected in the paper"}</small>
        </blockquote>
      )}
      <textarea rows={2} autoFocus aria-label="Question" value={text} disabled={working} maxLength={10_000}
        placeholder={context?.selectedText ? "What do you want to know about this passage? (optional)" : "Ask a question, or type a PubMed search"}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          // Return submits, as in other search boxes. Shift-Return adds a line.
          if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
          event.preventDefault();
          // With a search already written, Return moves on to checking it instead of sending it.
          if (query !== null) queryField.current?.focus();
          else event.currentTarget.form?.requestSubmit();
        }} />
      {query !== null && (
        <label className="form-field">
          PubMed search
          <textarea ref={queryField} rows={Math.min(6, Math.max(2, Math.ceil(query.length / 90)))} value={query} disabled={working} maxLength={4_000} aria-describedby="query-help"
            onChange={(event) => setQuery(event.target.value)} />
          <small id="query-help">Check this before sending it to PubMed. You can change it.</small>
        </label>
      )}
      <div className="search-actions">
        {query !== null || direct ? (
          <button type="submit" className="primary-action" disabled={working || !(query ?? typed).trim()}>
            <Search size={16} aria-hidden="true" />{run.isPending ? "Searching…" : "Search PubMed"}
          </button>
        ) : (
          <button type="submit" className="primary-action" disabled={working || !question}>
            <Sparkles size={16} aria-hidden="true" />{propose.isPending ? "Writing the search…" : "Write PubMed search"}
          </button>
        )}
        {query !== null && (
          <button type="button" className="text-action" disabled={working || !question} onClick={() => propose.mutate()}>{propose.isPending ? "Writing…" : "Write it again"}</button>
        )}
        {query === null && !direct && (
          <button type="button" className="text-action" disabled={working || !typed} onClick={() => run.mutate(typed)}>
            {run.isPending ? "Searching…" : "Search these words as typed"}
          </button>
        )}
        {close && <button type="button" className="text-action" disabled={working} onClick={close}>Cancel</button>}
        {query === null && !direct && <small>Claude turns your question into a PubMed search for you to check.</small>}
      </div>
      {(propose.error || run.error) && <p className="reading-error" role="alert">{propose.error?.message ?? run.error?.message}</p>}
    </form>
  );
}

function AbstractSummary({ search, open }: { search: LiteratureSearch; open: (pmid: string) => void }) {
  if (!search.summary) return null;
  const { text, omitted } = search.summary;
  // Summaries saved by earlier versions ran their bullets together on one line, or kept half of a bold mark.
  const body = (text || "No sentences passed PMID verification.")
    .replace(/(\[PMID:\s*\d+\]\.?) - /gi, "$1\n- ").replace(/^(\s*(?:[-*•]\s+)?)\*\*\s+/gm, "$1");
  const cited = new Set([...text.matchAll(/\[PMID:\s*(\d+)\]/gi)].map((match) => match[1]));
  // Articles loaded after the summary were never read, so they are not "not cited".
  const covered = Math.min(search.summary.covered ?? search.results.length, search.results.length);
  const uncited = search.results.slice(0, covered).filter(({ pmid }) => !cited.has(pmid));
  return (
    <section className="article-detail" aria-label="Summary from abstracts only">
      <h2>Summary from abstracts only</h2>
      <p className="article-byline">Claude read only the abstracts in this list. Check the papers themselves before citing anything.</p>
      {covered < search.results.length && (
        <p className="literature-note">This summary read the first {articles(covered)}. Summarize again to include all {search.results.length}.</p>
      )}
      <Markdown text={body} renderText={(start, end) => body.slice(start, end).split(/(\[PMID:\s*\d+\])/i).map((part, index) => {
        const pmid = /^\[PMID:\s*(\d+)\]$/i.exec(part)?.[1];
        const article = search.results.find((result) => result.pmid === pmid);
        return pmid && article
          ? <button type="button" className="article-citation" key={index} title={article.title} onClick={() => open(pmid)}>
              {article.authors.length ? studyLabel(article) : `PMID ${pmid}`}
            </button>
          : <Fragment key={index}>{part}</Fragment>;
      })} />
      {omitted > 0 && (
        <p role="alert" className="literature-warning">
          {omitted} {omitted === 1 ? "sentence omitted" : "sentences omitted"} because the cited PMIDs could not be verified.
        </p>
      )}
      {uncited.length > 0 && (
        <section className="uncited-articles">
          <h3>{articles(uncited.length)} not cited above</h3>
          <p className="article-byline">These may still matter to your question. Open one to read its abstract.</p>
          <ul aria-label="Articles not cited">
            {uncited.map((article) => (
              <li key={article.pmid}>
                <button type="button" onClick={() => open(article.pmid)}>{article.title}</button>
                <small>{byline(article)}{!article.abstract?.trim() && ". No abstract to read."}</small>
              </li>
            ))}
          </ul>
        </section>
      )}
    </section>
  );
}

function ArticleDetail({ article, adding, add }: { article: Article; adding: boolean; add: () => void }) {
  return (
    <article className="article-detail" aria-label="Article">
      <h2>{article.title}</h2>
      {article.authors.length > 0 && <p className="article-byline">{article.authors.join(", ")}</p>}
      <p className="article-byline">{[article.journal, article.year].filter(Boolean).join(", ")}</p>
      <div className="article-actions">
        {article.addedPaperId
          ? <a href={`/paper/${article.addedPaperId}`} className="secondary-action">Open in library</a>
          : <button type="button" className="primary-action" disabled={adding} onClick={add}>{adding ? "Adding…" : "Add to library"}</button>}
        <a href={`https://pubmed.ncbi.nlm.nih.gov/${article.pmid}/`} target="_blank" rel="noreferrer">PubMed</a>
        {article.doi && <a href={`https://doi.org/${article.doi}`} target="_blank" rel="noreferrer">Publisher</a>}
      </div>
      {article.abstract
        ? article.abstract.split(/\n+/).map((paragraph, index) => {
            const heading = /^([A-Z][A-Z /&-]{3,40}):\s*/.exec(paragraph);
            return <p key={index}>{heading && <strong>{heading[1].charAt(0) + heading[1].slice(1).toLowerCase()}. </strong>}{heading ? paragraph.slice(heading[0].length) : paragraph}</p>;
          })
        : <p className="article-byline">PubMed has no abstract for this article.</p>}
    </article>
  );
}

function Results({ search, update }: { search: LiteratureSearch; update: (change: (search: LiteratureSearch) => LiteratureSearch) => void }) {
  const queryClient = useQueryClient();
  const [order, setOrder] = useState<"relevance" | "newest">("relevance");
  const [chosen, setChosen] = useState<string | null>(null);
  const [ticked, setTicked] = useState<Set<string>>(new Set());
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [failures, setFailures] = useState<{ title: string; message: string }[]>([]);
  const results = order === "newest" ? search.results.toSorted((left, right) => (right.year ?? 0) - (left.year ?? 0) || left.rank - right.rank) : search.results;
  const available = results.filter(({ addedPaperId }) => !addedPaperId);
  const selected = available.filter(({ pmid }) => ticked.has(pmid));
  const opened = chosen === "summary" && search.summary ? "summary" : results.find(({ pmid }) => pmid === chosen);
  const shown = opened ?? (search.summary ? "summary" : results.at(0));
  const summarizing = useIsMutating({ mutationKey: ["summarize-search", search.id] }) > 0;
  const summarize = useMutation({
    mutationKey: ["summarize-search", search.id],
    mutationFn: () => libraryRequest(`${api}/searches/${search.id}/summarize`, literatureSummarySchema, libraryJson("POST", {})),
    onSuccess: (summary) => { update((record) => ({ ...record, summary })); setChosen("summary"); },
  });
  const more = useMutation({
    mutationKey: ["more-articles", search.id],
    mutationFn: () => libraryRequest(`${api}/searches/${search.id}/more`, literatureSearchSchema, libraryJson("POST", {})),
    onSuccess: (loaded) => update((record) => ({ ...loaded, summary: loaded.summary ?? record.summary })),
  });
  const coming = nextPage(search);
  const unseen = search.matched !== null && search.matched > results.length;
  const ceiling = unseen && results.length >= maxLoaded;

  async function add(list: Article[]) {
    setFailures([]);
    let added = 0;
    for (const [index, article] of list.entries()) {
      setProgress({ done: index, total: list.length });
      try {
        const paper = await libraryRequest(`${api}/searches/${search.id}/results/${article.pmid}/queue`, paperSchema, libraryJson("POST", {}));
        added += 1;
        update((record) => ({ ...record, results: record.results.map((result) => result.pmid === article.pmid ? { ...result, addedPaperId: paper.id } : result) }));
        setTicked((known) => new Set([...known].filter((pmid) => pmid !== article.pmid)));
      } catch (error) {
        setFailures((known) => [...known, { title: article.title, message: error instanceof Error ? error.message : "Reader could not add this article." }]);
      }
    }
    setProgress(null);
    void queryClient.invalidateQueries({ queryKey: ["papers"] });
    if (added) showToast({ title: added === 1 ? "1 paper added to your library" : `${added} papers added to your library`, detail: "Attach a PDF to read and highlight it.", href: "/library" }, 8_000);
  }

  if (!results.length) {
    return <div className="empty-state"><h2>No articles matched</h2><p>Try fewer terms, or join alternatives with OR.</p></div>;
  }
  return (
    <section className="search-results" aria-label="PubMed results" data-open={!!opened}>
      <header>
        <label title={available.length ? undefined : "Every article is in your library"}>
          <input type="checkbox" aria-label="Select all articles that are not in the library" disabled={!available.length || !!progress}
            checked={available.length > 0 && selected.length === available.length}
            onChange={(event) => setTicked(new Set(event.target.checked ? available.map(({ pmid }) => pmid) : []))} />
          <span role="status">
            {progress ? `Adding ${progress.done + 1} of ${progress.total}…`
              : selected.length ? `${selected.length} selected`
              : unseen ? `Showing ${results.length.toLocaleString()} of ${search.matched?.toLocaleString()}` : articles(results.length)}
          </span>
        </label>
        {selected.length > 0 && (
          <button type="button" className="primary-action" disabled={!!progress} onClick={() => void add(selected)}>Add {articles(selected.length)}</button>
        )}
        <select aria-label="Order" value={order} onChange={(event) => setOrder(event.target.value === "newest" ? "newest" : "relevance")}>
          <option value="relevance">Best match</option>
          <option value="newest">Newest first</option>
        </select>
        <button type="button" className="secondary-action" disabled={summarizing || !results.some(({ abstract }) => abstract)} onClick={() => summarize.mutate()}>
          <Sparkles size={16} aria-hidden="true" />{summarizing ? "Reading abstracts…" : search.summary ? "Summarize again" : "Summarize abstracts"}
        </button>
      </header>
      {summarize.isError && <p className="reading-error" role="alert">{summarize.error.message}</p>}
      {failures.length > 0 && (
        <div className="reading-error" role="alert">Not added:<ul>{failures.map(({ title, message }) => <li key={title}>{title}: {message}</li>)}</ul></div>
      )}
      <div className="search-columns">
        <ul aria-label="Articles">
          {search.summary && (
            <li data-summary="true"><button type="button" aria-current={shown === "summary" ? "true" : undefined} onClick={() => setChosen("summary")}><strong>Summary of these abstracts</strong></button></li>
          )}
          {results.map((article) => (
            <li key={article.pmid}>
              <input type="checkbox" aria-label={`Select ${article.title}`} checked={!article.addedPaperId && ticked.has(article.pmid)} disabled={!!article.addedPaperId || !!progress}
                onChange={(event) => {
                  const next = new Set(ticked);
                  if (event.target.checked) next.add(article.pmid);
                  else next.delete(article.pmid);
                  setTicked(next);
                }} />
              <button type="button" aria-current={typeof shown === "object" && shown.pmid === article.pmid ? "true" : undefined} onClick={() => setChosen(article.pmid)}>
                <strong>{article.title}</strong>
                <small>{byline(article)}</small>
                {article.addedPaperId && <span className="status-label" data-status="done">In library</span>}
              </button>
            </li>
          ))}
          {(coming > 0 || ceiling || (unseen && order === "newest")) && (
            <li className="load-more">
              <div>
                {unseen && order === "newest" && <p>Newest first sorts only these {results.length}.</p>}
                {coming > 0
                  ? <button type="button" className="secondary-action" disabled={more.isPending} onClick={() => more.mutate()}>{more.isPending ? "Loading…" : `Load ${coming} more`}</button>
                  : ceiling && <p>Reader shows the first {maxLoaded}. Narrow the search to see others.</p>}
                {more.isError && <p className="reading-error" role="alert">{more.error.message}</p>}
              </div>
            </li>
          )}
        </ul>
        <div className="search-reading">
          <button type="button" className="text-action search-back" onClick={() => setChosen(null)}><ArrowLeft size={15} aria-hidden="true" />All articles</button>
          {shown === "summary" ? <AbstractSummary search={search} open={setChosen} />
            : shown && <ArticleDetail key={shown.pmid} article={shown} adding={!!progress} add={() => void add([shown])} />}
        </div>
      </div>
    </section>
  );
}

function PastSearches({ searches, open }: { searches: LiteratureSearch[]; open: (id: string) => void }) {
  return (
    <ul className="past-searches" aria-label="Past searches">
      {searches.map((search) => (
        <li key={search.id}>
          <button type="button" title={searchTitle(search)} onClick={() => open(search.id)}>
            <span>{searchTitle(search)}</span>
            <small>{new Date(search.createdAt).toLocaleDateString(undefined, { dateStyle: "medium" })}, {articles(search.results.length)}</small>
          </button>
        </li>
      ))}
    </ul>
  );
}

export default function Literature() {
  const queryClient = useQueryClient();
  const [start] = useState(() => {
    const { searchParams } = new URL(window.location.href);
    return { searchId: searchParams.get("search"), context: currentLiteratureContext(searchParams) };
  });
  const [activeId, setActiveId] = useState(start.searchId);
  const menu = useMenu();
  const [editing, setEditing] = useState(false);
  const [formVersion, setFormVersion] = useState(0);
  const highlights = useQuery({
    queryKey: ["paper-highlights", start.context?.paperId],
    queryFn: ({ signal }) => libraryRequest(`/api/papers/${start.context?.paperId}/highlights`, libraryHighlightSchema.array(), { signal }),
    enabled: !!start.context?.highlightId && !start.context.selectedText,
    retry: false,
  });
  const linked = highlights.data?.find(({ id }) => id === start.context?.highlightId);
  const routeContext = start.context && linked
    ? { ...start.context, pageNumber: linked.pageNumber, selectedText: linked.kind === "text" ? linked.quote : undefined } : start.context;

  const scope = new URLSearchParams();
  if (start.context) {
    scope.set("paperId", start.context.paperId);
    if (start.context.highlightId) scope.set("highlightId", start.context.highlightId);
  }
  const historyKey = ["literature-searches", scope.toString()];
  const history = useQuery({
    queryKey: historyKey,
    queryFn: ({ signal }) => libraryRequest(`${api}/searches${scope.size ? `?${scope}` : ""}`, literatureSearchSchema.array(), { signal }),
    retry: false,
  });
  const active = history.data?.find(({ id }) => id === activeId);
  const context = active ? active.context ?? undefined : routeContext;

  useEffect(() => {
    const url = new URL(window.location.href);
    if (activeId) url.searchParams.set("search", activeId);
    else url.searchParams.delete("search");
    replaceUrl(url);
  }, [activeId]);

  function open(id: string | null) {
    setActiveId(id);
    setEditing(false);
    setFormVersion((version) => version + 1);
  }
  async function search(input: { question: string; query: string; context?: LiteratureContext }) {
    const saved = await libraryRequest(`${api}/searches`, literatureSearchSchema, libraryJson("POST", input));
    queryClient.setQueryData<LiteratureSearch[]>(historyKey, (known = []) => [saved, ...known.filter(({ id }) => id !== saved.id)]);
    open(saved.id);
  }
  const waiting = (!!activeId && history.isPending) || (!!start.context?.highlightId && highlights.isLoading);
  const past = history.data ?? [];

  return (
    <main className="library literature" data-results={!!active}>
      <header className="page-heading">
        <h1>Find papers</h1>
        {context && <a className="header-link" href={`/paper/${context.paperId}`}>Back to paper</a>}
        {active && (
          <div className="heading-actions">
            {past.length > 1 && (
              <details className="menu" key={active.id} ref={menu}>
                <summary className="secondary-action">Past searches<ChevronDown size={16} aria-hidden="true" /></summary>
                <nav><PastSearches searches={past.filter(({ id }) => id !== active.id)} open={open} /></nav>
              </details>
            )}
            <button type="button" className="primary-action" onClick={() => open(null)}>New search</button>
          </div>
        )}
      </header>
      {history.isError && (
        <p role="alert" className="reading-error">
          {history.error.message}{" "}<button type="button" className="text-action" onClick={() => void history.refetch()}>Retry</button>
        </p>
      )}
      {waiting && <p role="status">Loading…</p>}
      {active && !editing && (
        <div className="search-summary">
          <div><strong>{searchTitle(active)}</strong>{active.query !== active.question && <small title={active.query}>{active.query}</small>}</div>
          {active.source === "pubmed" && <button type="button" className="text-action" onClick={() => setEditing(true)}>Edit search</button>}
        </div>
      )}
      {!waiting && (!active || editing) && (
        <SearchForm key={formVersion} context={context} search={search}
          initial={active ? { question: active.question, query: active.query } : { question: "", query: null }}
          close={active ? () => setEditing(false) : undefined} />
      )}
      {active && !editing && <Results key={active.id} search={active} update={(change) => {
        queryClient.setQueryData<LiteratureSearch[]>(historyKey, (known) => known?.map((record) => record.id === active.id ? change(record) : record));
      }} />}
      {!active && !waiting && past.length > 0 && (
        <section className="past-section">
          <h2>{start.context?.highlightId ? "Searches for this highlight" : start.context ? "Searches for this paper" : "Past searches"}</h2>
          <PastSearches searches={past} open={open} />
        </section>
      )}
    </main>
  );
}
