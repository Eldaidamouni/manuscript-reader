import { defaultEvidenceKeys, evidenceKeys, evidenceSortSchema, type EvidenceRow } from "../shared/evidence";
import type { SummaryFieldKey } from "../shared/projects";

export const viewKey = "reader-evidence-view";

/** The columns and order chosen in this browser. */
export function readView() {
  try {
    const saved = JSON.parse(localStorage.getItem(viewKey) ?? "{}") as { columns?: string[]; sort?: string };
    const columns = evidenceKeys.filter((key) => saved.columns?.includes(key));
    return { columns: columns.length ? columns : defaultEvidenceKeys, sort: evidenceSortSchema.catch("newest").parse(saved.sort) };
  } catch {
    return { columns: defaultEvidenceKeys, sort: "newest" as const };
  }
}

/** Values that Claude suggested and nobody has confirmed, in the columns that are shown. */
export const valuesToConfirm = (rows: EvidenceRow[], columns: SummaryFieldKey[]) =>
  rows.flatMap((row) => columns.filter((key) => row.cells[key]?.status === "ai_suggested").map((column) => ({ row, column })));
