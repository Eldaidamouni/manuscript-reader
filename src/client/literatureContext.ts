import { literatureContextSchema } from "../shared/literature";
import type { LiteratureContext } from "../shared/literature";

const selectionStorage = "reader-literature-selection";

export function literatureUrl(context?: LiteratureContext, searchId?: string) {
  const query = new URLSearchParams();
  if (context) {
    query.set("paperId", context.paperId);
    if (context.pageNumber) query.set("page", String(context.pageNumber));
    if (context.highlightId) query.set("highlightId", context.highlightId);
    if (context.selectedText) {
      const selectionId = crypto.randomUUID();
      sessionStorage.setItem(selectionStorage, JSON.stringify({ id: selectionId, context }));
      query.set("selection", selectionId);
    }
  }
  if (searchId) query.set("search", searchId);
  return query.size ? `/literature?${query}` : "/literature";
}

export function currentLiteratureContext(query: URLSearchParams): LiteratureContext | undefined {
  const paperId = query.get("paperId");
  const highlightId = query.get("highlightId") ?? undefined;
  const page = query.get("page");
  const selection = query.get("selection");
  if (paperId && selection) {
    try {
      const stored: unknown = JSON.parse(sessionStorage.getItem(selectionStorage) ?? "null");
      if (typeof stored === "object" && stored !== null && "id" in stored && stored.id === selection && "context" in stored) {
        const parsed = literatureContextSchema.safeParse(stored.context);
        if (parsed.success && parsed.data.paperId === paperId) return parsed.data;
      }
    } catch {
      // The paper and page still identify the source if the tab lost its selection.
    }
  }
  const parsed = literatureContextSchema.safeParse({ paperId, highlightId, pageNumber: page ? Number(page) : undefined });
  return parsed.success ? parsed.data : undefined;
}
