import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, Pencil, Search, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { z } from "zod";
import { paperSchema, readStatusSchema } from "../shared/library";
import type { Paper } from "../shared/library";
import type { PaperMatches } from "../shared/search";
import { projectSchema } from "../shared/projects";
import { readStatusLabels } from "./labels";
import { libraryRequest } from "./libraryRequest";
import { replaceUrl } from "./navigation";
import { rememberList } from "./openedFrom";
import PaperDetails from "./PaperDetails";
import { PaperMatchList, usePaperMatches } from "./paperMatches";
import { deletePapers } from "./paperActions";
import { useGrowingList } from "./useGrowingList";

interface Filters {
  q: string;
  status: string;
  tag: string;
  year: string;
  projectId: string;
}

/** Not a read status, but looked for in the same way. */
const noPdf = "no-pdf";
const emptyFilters: Filters = { q: "", status: "", tag: "", year: "", projectId: "" };

function usePapers(filters: Filters = emptyFilters) {
  const query = new URLSearchParams();
  if (filters.q.trim()) query.set("q", filters.q.trim());
  if (filters.status === noPdf) query.set("pdf", "none");
  else if (filters.status) query.set("status", filters.status);
  if (filters.tag.trim()) query.set("tag", filters.tag.trim());
  if (/^\d{4}$/.test(filters.year)) query.set("year", filters.year);
  if (filters.projectId) query.set("projectId", filters.projectId);
  const queryString = query.toString();

  return useQuery({
    queryKey: ["papers", queryString],
    queryFn: ({ signal }) => libraryRequest(
      queryString ? `/api/papers?${queryString}` : "/api/papers",
      paperSchema.array(),
      { signal },
    ),
    retry: false,
  });
}

const noPapers: Paper[] = [];
const exportFormats = { bibtex: "BibTeX", ris: "RIS", "csl-json": "CSL-JSON" };

function authorLine(authors: string[]) {
  if (authors.length <= 3) return authors.join(", ");
  return `${authors.slice(0, 3).join(", ")} and ${authors.length - 3} more`;
}

function PaperRow({ paper, edit, selection, match, query }: {
  paper: Paper; edit: () => void; match?: PaperMatches; query: string; selection?: { checked: boolean; disabled: boolean; toggle: () => void };
}) {
  return (
    <li className="paper-row" data-selected={selection?.checked}>
      <div className="paper-row-main">
        {selection ? (
          <label className="paper-row-title">
            <input type="checkbox" checked={selection.checked} disabled={selection.disabled} onChange={selection.toggle} />{paper.title}
          </label>
        ) : <a className="paper-row-title" href={`/paper/${paper.id}`}>{paper.title}</a>}
        {paper.authors.length > 0 && <span className="paper-row-authors">{authorLine(paper.authors)}</span>}
        {match && match.places.length > 0 && !selection && <PaperMatchList match={match} query={query} />}
        {(paper.sourceFormat === "docx" || (paper.fileSha256 && !paper.hasTextLayer) || !paper.fileSha256 || paper.tags.length > 0) && (
          <span className="paper-row-badges">
            {paper.sourceFormat === "docx" && <span className="reading-badge">Word</span>}
            {paper.fileSha256 && !paper.hasTextLayer && <span className="reading-badge" data-tone="amber">Scanned</span>}
            {!paper.fileSha256 && <span className="reading-badge" data-tone="amber">No file</span>}
            {paper.tags.map((tag) => <span className="reading-badge" key={tag}>{tag}</span>)}
          </span>
        )}
      </div>
      <span className="paper-row-source">{paper.journal}</span>
      <span className="paper-row-year">{paper.year}</span>
      <span className="status-label" data-status={paper.readStatus}>{readStatusLabels[paper.readStatus]}</span>
      <button type="button" className="icon-action" aria-label={`Edit details for ${paper.title}`} title="Edit details" onClick={edit}>
        <Pencil size={16} />
      </button>
    </li>
  );
}

export default function Library() {
  const [filters, setFilters] = useState(() => {
    const query = new URLSearchParams(window.location.search);
    const projectId = query.get("projectId") ?? "";
    const status = readStatusSchema.or(z.literal(noPdf)).safeParse(query.get("status"));
    return {
      q: query.get("q") ?? "", tag: query.get("tag") ?? "", year: query.get("year") ?? "",
      status: status.success ? status.data : "", projectId: /^[A-Z0-9]{26}$/i.test(projectId) ? projectId : "",
    };
  });
  const [editing, setEditing] = useState(() => new URLSearchParams(window.location.search).get("paperId"));
  const papers = usePapers(filters);
  const matches = usePaperMatches(filters.q);
  const projects = useQuery({
    queryKey: ["projects"],
    queryFn: ({ signal }) => libraryRequest("/api/projects", projectSchema.array(), { signal }),
    retry: false,
  });
  const isFiltered = Object.values(filters).some((value) => value.trim());
  const list = useGrowingList(papers.data ?? noPapers, JSON.stringify(filters));
  const queryClient = useQueryClient();
  const [selected, setSelected] = useState<ReadonlySet<string> | null>(null);
  // A paper that a filter hides is never deleted unseen.
  const chosen = selected ? (papers.data ?? noPapers).filter(({ id }) => selected.has(id)) : noPapers;
  const allChosen = !!papers.data?.length && chosen.length === papers.data.length;
  const remove = useMutation({ mutationFn: (list: Paper[]) => deletePapers(queryClient, list), onSuccess: () => setSelected(null) });
  const editedPaper = papers.data?.find(({ id }) => id === editing);

  useEffect(() => {
    // Coming back from a paper keeps the same list.
    const url = new URL(window.location.href);
    for (const [name, value] of Object.entries(filters)) {
      if (value.trim()) url.searchParams.set(name, value);
      else url.searchParams.delete(name);
    }
    replaceUrl(url);
  }, [filters]);

  return (
    <main className="library library-index">
      <header className="page-heading">
        <h1>Library</h1>
        {!!papers.data?.length && <span className="page-count">{papers.data.length} {papers.data.length === 1 ? "paper" : "papers"}</span>}
        {!!papers.data?.length && !selected && (
          <button type="button" className="secondary-action select-papers" onClick={() => { remove.reset(); setSelected(new Set()); }}>Select</button>
        )}
        <details className="menu">
          <summary className="secondary-action">Export<ChevronDown size={16} aria-hidden="true" /></summary>
          <nav aria-label="Export references">
            {Object.entries(exportFormats).map(([format, label]) => (
              <a href={`/api/references/export?format=${format}${filters.projectId ? `&projectId=${filters.projectId}` : ""}`} key={format} download>{label}</a>
            ))}
          </nav>
        </details>
      </header>
      <form className="library-filters" onSubmit={(event) => { event.preventDefault(); }} role="search" aria-label="Paper library">
        <label className="search-field">
          <Search size={17} aria-hidden="true" />
          <input id="library-search" type="search" aria-label="Search library" aria-keyshortcuts="Alt+Shift+F"
            placeholder="Search titles, paper text, and notes" value={filters.q}
            onChange={(event) => setFilters({ ...filters, q: event.target.value })} />
        </label>
        <select aria-label="Read status" value={filters.status} onChange={(event) => setFilters({ ...filters, status: event.target.value })}>
          <option value="">Any status</option>
          {readStatusSchema.options.map((value) => <option value={value} key={value}>{readStatusLabels[value]}</option>)}
          <option value={noPdf}>Without a PDF</option>
        </select>
        <select aria-label="Project" value={filters.projectId} onChange={(event) => setFilters({ ...filters, projectId: event.target.value })}>
          <option value="">Any project</option>
          {filters.projectId && !projects.data?.some(({ id }) => id === filters.projectId) && (
            <option value={filters.projectId}>Selected project</option>
          )}
          {projects.data?.map(({ id, name }) => <option value={id} key={id}>{name}</option>)}
        </select>
        <input type="search" aria-label="Tag" placeholder="Tag" value={filters.tag}
          onChange={(event) => setFilters({ ...filters, tag: event.target.value })} />
        <input type="search" aria-label="Year" inputMode="numeric" pattern="[0-9]*" maxLength={4} placeholder="Year" value={filters.year}
          onChange={(event) => setFilters({ ...filters, year: event.target.value })} />
        {isFiltered && <button type="button" className="text-action" onClick={() => setFilters(emptyFilters)}>Clear</button>}
      </form>
      {selected && (
        <div className="selection-bar" role="toolbar" aria-label="Selected papers">
          <strong role="status">{chosen.length ? `${chosen.length} selected` : "Click the papers you want"}</strong>
          <button type="button" className="text-action" disabled={!papers.data?.length || remove.isPending}
            onClick={() => setSelected(new Set(allChosen ? [] : papers.data?.map(({ id }) => id)))}>
            {allChosen ? "Select none" : `Select all ${papers.data?.length ?? ""}`}
          </button>
          <button type="button" className="secondary-action danger" disabled={!chosen.length || papers.isPending || remove.isPending} onClick={() => remove.mutate(chosen)}>
            <Trash2 size={16} aria-hidden="true" />{remove.isPending ? "Deleting…" : chosen.length > 1 ? `Delete ${chosen.length} papers` : chosen.length ? "Delete 1 paper" : "Delete"}
          </button>
          <button type="button" className="secondary-action" disabled={remove.isPending} onClick={() => setSelected(null)}>Cancel</button>
          {remove.isError && <p className="reading-error" role="alert">{remove.error.message}</p>}
        </div>
      )}
      <section className="library-results" aria-label="Papers">
        {papers.isPending && <p role="status">Loading papers…</p>}
        {papers.isError && (
          <p className="reading-error" role="alert">
            {papers.error.message}{" "}
            <button type="button" className="text-action" onClick={() => void papers.refetch()}>Retry</button>
          </p>
        )}
        {papers.data?.length === 0 && (
          <div className="empty-state">
            <h2>{isFiltered ? "No matching papers" : "Your library is empty"}</h2>
            <p>{isFiltered ? "Try fewer filters or a different word."
              : "Drop a PDF or Word file anywhere in this window, or choose Add paper in the sidebar."}</p>
          </div>
        )}
        {!!papers.data?.length && (
          <ul className="paper-list" onClickCapture={() => rememberList({
            label: "Library", href: window.location.pathname + window.location.search, papers: papers.data,
          })}>
            {list.shown.map((paper) => <PaperRow key={paper.id} paper={paper} match={matches.get(paper.id)} query={filters.q} edit={() => setEditing(paper.id)} selection={selected ? {
              checked: selected.has(paper.id), disabled: remove.isPending, toggle: () => {
                const next = new Set(selected);
                if (!next.delete(paper.id)) next.add(paper.id);
                setSelected(next);
              },
            } : undefined} />)}
            {list.more && <li ref={list.end} aria-hidden="true" />}
          </ul>
        )}
      </section>
      {editedPaper && <PaperDetails paper={editedPaper} close={() => setEditing(null)} />}
      <footer className="shortcut-bar" aria-hidden="true">
        <span><kbd>⌘</kbd><kbd>K</kbd> search</span><span><kbd>⌥</kbd><kbd>⇧</kbd><kbd>F</kbd> filter this list</span>
        <span><kbd>⌥</kbd><kbd>⇧</kbd><kbd>U</kbd> usage</span>
      </footer>
    </main>
  );
}
