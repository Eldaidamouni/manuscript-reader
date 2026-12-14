import { useMutation } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, Plus } from "lucide-react";
import { useState } from "react";
import { outlineNodeSchema } from "../shared/projects";
import type { OutlineNode, ProjectDetails } from "../shared/projects";
import { libraryJson, libraryRequest } from "./libraryRequest";

export const projectNoteDragType = "application/x-reader-note";
const standardSections = ["Introduction", "Methods", "Results", "Discussion"];

/** The sections of a project (parent null) or the points of a section, in order. */
export function childrenOf(project: ProjectDetails, parentId: string | null) {
  return project.nodes.filter((node) => node.parentId === parentId).sort((a, b) => a.position - b.position);
}

export function firstPoint(project: ProjectDetails): OutlineNode | undefined {
  const sections = childrenOf(project, null);
  return sections.flatMap((section) => childrenOf(project, section.id)).at(0) ?? sections.at(0);
}

function AddNode({ label, pending, add }: { label: string; pending: boolean; add: (title: string) => Promise<unknown> }) {
  const [title, setTitle] = useState<string | null>(null);
  if (title === null) {
    return <button type="button" className="outline-add" onClick={() => setTitle("")}><Plus size={14} aria-hidden="true" />{label}</button>;
  }
  return (
    <form className="outline-form" onSubmit={(event) => {
      event.preventDefault();
      // The text stays if saving fails.
      if (title.trim() && !pending) void add(title.trim()).then(() => setTitle(null), () => undefined);
    }}>
      <input autoFocus aria-label="Outline title" placeholder="Title, then Return" value={title} maxLength={300} disabled={pending}
        onChange={(event) => setTitle(event.target.value)} onKeyDown={(event) => { if (event.key === "Escape") setTitle(null); }}
        onBlur={() => { if (!title.trim()) setTitle(null); }} />
    </form>
  );
}

export default function ProjectOutline({ project, selected, select, unsaved, onSaveNode, assign, assigning }: {
  project: ProjectDetails;
  selected?: OutlineNode;
  select: (id: string) => void;
  unsaved: Set<string>;
  onSaveNode: (node: OutlineNode) => Promise<void>;
  assign: (noteId: string, nodeId: string) => Promise<boolean>;
  assigning: boolean;
}) {
  const api = `/api/projects/${project.id}/outline`;
  const sections = childrenOf(project, null);
  const add = useMutation({
    mutationFn: async ({ titles, parentId }: { titles: string[]; parentId: string | null }) => {
      const saved = [];
      for (const title of titles) {
        const node = await libraryRequest(api, outlineNodeSchema, libraryJson("POST", { title, parentId }));
        await onSaveNode(node);
        saved.push(node);
      }
      return saved;
    },
    onSuccess: ([first]) => select(first.id),
  });
  const reorder = useMutation({
    mutationFn: ({ id, position }: { id: string; position: number }) =>
      libraryRequest(`${api}/${id}`, outlineNodeSchema, libraryJson("PATCH", { position })),
    onSuccess: onSaveNode,
  });
  const error = add.error ?? reorder.error;

  function outlineRow(node: OutlineNode, siblings: OutlineNode[], index: number) {
    const isSelected = node.id === selected?.id;
    return (
      <div className="outline-row" data-selected={isSelected} data-section={!node.parentId}
        onDragOver={(event) => {
          if (node.parentId && !assigning && event.dataTransfer.types.includes(projectNoteDragType)) {
            event.preventDefault();
            event.dataTransfer.dropEffect = "copy";
          }
        }}
        onDrop={(event) => {
          if (!node.parentId || assigning) return;
          const noteId = event.dataTransfer.getData(projectNoteDragType);
          if (!noteId) return;
          event.preventDefault();
          select(node.id);
          void assign(noteId, node.id);
        }}>
        <button type="button" className="outline-title" aria-current={isSelected ? "true" : undefined}
          onClick={() => select(node.id)}>{node.title}</button>
        {unsaved.has(node.id) && <span className="outline-unsaved" role="img" aria-label="Unsaved changes" title="Unsaved changes" />}
        {node.issues.length > 0 && <span className="outline-issues" title={`${node.issues.length} to check`}>{node.issues.length}</span>}
        {isSelected && siblings.length > 1 && (
          <span className="outline-reorder">
            <button type="button" aria-label={`Move ${node.title} up`} disabled={index === 0 || reorder.isPending}
              onClick={() => reorder.mutate({ id: node.id, position: siblings[index - 1].position })}><ArrowUp size={14} /></button>
            <button type="button" aria-label={`Move ${node.title} down`} disabled={index === siblings.length - 1 || reorder.isPending}
              onClick={() => reorder.mutate({ id: node.id, position: siblings[index + 1].position })}><ArrowDown size={14} /></button>
          </span>
        )}
      </div>
    );
  }

  return (
    <section className="project-outline" aria-label="Outline">
      <h2>Outline</h2>
      {error && <p className="reading-error" role="alert">{error.message}</p>}
      <ol>
        {sections.map((section, index) => {
          const points = childrenOf(project, section.id);
          return (
            <li key={section.id} aria-label={section.title}>
              {outlineRow(section, sections, index)}
              <ol>
                {points.map((point, pointIndex) => <li key={point.id}>{outlineRow(point, points, pointIndex)}</li>)}
                <li><AddNode label="Add point" pending={add.isPending} add={(title) => add.mutateAsync({ titles: [title], parentId: section.id })} /></li>
              </ol>
            </li>
          );
        })}
      </ol>
      <AddNode label="Add section" pending={add.isPending} add={(title) => add.mutateAsync({ titles: [title], parentId: null })} />
      {sections.length === 0 && (
        <button type="button" className="secondary-action" disabled={add.isPending}
          onClick={() => add.mutate({ titles: standardSections, parentId: null })}>
          {add.isPending ? "Adding…" : "Use standard sections"}
        </button>
      )}
    </section>
  );
}
