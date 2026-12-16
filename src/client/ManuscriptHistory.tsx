import { useMutation, useQueries, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import {
  draftVersionSchema, manuscriptVersionSchema, manuscriptVersionSummarySchema,
  type ManuscriptReason, type OutlineNode, type ProjectDetails,
} from "../shared/projects";
import { copyText } from "./copyText";
import Dialog from "./Dialog";
import { libraryRequest } from "./libraryRequest";
import { headingMark } from "./manuscriptMarks";

const reasons: Record<ManuscriptReason, string> = {
  migrated: "From the old outline",
  autosave: "Copy while writing",
  "before-restore": "Before restoring an earlier copy",
  "before-keep": "Before keeping Claude's paragraph",
  "before-replace": "Before replacing text",
  "before-upload": "Before adding from Word",
};

/** A copy of the page as it reads: headings without their "##", paragraphs as they are. */
function PagePreview({ markdown }: { markdown: string }) {
  const blocks = markdown.split(/\n{2,}/u).map((block) => block.trim()).filter(Boolean);
  if (!blocks.length) return <p className="history-text">This copy is empty.</p>;
  return (
    <div className="history-text">
      {blocks.map((block, index) => {
        const heading = headingMark(block);
        return heading && !block.includes("\n")
          ? <p className="history-heading" key={index}>{block.slice(heading.marker)}</p>
          : <p key={index}>{block}</p>;
      })}
    </div>
  );
}

const when = (time: string) => new Date(time).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

function CopyText({ projectId, versionId, restore }: { projectId: string; versionId: string; restore: (versionId: string) => Promise<void> }) {
  const copy = useQuery({
    queryKey: ["manuscript-version", projectId, versionId],
    queryFn: ({ signal }) => libraryRequest(`/api/projects/${projectId}/manuscript/versions/${versionId}`, manuscriptVersionSchema, { signal }),
    retry: false,
  });
  const restoring = useMutation({ mutationFn: () => restore(versionId) });
  return (
    <div className="history-copy">
      {copy.isPending && <p role="status">Loading this copy…</p>}
      {copy.isError && <p className="reading-error" role="alert">{copy.error.message}</p>}
      {copy.data && <PagePreview markdown={copy.data.markdown} />}
      <div className="project-actions">
        <button type="button" className="secondary-action" disabled={!copy.data || restoring.isPending} onClick={() => restoring.mutate()}>
          {restoring.isPending ? "Restoring…" : "Restore this copy"}
        </button>
        <small className="project-meta">The page as it is now is kept in History first.</small>
      </div>
      {restoring.isError && <p className="reading-error" role="alert">{restoring.error.message}</p>}
    </div>
  );
}

/** The old outline's paragraph versions (M44 "Draft versions"), to read and copy. They hold one paragraph, not a page. */
function EarlierDrafts({ project }: { project: ProjectDetails }) {
  const [copied, setCopied] = useState<string | null>(null);
  const points = project.nodes;
  const lists = useQueries({
    queries: points.map((node) => ({
      queryKey: ["draft-versions", node.id],
      queryFn: ({ signal }: { signal: AbortSignal }) => libraryRequest(`/api/projects/${project.id}/outline/${node.id}/versions`, draftVersionSchema.array(), { signal }),
      retry: false,
    })),
  });
  const groups = points.flatMap((node: OutlineNode, index) => lists[index].data?.length ? [{ node, versions: lists[index].data }] : []);
  if (!groups.length) return null;
  return (
    <section aria-label="Earlier drafts from the old outline">
      <h3>Earlier drafts from the old outline</h3>
      <p className="help-text">Each is one paragraph of a point. Copy what you need into the page.</p>
      {groups.map(({ node, versions }) => (
        <div className="history-group" key={node.id}>
          <h4>{node.title}</h4>
          <ul className="history-list" aria-label={`Earlier drafts of ${node.title}`}>
            {versions.map((version) => {
              const id = `${node.id}:${version.version}`;
              return (
                <li key={id}>
                  <details>
                    <summary>Version {version.version}<small>{when(version.createdAt)}</small></summary>
                    <pre className="history-text">{version.draftMd}</pre>
                    {version.instructions && <p className="project-meta">Instructions: {version.instructions}</p>}
                    <button type="button" className="secondary-action" onClick={() => {
                      void copyText(version.draftMd).then(() => setCopied(id), () => setCopied(null));
                    }}>{copied === id ? "Copied" : "Copy text"}</button>
                  </details>
                </li>
              );
            })}
          </ul>
        </div>
      ))}
    </section>
  );
}

/** Whole-page copies of the manuscript, newest first. Restore keeps the page as it is now before it changes anything. */
export default function ManuscriptHistory({ project, close, restore }: {
  project: ProjectDetails;
  close: () => void;
  restore: (versionId: string) => Promise<void>;
}) {
  const [open, setOpen] = useState<string | null>(null);
  const versions = useQuery({
    queryKey: ["manuscript-versions", project.id],
    queryFn: ({ signal }) => libraryRequest(`/api/projects/${project.id}/manuscript/versions`, manuscriptVersionSummarySchema.array(), { signal }),
    retry: false,
    staleTime: 0,
  });

  return (
    <Dialog title="History" close={close} wide>
      <div className="manuscript-history">
        <p className="help-text">Reader keeps a copy of the whole page before each restore, and a copy every 10 minutes while you write.</p>
        {versions.isPending && <p role="status">Loading History…</p>}
        {versions.isError && <p className="reading-error" role="alert">{versions.error.message}</p>}
        {versions.data?.length === 0 && <p>No earlier copies yet.</p>}
        {!!versions.data?.length && (
          <ul className="history-list" aria-label="Copies of the page">
            {versions.data.map((version) => (
              <li key={version.id}>
                <div className="history-row">
                  <span><strong>{reasons[version.reason]}</strong><small>{when(version.createdAt)}, {version.characters.toLocaleString()} characters</small></span>
                  <button type="button" className="text-action" aria-expanded={open === version.id}
                    aria-label={`${open === version.id ? "Hide" : "Show"} the copy ${reasons[version.reason].toLowerCase()}`}
                    onClick={() => setOpen(open === version.id ? null : version.id)}>
                    {open === version.id ? "Hide" : "Show"}
                  </button>
                </div>
                {open === version.id && <CopyText projectId={project.id} versionId={version.id} restore={restore} />}
              </li>
            ))}
          </ul>
        )}
        <EarlierDrafts project={project} />
      </div>
    </Dialog>
  );
}
