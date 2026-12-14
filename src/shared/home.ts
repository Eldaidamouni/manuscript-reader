import type { Paper } from "./library";

/** The page where reading stopped. */
export const stoppedPage = (paper: Paper) => Math.min(Math.max(1, Math.floor(paper.readingPosition ?? 1)), Math.max(1, paper.pageCount));

/**
 * Opened papers that are not done, the last one first. Those opened before dates were kept follow:
 * first the ones read past page 1, then the others, each in the order given.
 */
export function papersInProgress(papers: Paper[]) {
  const rank = (paper: Paper) => paper.lastReadAt ?? ((paper.readingPosition ?? 0) >= 2 ? -1 : -2);
  return papers.filter((paper) => paper.fileSha256 && paper.readStatus !== "done" && (paper.lastReadAt !== null || paper.readingPosition !== null))
    .sort((left, right) => rank(right) - rank(left));
}
