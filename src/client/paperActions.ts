import type { QueryClient } from "@tanstack/react-query";
import { paperIdsSchema, paperLookupSchema, paperSchema } from "../shared/library";
import type { Paper } from "../shared/library";
import { fetchReader, libraryJson, libraryRequest } from "./libraryRequest";
import { navigate } from "./navigation";
import { forgetPlaces } from "./places";
import { dismissToast, showToast } from "./toasts";
import { writeUnsaved } from "./unsaved";

export const deletedKey = ["deleted"];
// The reply can be empty when another window deleted them first.
const deletedIdsSchema = paperIdsSchema.extend({ paperIds: paperIdsSchema.shape.paperIds.min(0) });

function refreshLibrary(queryClient: QueryClient) {
  return Promise.all(["papers", "projects", "project", "deleted", "literature-searches"]
    .map((key) => queryClient.invalidateQueries({ queryKey: [key] })));
}

async function send(url: string, init: RequestInit, problem: string) {
  const response = await fetchReader(url, init);
  if (!response.ok) throw new Error(problem);
}

export async function restoreDeletedPaper(queryClient: QueryClient, id: string) {
  const paper = await libraryRequest(`/api/deleted/papers/${id}/restore`, paperSchema, libraryJson("POST", {}));
  dismissToast(id);
  queryClient.setQueryData(["paper", id], paper);
  await refreshLibrary(queryClient);
}

export async function restoreDeletedProject(queryClient: QueryClient, id: string) {
  await send(`/api/deleted/projects/${id}/restore`, libraryJson("POST", {}), "Reader could not restore this project.");
  dismissToast(id);
  await refreshLibrary(queryClient);
}

/** Thrown when a paper about to be deleted permanently is cited in Write; deleting it then needs `confirm`. */
export class CitedPaperError extends Error {}

export async function purgeDeleted(queryClient: QueryClient, kind: "papers" | "projects", id: string, confirm = false) {
  const response = await fetchReader(`/api/deleted/${kind}/${id}${confirm ? "?confirm=true" : ""}`, { method: "DELETE" });
  if (response.status === 409) {
    const data: unknown = await response.json().catch(() => undefined);
    const error = typeof data === "object" && data !== null && "error" in data && typeof data.error === "string" ? data.error : null;
    throw new CitedPaperError(error ?? "This paper is cited in Write.");
  }
  if (!response.ok) throw new Error("Reader could not delete this item.");
  dismissToast(id);
  if (kind === "papers") {
    queryClient.removeQueries({ queryKey: ["paper", id] });
    for (const name of ["notes", "summary", "question"]) writeUnsaved(`${name}:${id}`, null);
  } else for (const name of ["drafts", "manuscript", "project-question", "project-find"]) writeUnsaved(`${name}:${id}`, null);
  await refreshLibrary(queryClient);
}

const undoTime = 15_000;
const undo = (restore: () => Promise<void>) => ({
  label: "Undo",
  run: () => void restore().catch((error: Error) => showToast({ title: error.message, tone: "problem" })),
});

export async function deletePaper(queryClient: QueryClient, paper: Paper) {
  await send(`/api/papers/${paper.id}`, { method: "DELETE" }, "Reader could not delete this paper.");
  if (window.location.pathname.includes(paper.id)) navigate("/library");
  forgetPlaces(paper.id);
  queryClient.removeQueries({ queryKey: ["paper", paper.id] });
  await refreshLibrary(queryClient);
  showToast({ id: paper.id, title: "Paper deleted", detail: paper.title, action: undo(() => restoreDeletedPaper(queryClient, paper.id)) }, undoTime);
}

/** Delete several papers in one step, with one Undo for all of them. */
export async function deletePapers(queryClient: QueryClient, papers: Paper[]) {
  const wanted = papers.map(({ id }) => id);
  const response = await fetchReader("/api/papers/delete", libraryJson("POST", { paperIds: wanted }));
  if (!response.ok) throw new Error("Reader could not delete these papers. Nothing was deleted.");
  const { paperIds } = deletedIdsSchema.parse(await response.json());
  for (const id of wanted) {
    queryClient.removeQueries({ queryKey: ["paper", id] });
    forgetPlaces(id);
  }
  await refreshLibrary(queryClient);
  if (!paperIds.length) return;
  showToast({
    title: paperIds.length === 1 ? "Paper deleted" : `${paperIds.length} papers deleted`,
    detail: "You can also restore them in Settings, under Recently deleted.",
    action: undo(async () => {
      await send("/api/deleted/papers/restore", libraryJson("POST", { paperIds }), "Reader could not restore these papers. Look in Settings, under Recently deleted.");
      await refreshLibrary(queryClient);
    }),
  }, undoTime);
}

export async function deleteProject(queryClient: QueryClient, project: { id: string; name: string }) {
  await send(`/api/projects/${project.id}`, { method: "DELETE" }, "Reader could not delete this project.");
  navigate("/projects");
  forgetPlaces(project.id);
  await refreshLibrary(queryClient);
  showToast({ id: project.id, title: "Project deleted", detail: project.name, action: undo(() => restoreDeletedProject(queryClient, project.id)) }, undoTime);
}

export const lacksDetails = (paper: Paper) => !paper.authors.length || !paper.journal || !paper.year;

export async function lookUpDetails(queryClient: QueryClient, id: string) {
  const found = await libraryRequest(`/api/papers/${id}/lookup`, paperLookupSchema, libraryJson("POST", {}));
  if (found.result === "filled") {
    queryClient.setQueryData(["paper", id], found.paper);
    void queryClient.invalidateQueries({ queryKey: ["papers"] });
  }
  return found;
}

/** Complete a new paper in the background. Importing succeeds whether or not Crossref can be reached. */
export async function completeNewPaper(queryClient: QueryClient, paper: Paper) {
  if (!paper.doi || !lacksDetails(paper)) return;
  const found = await lookUpDetails(queryClient, paper.id).catch(() => null);
  if (found?.result !== "different") return;
  showToast({
    title: "Check this paper’s DOI", tone: "problem", href: `/references?paperId=${paper.id}`,
    detail: `${paper.doi} belongs to “${found.foundTitle}”`, source: paper.title,
  });
}
