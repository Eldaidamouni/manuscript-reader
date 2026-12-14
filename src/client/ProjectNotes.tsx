import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { noteTypeSchema, sectionHintSchema } from "../shared/library";
import { placementSchema } from "../shared/projects";
import type { OutlineNode, ProjectDetails } from "../shared/projects";
import { libraryJson, libraryRequest } from "./libraryRequest";
import { projectNoteDragType } from "./ProjectOutline";

const capitalized = (value: string) => value.charAt(0).toUpperCase() + value.slice(1);

export default function ProjectNotes({ project, selected, assigning, assign, error }: {
  project: ProjectDetails;
  selected?: OutlineNode;
  assigning: boolean;
  assign: (noteId: string, nodeId: string) => Promise<boolean>;
  error: string | undefined;
}) {
  const [filters, setFilters] = useState({ paper: "", type: "", paperTag: "", noteTag: "", section: "" });
  const [search, setSearch] = useState("");
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [dismissed, setDismissed] = useState<Set<string>>(new Set());
  const suggestions = useMutation({
    mutationFn: () => libraryRequest(
      `/api/projects/${project.id}/suggest-placement`, placementSchema.array(), libraryJson("POST", {}),
    ),
    onSuccess: () => setDismissed(new Set()),
  });
  const papers = new Map(project.papers.map((paper) => [paper.id, paper]));
  const notes = new Map(project.notes.map((note) => [note.id, note]));
  const nodes = new Map(project.nodes.map((node) => [node.id, node]));
  const paperTags = [...new Set(project.papers.flatMap((paper) => paper.tags))].sort((a, b) => a.localeCompare(b));
  const noteTags = new Map(project.notes.flatMap(({ tags }) => tags.map((tag) => [tag.toLowerCase(), tag] as const)));
  const words = search.trim().toLowerCase();
  const activeFilters = Object.values(filters).filter(Boolean).length;
  const filtered = project.notes.filter((note) => (
    (!words || [note.bodyMd, ...note.tags].join(" ").toLowerCase().includes(words))
    && (!filters.paper || note.paperId === filters.paper)
    && (!filters.type || note.noteType === filters.type)
    && (!filters.section || note.sectionHint === filters.section)
    && (!filters.paperTag || (note.paperId && papers.get(note.paperId)?.tags.includes(filters.paperTag)))
    && (!filters.noteTag || note.tags.some((tag) => tag.toLowerCase() === filters.noteTag))
  ));
  const groups = project.papers.map((paper) => ({ paper, notes: filtered.filter(({ paperId }) => paperId === paper.id) })).filter(({ notes }) => notes.length);
  const canSuggest = project.nodes.some((node) => node.parentId) && project.notes.length > 0;
  const placements = suggestions.data?.flatMap(({ noteId, nodeId }) => {
    const note = notes.get(noteId);
    const node = nodes.get(nodeId);
    const key = `${noteId}:${nodeId}`;
    return note && node?.parentId && !dismissed.has(key) && !node.noteIds.includes(noteId) ? [{ key, note, node }] : [];
  });

  function dismiss(key: string) {
    setDismissed((current) => new Set([...current, key]));
  }

  return (
    <aside className="project-note-tray" aria-label="Project notes">
      <div className="note-tray-heading">
        <h2>Notes</h2>
        <button type="button" className="text-action" disabled={!canSuggest || suggestions.isPending}
          onClick={() => suggestions.mutate()}>{suggestions.isPending ? "Suggesting…" : "Suggest placement"}</button>
      </div>
      {project.notes.length > 0 && (
        <div className="note-tray-search">
          <input type="search" aria-label="Search project notes" placeholder="Search notes" value={search} onChange={(event) => setSearch(event.target.value)} />
          <button type="button" className="secondary-action" aria-expanded={filtersOpen} onClick={() => setFiltersOpen(!filtersOpen)}>
            Filter{activeFilters > 0 && ` (${activeFilters})`}
          </button>
        </div>
      )}
      {filtersOpen && <div className="project-note-filters">
        <label className="form-field">
          Paper
          <select value={filters.paper} onChange={(event) => setFilters({ ...filters, paper: event.target.value })}>
            <option value="">All papers</option>
            {project.papers.map((paper) => <option value={paper.id} key={paper.id}>{paper.title}</option>)}
          </select>
        </label>
        <label className="form-field">
          Note type
          <select value={filters.type} onChange={(event) => setFilters({ ...filters, type: event.target.value })}>
            <option value="">All types</option>
            {noteTypeSchema.options.map((type) => <option value={type} key={type}>{capitalized(type)}</option>)}
          </select>
        </label>
        <label className="form-field">
          Paper tag
          <select value={filters.paperTag} onChange={(event) => setFilters({ ...filters, paperTag: event.target.value })}>
            <option value="">All tags</option>
            {paperTags.map((tag) => <option value={tag} key={tag}>{tag}</option>)}
          </select>
        </label>
        <label className="form-field">
          Note tag
          <select value={filters.noteTag} onChange={(event) => setFilters({ ...filters, noteTag: event.target.value })}>
            <option value="">All tags</option>
            {[...noteTags].sort(([, left], [, right]) => left.localeCompare(right)).map(([key, label]) => (
              <option value={key} key={key}>{label}</option>
            ))}
          </select>
        </label>
        <label className="form-field">
          Manuscript section
          <select value={filters.section} onChange={(event) => setFilters({ ...filters, section: event.target.value })}>
            <option value="">All sections</option>
            {sectionHintSchema.options.map((section) => (
              <option value={section} key={section}>{capitalized(section)}</option>
            ))}
          </select>
        </label>
        {activeFilters > 0 && (
          <button type="button" className="text-action" onClick={() => setFilters({ paper: "", type: "", paperTag: "", noteTag: "", section: "" })}>Clear filters</button>
        )}
      </div>}
      {error && <p className="reading-error" role="alert">{error}</p>}
      {suggestions.isError && <p className="reading-error" role="alert">{suggestions.error.message}</p>}
      {suggestions.data && placements?.length === 0 && <p className="project-meta" role="status">No pending placement suggestions.</p>}
      {!!placements?.length && (
        <section className="project-placements" aria-label="Placement suggestions">
          <h3>Placement suggestions</h3>
          {placements.map(({ key, note, node }) => (
            <article className="project-note" key={key}>
              <p className="project-note-preview">{note.bodyMd}</p>
              {note.tags.length > 0 && (
                <div className="note-card-tags" aria-label="Tags">
                  {note.tags.map((tag) => <span className="reading-badge" key={tag}>{tag}</span>)}
                </div>
              )}
              <p className="project-meta">Point <strong>{node.title}</strong></p>
              <div className="project-actions">
                <button type="button" className="secondary-action" disabled={assigning} onClick={() => {
                  void assign(note.id, node.id).then((saved) => { if (saved) dismiss(key); });
                }}>Accept placement</button>
                <button type="button" className="text-action" onClick={() => dismiss(key)}>Reject placement</button>
              </div>
            </article>
          ))}
        </section>
      )}
      {project.notes.length === 0 && (
        <p className="project-meta">{project.papers.length ? "Highlight or write a note in one of this project’s papers and it appears here." : "Add papers to this project to see their notes here."}</p>
      )}
      {project.notes.length > 0 && filtered.length === 0 && <p className="project-meta">No notes match.</p>}
      {!selected?.parentId && filtered.length > 0 && (
        <p className="project-meta">Select a point to assign a note, or drag the note onto it.</p>
      )}
      {groups.map(({ paper, notes: paperNotes }) => (
        <section className="note-group" key={paper.id} aria-label={paper.title}>
          <h3><a href={`/paper/${paper.id}`} title={paper.title}>{paper.title}</a></h3>
          {paperNotes.map((note) => (
            <article className="project-note" draggable={!assigning} key={note.id} onDragStart={(event) => {
              event.dataTransfer.effectAllowed = "copy";
              event.dataTransfer.setData(projectNoteDragType, note.id);
            }}>
              <p className="project-note-preview">{note.bodyMd}</p>
              <div className="project-note-meta">
                <span>{[note.pageNumber && `Page ${note.pageNumber}`, note.sectionHint && capitalized(note.sectionHint), note.aiWritten && "AI-written", ...note.tags].filter(Boolean).join(", ")}</span>
                {selected?.noteIds.includes(note.id)
                  ? <span className="status-label" data-status="done">Assigned</span>
                  : <button type="button" className="text-action" disabled={assigning || !selected?.parentId}
                      onClick={() => { if (selected?.parentId) void assign(note.id, selected.id); }}>Assign to point</button>}
              </div>
            </article>
          ))}
        </section>
      ))}
    </aside>
  );
}
