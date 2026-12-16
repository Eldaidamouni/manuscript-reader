import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { paperProjectSchema } from "../shared/manuscript-assist";
import type { Note } from "../shared/library";
import { createDraftOffers, defaultSection, requestDraft } from "./draftRequests";
import { libraryRequest } from "./libraryRequest";
import { navigate } from "./navigation";

export const draftOffers = createDraftOffers();

/**
 * "Draft a paragraph from this note?" (M57), asked once per note after it is written on a paper that is in a project.
 * Nothing is sent to Claude here: a yes opens the project's Write page, where Claude's paragraph waits to be kept.
 */
export default function DraftOffer({ note, save, done }: { note: Note; save: () => Promise<boolean>; done: () => void }) {
  const projects = useQuery({
    queryKey: ["paper-projects", note.paperId],
    queryFn: ({ signal }) => libraryRequest(`/api/papers/${note.paperId}/projects`, paperProjectSchema.array(), { signal }),
    enabled: !!note.paperId,
    staleTime: 0,
    retry: false,
  });
  const [projectId, setProjectId] = useState<string | null>(null);
  const [section, setSection] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const list = projects.data ?? [];
  if (!list.length) return null;
  const project = list.find(({ id }) => id === projectId) ?? list[0];
  const chosen = section !== null && project.sections.includes(section) ? section : defaultSection(project.sections, note.sectionHint);

  function notNow() {
    draftOffers.remember(note.id);
    done();
  }

  async function draft() {
    setBusy(true);
    setProblem(null);
    // Claude reads the saved note, so it is saved first.
    if (!(await save())) {
      setBusy(false);
      setProblem("The note is not saved yet. Try again in a moment.");
      return;
    }
    draftOffers.remember(note.id);
    requestDraft({ projectId: project.id, kind: "note", noteId: note.id, section: chosen });
    done();
    navigate(`/projects/${project.id}?tab=write`);
  }

  return (
    <section className="draft-offer" aria-label="Draft a paragraph from this note">
      <p>
        <strong>Draft a paragraph from this note?</strong>{" "}
        Claude writes it in {list.length === 1 ? `the Write page of ${project.name}` : "the project’s Write page"}. Nothing goes into your text until you keep it.
      </p>
      <div className="draft-offer-fields">
        {list.length > 1 && (
          <label className="form-field">
            Project
            <select value={project.id} onChange={(event) => { setProjectId(event.target.value); setSection(null); }}>
              {list.map(({ id, name }) => <option value={id} key={id}>{name}</option>)}
            </select>
          </label>
        )}
        {project.sections.length > 0 && (
          <label className="form-field">
            Section
            <select value={chosen ?? ""} onChange={(event) => setSection(event.target.value)}>
              {project.sections.map((title) => <option value={title} key={title}>{title.replace(/\\(.)/gu, "$1")}</option>)}
            </select>
          </label>
        )}
      </div>
      {problem && <p role="alert" className="reading-error">{problem}</p>}
      <div className="draft-offer-actions">
        <button type="button" className="primary-action" disabled={busy} onClick={() => void draft()}>Draft paragraph</button>
        <button type="button" className="text-action" disabled={busy} onClick={notNow}>Not now</button>
      </div>
    </section>
  );
}
