import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Pencil, Sparkles, Trash2 } from "lucide-react";
import { useState } from "react";
import { z } from "zod";
import { draftInstructionsLimit, draftVersionSchema, outlineNodeSchema } from "../shared/projects";
import type { OutlineNode, ProjectDetails } from "../shared/projects";
import Dialog from "./Dialog";
import { libraryJson, libraryRequest } from "./libraryRequest";
import MarkdownEditor from "./MarkdownEditor";
import { childrenOf } from "./ProjectOutline";

function DraftEditor({ project, node, draft, onDraft, onSaveNode, onUnassign, assigning }: {
  project: ProjectDetails;
  node: OutlineNode;
  draft: string;
  onDraft: (markdown: string | undefined) => void;
  onSaveNode: (node: OutlineNode) => Promise<void>;
  onUnassign: (noteId: string, nodeId: string) => Promise<boolean>;
  assigning: boolean;
}) {
  const queryClient = useQueryClient();
  const api = `/api/projects/${project.id}/outline/${node.id}`;
  const [replacing, setReplacing] = useState(false);
  const [versionsOpen, setVersionsOpen] = useState(false);
  // Starts with the instructions that produced the current draft, so the next try can build on them.
  const [instructions, setInstructions] = useState(node.draftInstructions ?? "");
  const versionsKey = ["draft-versions", node.id];
  const versions = useQuery({
    queryKey: versionsKey,
    queryFn: ({ signal }) => libraryRequest(`${api}/versions`, draftVersionSchema.array(), { signal }),
    enabled: versionsOpen,
    retry: false,
  });
  const dirty = draft !== node.draftMd;
  const oversized = draft.length > 200_000;
  const notes = node.noteIds.flatMap((id) => project.notes.find((note) => note.id === id) ?? []);

  async function acceptNode(saved: OutlineNode) {
    onDraft(undefined);
    await onSaveNode(saved);
    void queryClient.invalidateQueries({ queryKey: versionsKey });
  }

  function saveDraft(value: string) {
    return libraryRequest(api, outlineNodeSchema, libraryJson("PATCH", { draftMd: value }));
  }

  const save = useMutation({ mutationFn: saveDraft, onSuccess: acceptNode });
  const generate = useMutation({
    mutationFn: async ({ confirmReplace = false, revise = false }: { confirmReplace?: boolean; revise?: boolean }) => {
      // The person's own edits are saved first, so a revision works from them and Draft versions keeps them.
      const previous = dirty ? await saveDraft(draft) : node;
      if (dirty) await acceptNode(previous);
      return libraryRequest(`${api}/draft`, outlineNodeSchema, libraryJson("POST", {
        confirmReplace, revise, expectedVersion: previous.version, instructions: instructions.trim() || undefined,
      }));
    },
    onSuccess: acceptNode,
    onSettled: () => setReplacing(false),
  });
  const busy = save.isPending || generate.isPending;
  const revising = generate.isPending && generate.variables.revise;
  const canDraft = !busy && !oversized && !assigning && node.noteIds.length > 0;

  // The same number or citation in two sentences gives the same warning twice; one says it.
  const issues = node.issues.filter((issue, index, all) =>
    all.findIndex((other) => other.code === issue.code && other.text === issue.text && other.message === issue.message) === index);
  // A sentence with several warnings is quoted once, with each warning under it.
  const groups: { sentence: string; messages: string[] }[] = [];
  for (const issue of issues) {
    const sentence = issue.text && !issue.message.includes(issue.text) ? issue.text : "";
    const same = sentence ? groups.find((group) => group.sentence === sentence) : undefined;
    if (same) same.messages.push(issue.message);
    else groups.push({ sentence, messages: [issue.message] });
  }
  const status = busy ? "" : dirty ? "Unsaved changes" : !node.draftMd ? "" : node.issues.length ? "" : "Saved. No problems found.";

  return (
    <section className="draft-editor" aria-label="Draft paragraph editor">
      <details className="project-assigned" open={notes.length > 0 && !node.draftMd}>
        <summary>{notes.length === 0 ? "No notes assigned" : notes.length === 1 ? "Based on 1 note" : `Based on ${notes.length} notes`}</summary>
        {notes.length === 0 && <p className="project-meta">Assign notes from the list on the right. Claude can then draft this paragraph from them.</p>}
        {notes.length > 0 && (
          <ul>
            {notes.map((note) => (
              <li key={note.id}>
                <p>{note.bodyMd}</p>
                <button type="button" className="text-action" disabled={assigning || busy}
                  onClick={() => void onUnassign(note.id, node.id)}>Unassign note</button>
              </li>
            ))}
          </ul>
        )}
      </details>
      <form onSubmit={(event) => {
        event.preventDefault();
        if (!busy && dirty && !oversized) { generate.reset(); save.mutate(draft); }
      }}>
        <MarkdownEditor value={draft} onChange={onDraft} disabled={busy} label="Draft text" autoFocus={false} />
        {oversized && <p className="reading-error" role="alert">The draft exceeds 200,000 characters.</p>}
        {(save.error || generate.error) && <p className="reading-error" role="alert">{save.error?.message ?? generate.error?.message}</p>}
        {node.issues.length > 0 && (
          <div className="project-issues">
            <strong>{dirty ? "Found in the saved version" : "Check before using"}</strong>
            <ul aria-label="Draft verification issues">
              {groups.map(({ sentence, messages }, index) => (
                <li key={index}>
                  {sentence ? <>
                    <span className="issue-sentence">“{sentence}”</span>
                    {messages.map((message, at) => <span key={at}>{" "}{message}</span>)}
                  </> : messages[0]}
                </li>
              ))}
            </ul>
          </div>
        )}
        <label className="draft-instructions">
          <span>Instructions for Claude</span>
          <textarea value={instructions} onChange={(event) => setInstructions(event.target.value)} rows={2}
            maxLength={draftInstructionsLimit} disabled={busy}
            placeholder="Optional. For example: two sentences, past tense, lead with the main finding. To change a draft, say what to change and choose Revise draft." />
        </label>
        <div className="draft-actions">
          <button type="submit" className={dirty ? "primary-action" : "secondary-action"} disabled={!dirty || oversized || busy}>
            {save.isPending ? "Saving…" : "Save draft"}
          </button>
          <button type="button" className="secondary-action" disabled={!canDraft}
            title={node.noteIds.length ? undefined : "Assign a note to this point first"}
            onClick={() => {
              save.reset();
              generate.reset();
              if (node.draftMd || dirty) setReplacing(true);
              else generate.mutate({});
            }}>
            <Sparkles size={16} aria-hidden="true" />{generate.isPending && !revising ? "Drafting…" : "Draft paragraph"}
          </button>
          <button type="button" className="secondary-action" disabled={!canDraft || !draft.trim() || !instructions.trim()}
            title={!draft.trim() ? "Draft this point first" : !instructions.trim() ? "Say what to change in Instructions for Claude" : undefined}
            onClick={() => { save.reset(); generate.reset(); generate.mutate({ revise: true }); }}>
            {revising ? "Revising…" : "Revise draft"}
          </button>
          <span className="project-meta" role="status">{status}</span>
          <button type="button" className="text-action" onClick={() => setVersionsOpen(true)}>Draft versions</button>
        </div>
      </form>
      {versionsOpen && (
        <Dialog title="Draft versions" close={() => setVersionsOpen(false)} wide>
          {versions.isPending && <p role="status">Loading versions…</p>}
          {versions.isError && <p className="reading-error" role="alert">{versions.error.message}</p>}
          {versions.data?.length === 0 && <p>No previous versions yet. Reader keeps one each time you save over a draft.</p>}
          <div className="draft-versions">
            {versions.data?.map((version) => (
              <details key={version.version}>
                <summary>Version {version.version}<small>{new Date(version.createdAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}</small></summary>
                <p>{version.draftMd}</p>
                {version.instructions && <p className="project-meta">Instructions: {version.instructions}</p>}
                <button type="button" className="secondary-action" onClick={() => { onDraft(version.draftMd); setVersionsOpen(false); }}>Use this version</button>
              </details>
            ))}
          </div>
        </Dialog>
      )}
      {replacing && (
        <Dialog title="Replace draft" close={() => setReplacing(false)} busy={generate.isPending}>
          <p>The current draft will be saved as a previous version before it is replaced.</p>
          <div className="dialog-actions">
            <button type="button" className="secondary-action" disabled={generate.isPending} onClick={() => setReplacing(false)}>Cancel</button>
            <button type="button" className="primary-action" disabled={generate.isPending} onClick={() => generate.mutate({ confirmReplace: true })}>
              {generate.isPending ? "Drafting…" : "Replace draft"}
            </button>
          </div>
        </Dialog>
      )}
    </section>
  );
}

function NodeHeading({ project, node, onSaveNode, onDelete }: {
  project: ProjectDetails;
  node: OutlineNode;
  onSaveNode: (node: OutlineNode) => Promise<void>;
  onDelete: (nodeId: string) => Promise<void>;
}) {
  const [title, setTitle] = useState<string | null>(null);
  const api = `/api/projects/${project.id}/outline/${node.id}`;
  const kind = node.parentId ? "point" : "section";
  const section = project.nodes.find(({ id }) => id === node.parentId);
  const hasPoints = childrenOf(project, node.id).length > 0;
  const rename = useMutation({
    mutationFn: (value: string) => libraryRequest(api, outlineNodeSchema, libraryJson("PATCH", { title: value })),
    onSuccess: async (saved) => { await onSaveNode(saved); setTitle(null); },
  });
  const remove = useMutation({
    mutationFn: () => libraryRequest(api, z.unknown(), { method: "DELETE" }),
    onSuccess: () => onDelete(node.id),
  });
  const error = rename.error ?? remove.error;

  return (
    <header className="node-heading">
      {section && <p className="project-meta">{section.title}</p>}
      {title === null ? (
        <div>
          <h2>{node.title}</h2>
          <button type="button" className="icon-action" aria-label={`Rename ${kind}`} title={`Rename ${kind}`} onClick={() => setTitle(node.title)}><Pencil size={15} /></button>
          <button type="button" className="icon-action" aria-label={`Delete ${kind}`} disabled={hasPoints || remove.isPending}
            title={hasPoints ? "Delete this section’s points first" : `Delete ${kind}`} onClick={() => {
              const text = node.draftMd.trim() ? " Its text is deleted too." : "";
              if (window.confirm(`Delete “${node.title}” from the outline?${text}`)) remove.mutate();
            }}><Trash2 size={15} /></button>
        </div>
      ) : (
        <form onSubmit={(event) => {
          event.preventDefault();
          if (title.trim() && !rename.isPending) rename.mutate(title.trim());
        }}>
          <input autoFocus aria-label="New title" value={title} maxLength={300} onChange={(event) => setTitle(event.target.value)}
            onKeyDown={(event) => { if (event.key === "Escape") setTitle(null); }} />
          <button type="submit" className="secondary-action" disabled={!title.trim() || rename.isPending}>Save title</button>
          <button type="button" className="text-action" onClick={() => setTitle(null)}>Cancel</button>
        </form>
      )}
      {error && <p className="reading-error" role="alert">{error.message}</p>}
    </header>
  );
}

export default function ProjectEditor({ project, selected, select, drafts, setDraft, onSaveNode, onDelete, unassign, assigning }: {
  project: ProjectDetails;
  selected?: OutlineNode;
  select: (id: string) => void;
  drafts: Record<string, string>;
  setDraft: (nodeId: string, value: string | undefined) => void;
  onSaveNode: (node: OutlineNode) => Promise<void>;
  onDelete: (nodeId: string) => Promise<void>;
  unassign: (noteId: string, nodeId: string) => Promise<boolean>;
  assigning: boolean;
}) {
  if (!selected) {
    return <div className="project-editor"><div className="empty-state"><h2>Start with an outline</h2><p>Add sections on the left, then points under each section. You write one paragraph per point.</p></div></div>;
  }
  const points = childrenOf(project, selected.id);
  return (
    <div className="project-editor" key={selected.id}>
      <NodeHeading project={project} node={selected} onSaveNode={onSaveNode} onDelete={onDelete} />
      {selected.parentId ? (
        <DraftEditor key={selected.id} project={project} node={selected} draft={drafts[selected.id] ?? selected.draftMd}
          onDraft={(value) => setDraft(selected.id, value)} onSaveNode={onSaveNode} onUnassign={unassign} assigning={assigning} />
      ) : (
        <div className="section-preview">
          {points.length === 0 && <p className="project-meta">This section has no points yet. Use Add point under its name in the outline.</p>}
          {points.map((point) => (
            <article key={point.id}>
              <button type="button" className="text-action" onClick={() => select(point.id)}>Write: {point.title}</button>
              <p>{(drafts[point.id] ?? point.draftMd) || <span className="project-meta">Nothing written yet.</span>}</p>
            </article>
          ))}
        </div>
      )}
    </div>
  );
}
