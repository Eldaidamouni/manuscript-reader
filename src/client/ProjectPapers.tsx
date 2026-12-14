import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus, Sparkles, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { paperSchema } from "../shared/library";
import type { Paper } from "../shared/library";
import { projectDetailsSchema } from "../shared/projects";
import type { ProjectDetails } from "../shared/projects";
import { projectPdfsSchema } from "../shared/literature";
import { accepted, ImportFiles, paperFiles } from "./AddPaper";
import Dialog from "./Dialog";
import { readStatusLabels } from "./labels";
import { libraryJson, libraryRequest } from "./libraryRequest";
import { rememberList } from "./openedFrom";
import ProjectFinder from "./ProjectFinder";

const maxPapers = 2_000;

function savePapers(projectId: string, paperIds: string[]) {
  return libraryRequest(`/api/projects/${projectId}/papers`, projectDetailsSchema, libraryJson("PUT", { paperIds }));
}

function authorLine(authors: string[]) {
  return authors.length <= 3 ? authors.join(", ") : `${authors.slice(0, 3).join(", ")} and ${authors.length - 3} more`;
}

function AddPapers({ project, onSave, close }: { project: ProjectDetails; onSave: (project: ProjectDetails) => void; close: () => void }) {
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [search, setSearch] = useState("");
  const library = useQuery({
    queryKey: ["papers", ""],
    queryFn: ({ signal }) => libraryRequest("/api/papers", paperSchema.array(), { signal }),
    retry: false,
  });
  const existing = new Set(project.papers.map(({ id }) => id));
  const available = library.data?.filter(({ id }) => !existing.has(id));
  const words = search.trim().toLowerCase();
  const filtered = available?.filter((paper) => [paper.title, ...paper.authors, ...paper.tags].join(" ").toLowerCase().includes(words));
  const total = existing.size + chosen.size;
  const save = useMutation({
    mutationFn: () => savePapers(project.id, [...existing, ...chosen]),
    onSuccess: (updated) => { onSave(updated); close(); },
  });

  return (
    <Dialog title="Add papers" close={close} busy={save.isPending} wide>
      <form className="dialog-form" onSubmit={(event) => {
        event.preventDefault();
        if (chosen.size && !save.isPending && total <= maxPapers) save.mutate();
      }}>
        {library.isPending && <p role="status">Loading papers…</p>}
        {library.isError && <p role="alert" className="reading-error">{library.error.message}</p>}
        {available?.length === 0 && (
          <p>{library.data?.length ? "Every paper in your library is already in this project." : "Your library is empty. Use Add paper in the sidebar first."}</p>
        )}
        {!!available?.length && (
          <>
            <input type="search" data-first-field aria-label="Find papers" placeholder="Title, author, or tag" value={search}
              onChange={(event) => setSearch(event.target.value)} />
            <div className="project-choices">
              {filtered?.map((paper) => (
                <label key={paper.id}>
                  <input type="checkbox" checked={chosen.has(paper.id)} disabled={save.isPending} onChange={(event) => {
                    const next = new Set(chosen);
                    if (event.target.checked) next.add(paper.id);
                    else next.delete(paper.id);
                    setChosen(next);
                  }} />
                  <span>{paper.title}<small>{[paper.authors[0], paper.year].filter(Boolean).join(", ")}</small></span>
                </label>
              ))}
              {filtered?.length === 0 && <p className="help-text">No matching papers.</p>}
            </div>
          </>
        )}
        {total > maxPapers && <p className="reading-error" role="alert">A project can contain up to 2,000 papers.</p>}
        {save.isError && <p role="alert" className="reading-error">{save.error.message}</p>}
        <div className="dialog-actions">
          <button type="button" className="secondary-action" disabled={save.isPending} onClick={close}>Cancel</button>
          <button type="submit" className="primary-action" disabled={!chosen.size || save.isPending || total > maxPapers}>
            {save.isPending ? "Adding…" : chosen.size > 1 ? `Add ${chosen.size} papers` : "Add paper"}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

/** The best place to get a paper by hand: the free file, then a free page, then the publisher. */
function PdfLink({ paper: { title, pmcid, doi, pmid, openAccess } }: { paper: ProjectDetails["papers"][number] }) {
  const [href, label] = openAccess?.pdf && openAccess.url ? [openAccess.url, "Open the free PDF"]
    : pmcid ? [`https://pmc.ncbi.nlm.nih.gov/articles/${pmcid}/`, "Free in PubMed Central"]
      : openAccess?.free && openAccess.url ? [openAccess.url, "Free on this page"]
        : doi ? [`https://doi.org/${doi}`, openAccess && !openAccess.free ? "Not free: use your library’s access" : "Open at the publisher"]
          : pmid ? [`https://pubmed.ncbi.nlm.nih.gov/${pmid}/`, "Open in PubMed"] : [];
  return href ? <a className="paper-row-link" target="_blank" rel="noreferrer" aria-label={`Get the PDF of ${title}: ${label}`} href={href}>{label}</a> : null;
}

/** Progress of free downloads, and a place for PDFs from the publisher. */
function MissingPdfs({ project, choose, error, only, setOnly }: {
  project: ProjectDetails; choose: (files: FileList | null) => void; error: string; only: boolean; setOnly: (only: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const picker = useRef<HTMLInputElement>(null);
  const key = ["project-pdfs", project.id];
  const url = `/api/projects/${project.id}/pdfs`;
  const without = project.papers.filter(({ fileSha256 }) => !fileSha256);
  const missing = without.length;
  const free = without.filter(({ openAccess, pmcid }) => openAccess?.free || pmcid).length;
  const state = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => libraryRequest(url, projectPdfsSchema, { signal }),
    retry: false,
    refetchInterval: ({ state: { data } }) => data?.running ? 1000 : false,
  });
  const look = useMutation({
    mutationFn: () => libraryRequest(url, projectPdfsSchema, libraryJson("POST", {})),
    onSuccess: (data) => queryClient.setQueryData(key, data),
  });
  const { running = false, done = 0, total = 0, found = 0, available = false } = state.data ?? {};
  const seen = useRef("");
  useEffect(() => {
    // Show each PDF as it arrives.
    const now = `${running}:${found}`;
    if (seen.current && seen.current !== now) for (const name of ["project", "papers", "paper"]) void queryClient.invalidateQueries({ queryKey: [name] });
    seen.current = now;
  }, [running, found, queryClient]);
  return (
    <>
      {(missing > 0 || running) && (
        <section className="missing-pdfs" aria-label="Missing PDFs">
          <div>
            {running
              ? <p role="status"><strong>Looking for free PDFs, {Math.min(done + 1, total)} of {total}.</strong> {found > 0 && `${found} found so far. `}You can leave this page.</p>
              : <p><strong>{missing === 1 ? "1 paper needs a PDF." : `${missing} papers need a PDF.`}</strong> {found > 0 && `Reader found ${found} free ${found === 1 ? "copy" : "copies"}. `}{free > 0 && `${free === missing ? (free === 1 ? "It is" : "All are") : `${free} ${free === 1 ? "is" : "are"}`} free to read, but the website lets only a person download the file. `}Use the links below, then drop the files on this page.</p>}
          </div>
          {!running && (
            <div className="project-actions">
              {missing < project.papers.length && <label className="missing-only"><input type="checkbox" checked={only} onChange={(event) => setOnly(event.target.checked)} />Show only these</label>}
              <button type="button" className="secondary-action" onClick={() => picker.current?.click()}>Choose files</button>
              {available && <button type="button" className="text-action" disabled={look.isPending} onClick={() => look.mutate()}>{total > 0 ? "Look again for free copies" : "Look for free copies"}</button>}
            </div>
          )}
          <input hidden multiple type="file" accept={accepted} aria-label="PDFs for this project" ref={picker} onChange={(event) => { choose(event.target.files); event.target.value = ""; }} />
          {(error || look.error) && <p role="alert" className="reading-error">{error || look.error?.message}</p>}
        </section>
      )}
    </>
  );
}

export default function ProjectPapers({ project, onSave }: { project: ProjectDetails; onSave: (project: ProjectDetails) => void }) {
  const [adding, setAdding] = useState(false);
  const [finding, setFinding] = useState(false);
  const [chosen, setChosen] = useState<{ files: File[]; note: string } | null>(null);
  const [fileError, setFileError] = useState("");
  const [onlyMissing, setOnlyMissing] = useState(false);
  const listed = onlyMissing && project.papers.some(({ fileSha256 }) => !fileSha256) ? project.papers.filter(({ fileSha256 }) => !fileSha256) : project.papers;
  const remove = useMutation({
    mutationFn: (paper: Paper) => savePapers(project.id, project.papers.filter(({ id }) => id !== paper.id).map(({ id }) => id)),
    onSuccess: onSave,
  });
  function confirmRemoval(paper: Paper) {
    const notes = new Set(project.notes.filter(({ paperId }) => paperId === paper.id).map(({ id }) => id));
    const assigned = new Set(project.nodes.flatMap(({ noteIds }) => noteIds.filter((id) => notes.has(id)))).size;
    if (!assigned || window.confirm(`Remove this paper from the project? ${assigned === 1 ? "1 note" : `${assigned} notes`} from it will also leave the outline. The paper stays in your library.`)) {
      remove.mutate(paper);
    }
  }

  function choose(files: FileList | null) {
    if (!files?.length) return;
    const { accepted: usable, error: problem } = paperFiles(files);
    setFileError(usable.length ? "" : problem);
    if (usable.length) setChosen({ files: usable, note: problem });
  }
  // Anywhere on this tab counts. The general import would ask for AI access again and could replace it.
  const matching = !adding && !chosen && project.papers.some(({ fileSha256 }) => !fileSha256);

  if (finding) return <ProjectFinder project={project} onSave={onSave} close={() => setFinding(false)} />;
  return (
    <section className="project-tab project-drop" aria-label="Project papers" onDrop={(event) => {
      if (!matching || !event.dataTransfer.files.length) return;
      event.preventDefault();
      event.stopPropagation();
      choose(event.dataTransfer.files);
    }}>
      <div className="project-toolbar">
        <button type="button" className="primary-action" onClick={() => setFinding(true)}><Sparkles size={16} aria-hidden="true" />Find articles</button>
        <button type="button" className="secondary-action" onClick={() => setAdding(true)}><Plus size={16} aria-hidden="true" />Add from library</button>
        {project.papers.length > 0 && <a className="header-link" href={`/library?projectId=${project.id}`}>Search these in Library</a>}
      </div>
      {remove.isError && <p role="alert" className="reading-error">{remove.error.message}</p>}
      {project.papers.length === 0 && (
        <div className="empty-state">
          <h2>No papers yet</h2>
          <p>Find articles on PubMed, or add papers you already have. Their notes and summaries then appear in the other tabs.</p>
        </div>
      )}
      <MissingPdfs project={project} choose={choose} error={fileError} only={onlyMissing} setOnly={setOnlyMissing} />
      <ul className="paper-list" onClickCapture={() => rememberList({ label: project.name, href: `/projects/${project.id}?tab=papers`, papers: listed })}>
        {listed.map((paper) => (
          <li className="paper-row" key={paper.id}>
            <div className="paper-row-main">
              <a className="paper-row-title" href={`/paper/${paper.id}`}>{paper.title}</a>
              {paper.authors.length > 0 && <span className="paper-row-authors">{authorLine(paper.authors)}</span>}
              {!paper.fileSha256 && (
                <span className="paper-row-badges">
                  <span className="reading-badge" data-tone="amber">No PDF</span>
                  <PdfLink paper={paper} />
                </span>
              )}
            </div>
            <span className="paper-row-source">{paper.journal}</span>
            <span className="paper-row-year">{paper.year}</span>
            <span className="status-label" data-status={paper.readStatus}>{readStatusLabels[paper.readStatus]}</span>
            <button type="button" className="icon-action" aria-label={`Remove ${paper.title} from project`} title="Remove from project"
              disabled={remove.isPending} onClick={() => confirmRemoval(paper)}><X size={16} /></button>
          </li>
        ))}
      </ul>
      {chosen && <ImportFiles files={chosen.files} note={chosen.note} project={project} close={() => setChosen(null)} />}
      {adding && <AddPapers project={project} onSave={onSave} close={() => setAdding(false)} />}
    </section>
  );
}
