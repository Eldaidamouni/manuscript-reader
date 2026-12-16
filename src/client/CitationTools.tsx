import { useQuery, useQueryClient } from "@tanstack/react-query";
import { FileText } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { paperSchema } from "../shared/library";
import { citekeysAnswerSchema, projectDetailsSchema, type ProjectDetails } from "../shared/projects";
import type { CitationClick, CitedPaper } from "./citationExtension";
import Dialog from "./Dialog";
import { libraryJson, libraryRequest } from "./libraryRequest";
import { citationName } from "./manuscriptMarks";
import Palette, { type Choice } from "./Palette";
import { restoreDeletedPaper } from "./paperActions";

const matches = (paper: ProjectDetails["papers"][number], query: string) => {
  const words = query.toLowerCase().split(/\s+/u).filter(Boolean);
  const text = [paper.title, ...paper.authors, String(paper.year ?? ""), paper.journal ?? ""].join(" ").toLowerCase();
  return words.every((word) => text.includes(word));
};

/** "Cite" (⌘⇧C): choose one of the project's papers. A paper gets its citation key the first time it is cited. */
export function CitePicker({ project, cite, close }: {
  project: ProjectDetails;
  cite: (paper: CitedPaper & { citekey: string }) => void;
  close: () => void;
}) {
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  async function choose(paper: ProjectDetails["papers"][number]) {
    if (busy) return;
    setBusy(true);
    setProblem(null);
    try {
      const { citekeys } = await libraryRequest(`/api/projects/${project.id}/citekeys`, citekeysAnswerSchema,
        libraryJson("POST", { paperIds: [paper.id] }));
      const citekey = citekeys.find(({ paperId }) => paperId === paper.id)?.citekey;
      if (!citekey) throw new Error("Reader could not give this paper a citation key.");
      close();
      cite({ id: paper.id, title: paper.title, authors: paper.authors, year: paper.year, citekey });
    } catch (error) {
      setProblem(error instanceof Error ? error.message : "Reader could not cite this paper.");
      setBusy(false);
    }
  }

  const choices: Choice[] = project.papers.filter((paper) => matches(paper, query)).map((paper) => ({
    key: paper.id,
    label: paper.title,
    detail: [citationName(paper), paper.journal].filter(Boolean).join(", "),
    icon: FileText,
    choose: () => void choose(paper),
  }));
  return (
    <Dialog title="Cite a paper" close={close} busy={busy} wide>
      {project.papers.length === 0
        ? <p className="help-text">This project has no papers yet. Add papers in the Papers tab, then cite them here.</p>
        : <Palette label="Find a paper of this project" placeholder="Title, author, or year" query={query} setQuery={setQuery} choices={choices} loaded />}
      {busy && <p className="project-meta" role="status">Citing…</p>}
      {problem && <p className="reading-error" role="alert">{problem}</p>}
    </Dialog>
  );
}

/**
 * The choices for a citation in the page: each paper in it with Open paper and Remove from this citation; a key
 * without a reference with the way back (Add back to the project, or Restore) and Remove citation.
 */
export function CitationPopover({ project, click, deleted, remove, onSave, close }: {
  project: ProjectDetails;
  click: CitationClick;
  deleted: ReadonlyMap<string, string>;
  remove: (key: string) => void;
  onSave: (project: ProjectDetails) => void;
  close: () => void;
}) {
  const queryClient = useQueryClient();
  const box = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState({ top: click.rect.bottom + 6, left: click.rect.left });
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const byKey = new Map(project.papers.flatMap((paper) => paper.citekey ? [[paper.citekey, paper] as const] : []));
  const outside = click.span.keys.filter((key) => !byKey.has(key) && !deleted.has(key));
  const library = useQuery({
    queryKey: ["papers", ""],
    queryFn: ({ signal }) => libraryRequest("/api/papers", paperSchema.array(), { signal }),
    enabled: outside.length > 0,
    retry: false,
  });

  useLayoutEffect(() => {
    const width = box.current?.offsetWidth ?? 0;
    const height = box.current?.offsetHeight ?? 0;
    const below = click.rect.bottom + 6;
    setPlace({
      top: below + height > window.innerHeight - 8 ? Math.max(8, click.rect.top - height - 6) : below,
      left: Math.max(8, Math.min(click.rect.left, window.innerWidth - width - 8)),
    });
  }, [click]);

  useEffect(() => {
    box.current?.querySelector<HTMLElement>("a, button")?.focus();
    const away = (event: MouseEvent) => { if (!box.current?.contains(event.target as Node)) close(); };
    const key = (event: KeyboardEvent) => { if (event.key === "Escape") { event.preventDefault(); close(); } };
    const moved = () => close();
    document.addEventListener("mousedown", away);
    document.addEventListener("keydown", key);
    window.addEventListener("resize", moved);
    document.addEventListener("scroll", moved, true);
    return () => {
      document.removeEventListener("mousedown", away);
      document.removeEventListener("keydown", key);
      window.removeEventListener("resize", moved);
      document.removeEventListener("scroll", moved, true);
    };
  }, [close]);

  async function act(run: () => Promise<void>) {
    setBusy(true);
    setProblem(null);
    try {
      await run();
      close();
    } catch (error) {
      setProblem(error instanceof Error ? error.message : "Reader could not complete the request.");
      setBusy(false);
    }
  }

  const addBack = (paperId: string) => act(async () => {
    const paperIds = [...project.papers.map(({ id }) => id), paperId];
    onSave(await libraryRequest(`/api/projects/${project.id}/papers`, projectDetailsSchema, libraryJson("PUT", { paperIds })));
  });

  return (
    <div className="citation-popover" role="dialog" aria-label="Citation" ref={box} style={place}>
      <ul>
        {click.span.keys.map((key) => {
          const paper = byKey.get(key);
          if (paper) {
            return (
              <li key={key}>
                <span className="citation-paper"><strong>{citationName(paper)}</strong> {paper.title}</span>
                <span className="citation-actions">
                  <a className="text-action" href={`/paper/${paper.id}`}>Open paper</a>
                  <button type="button" className="text-action" disabled={busy} onClick={() => { remove(key); close(); }}>Remove from this citation</button>
                </span>
              </li>
            );
          }
          const deletedId = deleted.get(key);
          const found = deletedId ? undefined : library.data?.find(({ citekey }) => citekey === key);
          return (
            <li key={key} data-unknown="true">
              <span className="citation-paper">
                <code>@{key}</code>{" "}
                {deletedId ? "is in Recently deleted." : found ? `is not in this project: ${found.title}` : "is not a paper in this project."}
              </span>
              <span className="citation-actions">
                {deletedId && (
                  <button type="button" className="text-action" disabled={busy}
                    onClick={() => void act(() => restoreDeletedPaper(queryClient, deletedId))}>Restore</button>
                )}
                {found && <button type="button" className="text-action" disabled={busy} onClick={() => void addBack(found.id)}>Add back to the project</button>}
                <button type="button" className="text-action" disabled={busy} onClick={() => { remove(key); close(); }}>Remove citation</button>
              </span>
            </li>
          );
        })}
      </ul>
      {problem && <p className="reading-error" role="alert">{problem}</p>}
    </div>
  );
}
