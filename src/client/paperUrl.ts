import type { Note } from "../shared/library";

/** The place in its paper that a note was written about. */
export const noteUrl = ({ paperId, highlightId, pageNumber }: Pick<Note, "paperId" | "highlightId" | "pageNumber">) =>
  `/paper/${paperId}${highlightId ? `?highlight=${highlightId}` : pageNumber ? `?page=${pageNumber}` : ""}`;
