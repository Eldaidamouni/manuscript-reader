import { defaultEvidenceKeys, evidenceKeys, evidenceSortSchema, isFillable, type EvidenceRow, type EvidenceSort } from "../shared/evidence";
import { abstractKeys, type SummaryFieldKey } from "../shared/projects";

/** The view chosen on the old table of the whole library, before M45. A project without its own view starts from it. */
const sharedKey = "reader-evidence-view";
const viewKey = (projectId: string) => `${sharedKey}:${projectId}`;

export type EvidenceView = { columns: SummaryFieldKey[]; sort: EvidenceSort };

/** The columns and order chosen for this project in this browser. */
export function readView(projectId: string): EvidenceView {
  try {
    const saved = JSON.parse(localStorage.getItem(viewKey(projectId)) ?? localStorage.getItem(sharedKey) ?? "{}") as { columns?: string[]; sort?: string };
    const columns = evidenceKeys.filter((key) => saved.columns?.includes(key));
    return { columns: columns.length ? columns : defaultEvidenceKeys, sort: evidenceSortSchema.catch("newest").parse(saved.sort) };
  } catch {
    return { columns: defaultEvidenceKeys, sort: "newest" };
  }
}

export function saveView(projectId: string, view: EvidenceView) {
  try {
    localStorage.setItem(viewKey(projectId), JSON.stringify(view));
  } catch {
    // Without storage, the table opens with the default columns.
  }
}

/** Values that Claude suggested and nobody has confirmed, in the columns that are shown. */
export const valuesToConfirm = (rows: EvidenceRow[], columns: SummaryFieldKey[]) =>
  rows.flatMap((row) => columns.filter((key) => row.cells[key]?.status === "ai_suggested").map((column) => ({ row, column })));

const fromAbstract: readonly SummaryFieldKey[] = abstractKeys;

/**
 * A blank cell the next read can fill. An abstract is read only for what an abstract can answer. A value removed from its
 * own cell is not blank; one Clear table emptied is, even while Show removed shows it.
 */
const blankCell = ({ cells, removed, cleared, readsAbstract }: EvidenceRow, key: SummaryFieldKey) =>
  (cleared.includes(key) || (!cells[key] && !removed.includes(key))) && (!readsAbstract || fromAbstract.includes(key));

/**
 * The papers Claude would read to fill the blank cells in these columns, and those it must skip.
 * A paper read only from its abstract whose PDF has arrived is read again for its full text.
 * The read button and the fill dialog both count by this rule, so the button never offers a read the dialog won't do.
 */
export function rowsToFill(rows: EvidenceRow[], columns: SummaryFieldKey[]) {
  const fields = columns.filter(isFillable);
  const incomplete = rows.filter((row) => (row.reading === "abstract" && !row.readsAbstract) || fields.some((key) => blankCell(row, key)));
  return {
    fields,
    readable: incomplete.filter(({ blocked }) => !blocked),
    skipped: incomplete.filter(({ blocked }) => blocked),
  };
}
