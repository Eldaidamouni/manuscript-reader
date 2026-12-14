import { z } from "zod";
import { highlightColorSchema, noteSchema } from "./library";

/** A note with what is needed to recognize and find it outside its paper. */
export const noteEntrySchema = noteSchema.extend({
  updatedAt: z.string(),
  /** The passage, unless the highlight is an area of the page. */
  quote: z.string().nullable(),
  color: highlightColorSchema.nullable(),
  paper: z.object({ study: z.string(), title: z.string() }).nullable(),
  projectIds: z.array(z.string()),
});
export type NoteEntry = z.infer<typeof noteEntrySchema>;

/** The paper filter value for notes that belong to no paper. */
export const noPaper = "none";
export const noteFilterKeys = ["q", "paper", "project", "tag"] as const;
export type NoteFilters = Record<typeof noteFilterKeys[number], string>;

export function readNoteFilters(query: URLSearchParams): NoteFilters {
  return { q: query.get("q") ?? "", paper: query.get("paper") ?? "", project: query.get("project") ?? "", tag: query.get("tag") ?? "" };
}

/** Notes that match every filter. Each search word may be in the text, quote, tags, or paper name. */
export function filterNotes(notes: NoteEntry[], { q, paper, project, tag }: NoteFilters) {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  return notes.filter((note) => {
    if (paper && (paper === noPaper ? note.paperId !== null : note.paperId !== paper)) return false;
    if (project && !note.projectIds.includes(project)) return false;
    if (tag && !note.tags.some((name) => name.toLowerCase() === tag.toLowerCase())) return false;
    if (!words.length) return true;
    const text = [note.bodyMd, note.quote, note.paper?.study, note.paper?.title, ...note.tags].join("\n").toLowerCase();
    return words.every((word) => text.includes(word));
  });
}
