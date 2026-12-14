import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { deletedItemsSchema } from "../shared/library";
import { libraryRequest } from "./libraryRequest";
import { deletedKey, purgeDeleted, restoreDeletedPaper, restoreDeletedProject } from "./paperActions";

function DeletedItem({ kind, id, name, detail }: { kind: "papers" | "projects"; id: string; name: string; detail: string }) {
  const queryClient = useQueryClient();
  const [asking, setAsking] = useState(false);
  const restore = useMutation({
    mutationFn: () => kind === "papers" ? restoreDeletedPaper(queryClient, id) : restoreDeletedProject(queryClient, id),
  });
  const purge = useMutation({ mutationFn: () => purgeDeleted(queryClient, kind, id) });
  const busy = restore.isPending || purge.isPending;
  const error = restore.error ?? purge.error;
  return (
    <li>
      <div><strong>{name}</strong><small>{detail}</small></div>
      {asking ? (
        <p className="deleted-actions">
          <span>This can’t be undone.</span>
          <button type="button" className="text-action danger" disabled={busy} onClick={() => purge.mutate()}>Delete permanently</button>
          <button type="button" className="text-action" disabled={busy} onClick={() => setAsking(false)}>Keep</button>
        </p>
      ) : (
        <p className="deleted-actions">
          <button type="button" className="text-action" disabled={busy} onClick={() => restore.mutate()}>Restore</button>
          <button type="button" className="text-action danger" disabled={busy} onClick={() => setAsking(true)}>Delete permanently…</button>
        </p>
      )}
      {error && <p role="alert" className="reading-error">{error.message}</p>}
    </li>
  );
}

const count = (number: number, word: string) => `${number} ${word}${number === 1 ? "" : "s"}`;

export default function RecentlyDeleted() {
  const deleted = useQuery({
    queryKey: deletedKey,
    queryFn: ({ signal }) => libraryRequest("/api/deleted", deletedItemsSchema, { signal }),
    retry: false,
    refetchOnMount: "always",
  });
  const day = (date: string) => new Date(date).toLocaleDateString(undefined, { dateStyle: "medium" });
  return (
    <section className="ai-settings-card" aria-labelledby="deleted-title">
      <h2 id="deleted-title">Recently deleted</h2>
      <p className="help-text">Deleted papers and projects stay here until you restore them or delete them permanently.
        Earlier backups and archives may still contain a permanently deleted paper.</p>
      {deleted.isError && <p role="alert" className="reading-error">{deleted.error.message}</p>}
      {deleted.data && !deleted.data.papers.length && !deleted.data.projects.length && <p className="help-text">Nothing here.</p>}
      <ul className="deleted-list">
        {deleted.data?.papers.map((paper) => (
          <DeletedItem key={paper.id} kind="papers" id={paper.id} name={paper.title}
            detail={`Paper, ${count(paper.notes, "note")}, ${count(paper.highlights, "highlight")}. Deleted ${day(paper.deletedAt)}`} />
        ))}
        {deleted.data?.projects.map((project) => (
          <DeletedItem key={project.id} kind="projects" id={project.id} name={project.name} detail={`Project. Deleted ${day(project.deletedAt)}`} />
        ))}
      </ul>
    </section>
  );
}
