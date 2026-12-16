import type { Note, Paper } from "../shared/library";
import type { PlanComparison, PlanItem } from "../shared/manuscript-plan";

type Named = Pick<Paper, "id" | "authors" | "year">;

const familyName = (author: string) => author.includes(",") ? author.split(",")[0].trim() : author.trim().split(/\s+/u).at(-1) ?? author;

/** "Jones 2020", "Lee and Park 2019", "Kim et al. 2021", as the page's citations read before numbers. */
function paperName(paperId: string, papers: Named[]) {
  const paper = papers.find(({ id }) => id === paperId);
  if (!paper) return "a paper no longer in the project";
  const names = paper.authors.map(familyName).filter(Boolean);
  if (!names.length) return "a paper with no authors";
  const who = names.length === 1 ? names[0] : names.length === 2 ? `${names[0]} and ${names[1]}` : `${names[0]} et al.`;
  return `${who} ${paper.year ?? "n.d."}`;
}

const joined = (parts: string[]) => parts.length < 2 ? parts.join("") : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
const capitalized = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** The paragraph Write next drafts: the first ticked one not yet written and not already waiting in the page. */
export function nextItem(items: PlanItem[], busy: ReadonlySet<string>) {
  return items.find(({ id, included, written }) => included && !written && !busy.has(id));
}

/** The list with one item moved to a new place. A place outside the list changes nothing. */
export function moveItem<Item>(items: Item[], from: number, to: number): Item[] {
  if (from < 0 || from >= items.length || to < 0 || to >= items.length || from === to) return items;
  const moved = [...items];
  const [item] = moved.splice(from, 1);
  moved.splice(to, 0, item);
  return moved;
}

/** "Consistent with Jones 2020; differs from Lee 2019, older patients". */
export function comparisonLine(comparisons: PlanComparison[], papers: Named[]) {
  return capitalized(comparisons.map(({ paperId, relation, detail }) => {
    const words = `${relation === "consistent" ? "consistent with" : "differs from"} ${paperName(paperId, papers)}`;
    return detail ? `${words}, ${detail}` : words;
  }).join("; "));
}

/** "Uses your note on Jones 2020 and the abstract of Lee 2019". */
export function usesLine(unitIds: string[], notes: Pick<Note, "id" | "paperId">[], papers: Named[]) {
  const noteCounts = new Map<string, number>();
  const parts: string[] = [];
  let missing = 0;
  for (const unitId of unitIds) {
    const [kind, paperId] = unitId.includes(":") ? unitId.split(":") : ["note", unitId];
    if (kind === "note") {
      const note = notes.find(({ id }) => id === unitId);
      if (note?.paperId) noteCounts.set(note.paperId, (noteCounts.get(note.paperId) ?? 0) + 1);
      else missing += 1;
    } else {
      parts.push(`${kind === "abstract" ? "the abstract of" : "confirmed values of"} ${paperName(paperId, papers)}`);
    }
  }
  const noteParts = [...noteCounts].map(([paperId, count]) => `${count === 1 ? "your note" : `${count} notes`} on ${paperName(paperId, papers)}`);
  const gone = missing ? [missing === 1 ? "a note no longer in the project" : `${missing} notes no longer in the project`] : [];
  return `Uses ${joined([...noteParts, ...parts, ...gone])}`;
}

/** What the page sends when the owner reorders, unticks or deletes: order and ticks only, never text. */
export function editsOf(items: PlanItem[]) {
  return items.map(({ id, included, written }) => ({ id, included, written }));
}
