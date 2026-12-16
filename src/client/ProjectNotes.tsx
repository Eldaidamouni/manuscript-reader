import { useState, useSyncExternalStore } from "react";
import { noteTypeSchema, sectionHintSchema } from "../shared/library";
import type { ProjectDetails } from "../shared/projects";
import type { Assist, AssistState } from "./manuscriptAssist";
import SectionPlan from "./SectionPlan";

const capitalized = (value: string) => value.charAt(0).toUpperCase() + value.slice(1);

const idle = () => () => undefined;
const noAssist = (): AssistState | null => null;

/** The project's notes beside the page, to read while writing, and to tick for Claude to draft from (M57). */
export default function ProjectNotes({ project, assist }: { project: ProjectDetails; assist?: Assist }) {
  const claude = useSyncExternalStore(assist?.subscribe ?? idle, assist?.state ?? noAssist);
  const [filters, setFilters] = useState({ paper: "", type: "", paperTag: "", noteTag: "", section: "" });
  const [search, setSearch] = useState("");
  const [filtersOpen, setFiltersOpen] = useState(false);
  const papers = new Map(project.papers.map((paper) => [paper.id, paper]));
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
  // Beside the page, a paper without notes can still be ticked for its abstract.
  const showAll = !!claude && !words && !activeFilters;
  const groups = project.papers.map((paper) => ({ paper, notes: filtered.filter(({ paperId }) => paperId === paper.id) }))
    .filter(({ paper, notes }) => notes.length || (showAll && paper.abstract?.trim()));
  const ticked = claude ? claude.noteIds.length + claude.paperIds.length : 0;
  return (
    <aside className="project-note-tray" aria-label="Project notes">
      <div className="note-tray-heading">
        <h2>Notes</h2>
      </div>
      {assist && claude && (
        <section className="note-tray-claude" aria-label="Draft with Claude">
          <p className="note-tray-section">Writing: <strong>{claude.section ?? "the end of the page"}</strong></p>
          <p className="project-meta">Tick notes or papers, then draft a paragraph for this section. It appears in the page for you to keep or discard.</p>
          <button type="button" className="primary-action" disabled={!ticked || claude.working > 0} onClick={() => assist.draft()}>
            {claude.working > 0 ? "Claude is writing…" : "Draft a paragraph"}
          </button>
        </section>
      )}
      {assist && claude && <SectionPlan project={project} assist={assist} claude={claude} />}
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
      {project.notes.length === 0 && (
        <p className="project-meta">{project.papers.length ? "Highlight or write a note in one of this project’s papers and it appears here." : "Add papers to this project to see their notes here."}</p>
      )}
      {project.notes.length > 0 && filtered.length === 0 && <p className="project-meta">No notes match.</p>}
      {groups.map(({ paper, notes: paperNotes }) => (
        <section className="note-group" key={paper.id} aria-label={paper.title}>
          <h3><a href={`/paper/${paper.id}`} title={paper.title}>{paper.title}</a></h3>
          {assist && claude && paper.abstract?.trim() && (
            <label className="note-tick">
              <input type="checkbox" aria-label={`Use the abstract of ${paper.title}`} checked={claude.paperIds.includes(paper.id)}
                onChange={(event) => assist.tick("paper", paper.id, event.target.checked)} />
              Use the abstract
            </label>
          )}
          {paperNotes.map((note) => (
            <article className="project-note" key={note.id}>
              {assist && claude && (
                <input type="checkbox" className="note-tick-box" aria-label="Use this note" checked={claude.noteIds.includes(note.id)}
                  onChange={(event) => assist.tick("note", note.id, event.target.checked)} />
              )}
              <p className="project-note-preview">{note.bodyMd}</p>
              <div className="project-note-meta">
                <span>{[note.pageNumber && `Page ${note.pageNumber}`, note.sectionHint && capitalized(note.sectionHint), note.aiWritten && "AI-written", ...note.tags].filter(Boolean).join(", ")}</span>
              </div>
            </article>
          ))}
        </section>
      ))}
    </aside>
  );
}
