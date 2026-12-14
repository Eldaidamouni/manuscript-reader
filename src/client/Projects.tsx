import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import { useEffect, useState } from "react";
import {
  cslStyleSchema, outlineNodeSchema, projectDetailsSchema, projectExportSchema, projectInputSchema, projectSchema,
} from "../shared/projects";
import type { OutlineNode, Project, ProjectDetails } from "../shared/projects";
import Dialog from "./Dialog";
import { EvidenceTable } from "./Evidence";
import { libraryJson, libraryRequest } from "./libraryRequest";
import { navigate } from "./navigation";
import { deleteProject } from "./paperActions";
import ProjectAsk from "./ProjectAsk";
import ProjectEditor from "./ProjectEditor";
import ProjectNotes from "./ProjectNotes";
import ProjectOutline, { firstPoint } from "./ProjectOutline";
import ProjectPapers from "./ProjectPapers";
import { readUnsaved, writeUnsaved } from "./unsaved";
import "./projects.css";

const api = "/api/projects";
const projectsKey = ["projects"];
const cslLabels = { ama: "AMA", vancouver: "Vancouver" };

function ProjectForm({ project, onSave }: { project?: Project; onSave: (value: Project) => void }) {
  const [name, setName] = useState(project?.name ?? "");
  const [journal, setJournal] = useState(project?.targetJournal ?? "");
  const [csl, setCsl] = useState(project?.cslStyle ?? "ama");
  const operation = useMutation({
    mutationFn: () => libraryRequest(
      project ? `${api}/${project.id}` : api,
      projectSchema,
      libraryJson(project ? "PATCH" : "POST", projectInputSchema.parse({
        name, targetJournal: journal.trim() || null, cslStyle: csl,
      })),
    ),
    onSuccess: onSave,
  });

  return (
    <form className="project-form" onSubmit={(event) => {
      event.preventDefault();
      if (name.trim() && !operation.isPending) operation.mutate();
    }}>
      <label className="form-field">
        Project name
        <input required data-first-field value={name} maxLength={300} onChange={(event) => setName(event.target.value)} disabled={operation.isPending} />
      </label>
      <label className="form-field">
        Target journal
        <input value={journal} maxLength={300} onChange={(event) => setJournal(event.target.value)} disabled={operation.isPending} />
      </label>
      <label className="form-field">
        Citation style
        <select value={csl} onChange={(event) => setCsl(cslStyleSchema.parse(event.target.value))} disabled={operation.isPending}>
          {cslStyleSchema.options.map((style) => <option value={style} key={style}>{cslLabels[style]}</option>)}
        </select>
      </label>
      <button type="submit" className="primary-action" disabled={!name.trim() || operation.isPending}>
        {operation.isPending ? "Saving…" : project ? "Save project" : "Create project"}
      </button>
      {operation.isError && <p className="reading-error" role="alert">{operation.error.message}</p>}
    </form>
  );
}

function ProjectList() {
  const queryClient = useQueryClient();
  const [creating, setCreating] = useState(false);
  const projects = useQuery({
    queryKey: projectsKey,
    queryFn: ({ signal }) => libraryRequest(api, projectSchema.array(), { signal }),
    retry: false,
  });
  const create = <button type="button" className="primary-action" onClick={() => setCreating(true)}><Plus size={16} aria-hidden="true" />New project</button>;

  return (
    <main className="library">
      <header className="page-heading">
        <h1>Projects</h1>
        {!!projects.data?.length && <><span className="page-count">{projects.data.length}</span><div className="heading-actions">{create}</div></>}
      </header>
      {projects.isPending && <p role="status">Loading projects…</p>}
      {projects.isError && (
        <p role="alert" className="reading-error">
          {projects.error.message}{" "}
          <button type="button" className="text-action" onClick={() => void projects.refetch()}>Retry</button>
        </p>
      )}
      {projects.data?.length === 0 && (
        <div className="empty-state">
          <h2>No projects yet</h2>
          <p>A project brings together the papers, evidence, and writing for one manuscript.</p>
          {create}
        </div>
      )}
      <ul className="project-list" aria-label="Manuscript projects">
        {projects.data?.map((project) => (
          <li key={project.id}>
            <a href={`/projects/${project.id}`}>{project.name}</a>
            <span>{project.targetJournal}</span>
            <span>{project.paperCount === 1 ? "1 paper" : `${project.paperCount ?? 0} papers`}</span>
          </li>
        ))}
      </ul>
      {creating && (
        <Dialog title="New project" close={() => setCreating(false)}>
          <ProjectForm onSave={(project) => {
            void queryClient.invalidateQueries({ queryKey: projectsKey });
            navigate(`/projects/${project.id}`);
          }} />
        </Dialog>
      )}
    </main>
  );
}

const fileLabels: Record<string, string> = { "draft.docx": "Word document", "draft.md": "Markdown", "references.bib": "References (BibTeX)" };

function ExportDialog({ project, unsaved, open, close }: {
  project: ProjectDetails; unsaved: OutlineNode[]; open: (pointId: string) => void; close: () => void;
}) {
  const { id } = project;
  const run = useMutation({
    mutationFn: () => libraryRequest(`${api}/${id}/export`, projectExportSchema, libraryJson("POST", {})),
  });
  const issues = project.nodes.reduce((total, node) => total + node.issues.length, 0);

  return (
    <Dialog title="Export" close={close} busy={run.isPending}>
      <div className="dialog-form">
        <section aria-label="Export manuscript">
          <h3>Manuscript draft</h3>
          <p className="help-text">Puts your outline and paragraphs in one file, with a formatted reference list.</p>
          {unsaved.length > 0 && (
            <div className="export-unsaved">
              <p>Save your changes to {unsaved.length === 1 ? "this point" : "these points"} before exporting:</p>
              <ul>{unsaved.map(({ id: pointId, title }) => <li key={pointId}><button type="button" className="text-action" onClick={() => open(pointId)}>{title}</button></li>)}</ul>
            </div>
          )}
          {issues > 0 && <p className="project-meta">{issues} draft verification {issues === 1 ? "issue" : "issues"} to review in Write.</p>}
          {run.isError && <p role="alert" className="reading-error">{run.error.message}</p>}
          {run.data?.warning && <p role="alert" className="reading-error">{run.data.warning}</p>}
          <div className="project-actions">
            {run.data
              ? [...run.data.files].reverse().map((file) => (
                  <a href={`${api}/${id}/exports/${run.data?.id}/${file}`} className="secondary-action" key={file} download>{fileLabels[file] ?? file}</a>
                ))
              : <button type="button" className="primary-action" disabled={unsaved.length > 0 || run.isPending} onClick={() => run.mutate()}>
                  {run.isPending ? "Preparing…" : "Export draft"}
                </button>}
          </div>
        </section>
        <section aria-label="Export references">
          <h3>References only</h3>
          <div className="project-actions">
            <a className="secondary-action" href={`/api/references/export?format=bibtex&projectId=${id}`} download>BibTeX</a>
            <a className="secondary-action" href={`/api/references/export?format=ris&projectId=${id}`} download>RIS</a>
            <a className="secondary-action" href={`/api/references/export?format=csl-json&projectId=${id}`} download>CSL-JSON</a>
          </div>
        </section>
      </div>
    </Dialog>
  );
}

const tabs = { papers: "Papers", evidence: "Evidence table", write: "Write", ask: "Ask AI" };
type Tab = keyof typeof tabs;

function ProjectWorkspace({ project, projectKey, requestedTab }: { project: ProjectDetails; projectKey: string[]; requestedTab: string | null }) {
  const queryClient = useQueryClient();
  const pointKey = `reader-point:${project.id}`;
  const [selection, setSelection] = useState(() => localStorage.getItem(pointKey) ?? undefined);
  useEffect(() => { if (selection) localStorage.setItem(pointKey, selection); }, [pointKey, selection]);
  // Decided once, so adding the first section does not move the reader to another tab.
  const [firstTab] = useState<Tab>(project.nodes.length ? "write" : "papers");
  const tab = requestedTab && requestedTab in tabs ? requestedTab as Tab : firstTab;
  const unsavedKey = `drafts:${project.id}`;
  const [drafts, setDrafts] = useState<Record<string, string>>(() => readUnsaved<Record<string, string>>(unsavedKey) ?? {});
  useEffect(() => writeUnsaved(unsavedKey, drafts), [unsavedKey, drafts]);
  const remove = useMutation({ mutationFn: () => deleteProject(queryClient, project) });
  const [dialog, setDialog] = useState<"edit" | "export" | null>(null);
  const selected = project.nodes.find((node) => node.id === selection) ?? firstPoint(project);
  const unsaved = project.nodes.filter((node) => drafts[node.id] !== undefined && drafts[node.id] !== node.draftMd);

  function setProject(value: ProjectDetails) {
    queryClient.setQueryData(projectKey, value);
    void queryClient.invalidateQueries({ queryKey: ["papers"] });
  }

  async function saveNode(saved: OutlineNode) {
    queryClient.setQueryData<ProjectDetails>(projectKey, (prior) => {
      if (!prior) return prior;
      const updated = prior.nodes.some((node) => node.id === saved.id);
      const nodes = updated ? prior.nodes.map((node) => node.id === saved.id ? saved : node) : [...prior.nodes, saved];
      return { ...prior, nodes };
    });
    await queryClient.invalidateQueries({ queryKey: projectKey });
  }

  function setDraft(id: string, value: string | undefined) {
    setDrafts((previous) => {
      const next = { ...previous };
      if (value === undefined) delete next[id];
      else next[id] = value;
      return next;
    });
  }

  const assignment = useMutation({
    mutationFn: ({ nodeId, noteIds }: { nodeId: string; noteIds: string[] }) => libraryRequest(
      `${api}/${project.id}/outline/${nodeId}/notes`, outlineNodeSchema, libraryJson("PUT", { noteIds }),
    ),
    onSuccess: saveNode,
  });

  async function changeAssignment(noteId: string, nodeId: string, remove = false) {
    const latest = queryClient.getQueryData<ProjectDetails>(projectKey)?.nodes.find((node) => node.id === nodeId);
    if (!latest?.parentId || assignment.isPending) return false;
    if (!remove && latest.noteIds.includes(noteId)) return true;
    const noteIds = remove ? latest.noteIds.filter((id) => id !== noteId) : [...latest.noteIds, noteId];
    try {
      await assignment.mutateAsync({ nodeId, noteIds });
      return true;
    } catch {
      return false;
    }
  }

  async function deleteNode(nodeId: string) {
    setDraft(nodeId, undefined);
    setSelection(undefined);
    await queryClient.invalidateQueries({ queryKey: projectKey });
  }

  return (
    <main className="library project-page" data-tab={tab}>
      <header className="page-heading">
        <h1 title={project.name}>{project.name}</h1>
        <span className="page-count">{[project.targetJournal, `${cslLabels[project.cslStyle]} citations`].filter(Boolean).join(", ")}</span>
        <div className="heading-actions">
          <button type="button" className="secondary-action" onClick={() => setDialog("edit")}>Edit project</button>
          <button type="button" className="secondary-action" onClick={() => setDialog("export")}>Export</button>
        </div>
      </header>
      <nav className="workspace-tabs project-tabs" aria-label="Project">
        {Object.entries(tabs).map(([id, label]) => (
          <a href={`/projects/${project.id}?tab=${id}`} key={id} aria-current={id === tab ? "page" : undefined}>
            {label}{id === "papers" && project.papers.length > 0 && <small>{project.papers.length}</small>}
          </a>
        ))}
      </nav>
      {tab === "papers" && <ProjectPapers project={project} onSave={setProject} />}
      {tab === "evidence" && <EvidenceTable projectId={project.id} />}
      {tab === "write" && (
        <div className="project-write">
          <ProjectOutline project={project} selected={selected} select={setSelection} unsaved={new Set(unsaved.map(({ id }) => id))}
            onSaveNode={saveNode} assign={changeAssignment} assigning={assignment.isPending} />
          <ProjectEditor project={project} selected={selected} select={setSelection} drafts={drafts} setDraft={setDraft}
            onSaveNode={saveNode} onDelete={deleteNode}
            unassign={(noteId, nodeId) => changeAssignment(noteId, nodeId, true)} assigning={assignment.isPending} />
          <ProjectNotes project={project} selected={selected} assign={changeAssignment}
            assigning={assignment.isPending} error={assignment.error?.message} />
        </div>
      )}
      {tab === "ask" && <ProjectAsk project={project} />}
      {dialog === "export" && (
        <ExportDialog project={project} unsaved={unsaved} close={() => setDialog(null)} open={(pointId) => {
          setSelection(pointId);
          setDialog(null);
          navigate(`/projects/${project.id}?tab=write`);
        }} />
      )}
      {dialog === "edit" && (
        <Dialog title="Edit project" close={() => setDialog(null)} busy={remove.isPending}>
          <ProjectForm project={project} onSave={(updated) => {
            setProject({ ...project, ...updated });
            void queryClient.invalidateQueries({ queryKey: projectsKey });
            setDialog(null);
          }} />
          <div className="project-remove">
            <button type="button" className="text-action danger" disabled={remove.isPending} onClick={() => remove.mutate()}>Delete project</button>
            <small>Its papers stay in your library. You can restore the project in Settings.</small>
            {remove.isError && <p role="alert" className="reading-error">{remove.error.message}</p>}
          </div>
        </Dialog>
      )}
    </main>
  );
}

function ProjectPage({ id, tab }: { id: string; tab: string | null }) {
  const projectKey = ["project", id];
  const detail = useQuery({
    queryKey: projectKey,
    queryFn: ({ signal }) => libraryRequest(`${api}/${id}`, projectDetailsSchema, { signal }),
    retry: false,
  });

  if (detail.data) return <ProjectWorkspace project={detail.data} projectKey={projectKey} requestedTab={tab} />;
  return (
    <main className="library">
      {detail.isPending && <p role="status">Loading project…</p>}
      {detail.isError && (
        <p role="alert" className="reading-error">
          {detail.error.message}{" "}
          <button type="button" className="text-action" onClick={() => void detail.refetch()}>Retry</button>
        </p>
      )}
      <a className="header-link" href="/projects">All projects</a>
    </main>
  );
}

export default function Projects({ projectId, tab = null }: { projectId?: string; tab?: string | null }) {
  return projectId ? <ProjectPage key={projectId} id={projectId} tab={tab} /> : <ProjectList />;
}
