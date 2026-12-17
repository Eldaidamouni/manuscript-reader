import { eq, inArray } from "drizzle-orm";
import { ulid } from "ulid";
import {
  quotesChecked, summaryFieldLabels, summaryFieldsSchema,
  type PaperSummary, type SummaryFieldKey, type SummaryFields,
} from "../shared/projects";
import type { ReaderDatabase } from "./database";
import { ReaderError } from "./reader-error";
import { paperSummaries } from "./summary-schema";

type SummaryField = NonNullable<SummaryFields[SummaryFieldKey]>;

export const summaryKeys = Object.keys(summaryFieldLabels) as SummaryFieldKey[];

export function readPaperSummary(db: ReaderDatabase, paperId: string): PaperSummary {
  const row = db.select({ fields: paperSummaries.fields }).from(paperSummaries)
    .where(eq(paperSummaries.paperId, paperId)).get();
  return { paperId, fields: row ? summaryFieldsSchema.parse(row.fields) : {} };
}

/**
 * The values the reader checked, for drafting. A value read from the abstract says so,
 * so a draft never presents it as full-text evidence. The label adds no number, so the draft check is unchanged.
 */
export function readConfirmedSummary(db: ReaderDatabase, paperId: string): Partial<Record<SummaryFieldKey, string>> {
  const { fields } = readPaperSummary(db, paperId);
  const confirmed: Partial<Record<SummaryFieldKey, string>> = {};
  for (const key of summaryKeys) {
    const field = fields[key];
    if (field?.status === "confirmed" && field.text.trim()) {
      confirmed[key] = field.source === "abstract" ? `${field.text} (from the abstract only)` : field.text;
    }
  }
  return confirmed;
}

function storeFields(db: ReaderDatabase, paperId: string, fields: SummaryFields): PaperSummary {
  const now = new Date();
  db.insert(paperSummaries).values({ id: ulid(), paperId, fields, createdAt: now, updatedAt: now })
    .onConflictDoUpdate({ target: paperSummaries.paperId, set: { fields, updatedAt: now } }).run();
  return { paperId, fields };
}

/**
 * Every summary that can be read. One that cannot (written by a newer Reader, or damaged) is skipped and counted,
 * so it never stops Reader from starting. It is left as it is.
 */
export function listPaperSummaries(db: ReaderDatabase): { summaries: PaperSummary[]; skipped: number } {
  const summaries: PaperSummary[] = [];
  let skipped = 0;
  for (const { paperId, fields } of db.select({ paperId: paperSummaries.paperId, fields: paperSummaries.fields }).from(paperSummaries).all()) {
    const parsed = summaryFieldsSchema.safeParse(fields);
    if (parsed.success) summaries.push({ paperId, fields: parsed.data });
    else skipped += 1;
  }
  return { summaries, skipped };
}

export function replaceSummaryFields(db: ReaderDatabase, paperId: string, fields: SummaryFields) {
  db.update(paperSummaries).set({ fields }).where(eq(paperSummaries.paperId, paperId)).run();
}

/** A removed value, kept as it was so that Restore gives it back exactly. One removed in bulk is marked, so the next read may replace it. */
function removed(field: SummaryField, cleared = false): SummaryField {
  return {
    ...field, status: "dismissed", ...(field.status === "confirmed" ? { removedFrom: "confirmed" as const } : {}),
    ...(cleared ? { cleared: true as const } : {}),
  };
}

/** A removed value the next read replaces: Claude's suggestion, removed in bulk. */
export const readAgain = (field: SummaryField | undefined) => field?.status === "dismissed" && !!field.cleared;

export function savePaperSummary(db: ReaderDatabase, paperId: string, pageCount: number, input: SummaryFields): PaperSummary {
  return db.transaction((tx) => {
    const current = readPaperSummary(tx, paperId);
    const fields = { ...current.fields };
    for (const key of summaryKeys) {
      const field = input[key];
      if (!field) continue;
      const saved = current.fields[key];
      // Each requested status has its own rule. Anything not allowed is refused, never read as a confirmation.
      if (field.status === "empty") {
        delete fields[key];
        continue;
      }
      if (field.status === "dismissed") {
        // Remove: the saved value is kept as it is; the text sent with the request does not matter.
        if (saved?.status !== "ai_suggested" && saved?.status !== "confirmed") {
          throw new ReaderError(400, "There is no value to remove.");
        }
        fields[key] = removed(saved);
        continue;
      }
      if (field.status === "ai_suggested") {
        const unchanged = !!saved && field.text === saved.text && field.pageNumber === saved.pageNumber;
        if (saved?.status === "dismissed" && unchanged && !saved.removedFrom) {
          // Restore Claude's suggestion exactly as it was, with its quotes and warning.
          const suggestion: SummaryField = { ...saved, status: "ai_suggested" };
          delete suggestion.cleared;
          fields[key] = suggestion;
          continue;
        }
        if (saved?.status !== "ai_suggested" || !unchanged) {
          throw new ReaderError(400, "Use Suggest from paper to create AI suggestions, or confirm your edit.");
        }
        continue;
      }
      const text = field.text.trim();
      if (!text) throw new ReaderError(400, "Enter a value before confirming a summary field.");
      if (field.pageNumber !== null && field.pageNumber > pageCount) {
        throw new ReaderError(400, "A summary page reference is outside this PDF.");
      }
      // The quotes stay with the field so the reader can return to them after confirming or editing.
      // A removed value's quotes come back only with the value itself, not under a value typed in its place.
      const restoring = saved?.status === "dismissed" && text === saved.text && field.pageNumber === saved.pageNumber;
      const evidence = saved?.status !== "dismissed" || restoring ? saved?.evidence : undefined;
      // Claude's short form and where the value came from are the server's own, never taken from the request.
      // The short form describes Claude's wording, so an edit drops it; what Claude read stays true after an edit.
      const brief = saved?.brief && text === saved.text ? saved.brief : undefined;
      fields[key] = {
        text, status: "confirmed", pageNumber: field.pageNumber, ...(evidence?.length ? { evidence } : {}),
        ...(brief ? { brief } : {}), ...(saved?.source ? { source: saved.source } : {}),
      };
    }
    return storeFields(tx, paperId, fields);
  }, { behavior: "immediate" });
}

/**
 * Add the quotes Claude found for a value's numbers, with the value's new note (M76). Only a value that is still Claude's
 * unchecked suggestion, with the same text, changes: one the reader confirmed, edited or removed meanwhile stays as it is.
 */
export function addSummaryQuotes(
  db: ReaderDatabase, paperId: string,
  updates: Partial<Record<SummaryFieldKey, { text: string; evidence: NonNullable<SummaryField["evidence"]>; warning: string }>>,
): PaperSummary {
  return db.transaction((tx) => {
    const current = readPaperSummary(tx, paperId);
    const fields = { ...current.fields };
    for (const key of summaryKeys) {
      const update = updates[key];
      const field = fields[key];
      if (!update || field?.status !== "ai_suggested" || field.text !== update.text) continue;
      const next: SummaryField = { ...field, evidence: update.evidence };
      delete next.warning;
      fields[key] = { ...next, ...(update.warning ? { warning: update.warning } : {}) };
    }
    return storeFields(tx, paperId, fields);
  }, { behavior: "immediate" });
}

/**
 * Confirm these of a paper's values whose quotes Reader checked (M76), as confirming each one would: the same text, page,
 * quotes, short form and source. Values with a note, read from the abstract, or without quotes stay unchecked.
 */
export function confirmCheckedValues(db: ReaderDatabase, paperId: string, keys: SummaryFieldKey[]): PaperSummary {
  return db.transaction((tx) => {
    const current = readPaperSummary(tx, paperId);
    const fields = { ...current.fields };
    for (const key of keys) {
      const field = fields[key];
      // A value changed since the keys were chosen is left for the reader.
      if (!field || !quotesChecked(field)) continue;
      fields[key] = {
        text: field.text, status: "confirmed", pageNumber: field.pageNumber, evidence: field.evidence,
        ...(field.brief ? { brief: field.brief } : {}), ...(field.source ? { source: field.source } : {}),
      };
    }
    return storeFields(tx, paperId, fields);
  }, { behavior: "immediate" });
}

/** The unchecked values of these papers, the ones a bulk remove changes. Checked and removed values are never among them. */
function suggestionsOf(db: ReaderDatabase, paperIds: string[]) {
  if (!paperIds.length) return [];
  return db.select({ paperId: paperSummaries.paperId, fields: paperSummaries.fields }).from(paperSummaries)
    .where(inArray(paperSummaries.paperId, [...new Set(paperIds)])).all()
    .map(({ paperId, fields }) => {
      const parsed = summaryFieldsSchema.parse(fields);
      return { paperId, fields: parsed, keys: summaryKeys.filter((key) => parsed[key]?.status === "ai_suggested") };
    })
    .filter(({ keys }) => keys.length > 0);
}

const counted = (found: ReturnType<typeof suggestionsOf>) =>
  ({ values: found.reduce((sum, { keys }) => sum + keys.length, 0), papers: found.length });

/** How many values a bulk remove of these papers would change. The dialog shows this before anything is removed. */
export function countSuggestions(db: ReaderDatabase, paperIds: string[]) {
  return counted(suggestionsOf(db, paperIds));
}

/** Remove every unchecked value of these papers. It only updates saved summaries: a paper without one gets none. */
export function dismissSuggestions(db: ReaderDatabase, paperIds: string[]) {
  return db.transaction((tx) => {
    const found = suggestionsOf(tx, paperIds);
    const now = new Date();
    for (const { paperId, fields, keys } of found) {
      const next = { ...fields };
      for (const key of keys) next[key] = removed(fields[key]!, true);
      tx.update(paperSummaries).set({ fields: next, updatedAt: now }).where(eq(paperSummaries.paperId, paperId)).run();
    }
    return counted(found);
  }, { behavior: "immediate" });
}

/**
 * Replace earlier suggestions for the requested fields. Confirmed values and values removed from their own cell never change;
 * a value removed in bulk is replaced by a new suggestion, and kept when Claude gives none.
 */
export function saveSummarySuggestions(
  db: ReaderDatabase, paperId: string, suggested: SummaryFields, requested: SummaryFieldKey[],
): PaperSummary {
  return db.transaction((tx) => {
    const current = readPaperSummary(tx, paperId);
    const fields = { ...current.fields };
    for (const key of requested) {
      if (readAgain(fields[key])) {
        if (suggested[key]?.status === "ai_suggested") fields[key] = suggested[key];
        continue;
      }
      // Checked and removed values never change.
      if (fields[key]?.status === "confirmed" || fields[key]?.status === "dismissed") continue;
      if (suggested[key]?.status === "ai_suggested") fields[key] = suggested[key];
      // Suggestions from earlier versions have no quotes to support them.
      else if (!fields[key]?.evidence) delete fields[key];
    }
    return storeFields(tx, paperId, fields);
  }, { behavior: "immediate" });
}
