import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import {
  summaryFieldLabels, summaryFieldsSchema,
  type PaperSummary, type SummaryFieldKey, type SummaryFields,
} from "../shared/projects";
import type { ReaderDatabase } from "./database";
import { ReaderError } from "./reader-error";
import { paperSummaries } from "./summary-schema";

export const summaryKeys = Object.keys(summaryFieldLabels) as SummaryFieldKey[];

export function readPaperSummary(db: ReaderDatabase, paperId: string): PaperSummary {
  const row = db.select({ fields: paperSummaries.fields }).from(paperSummaries)
    .where(eq(paperSummaries.paperId, paperId)).get();
  return { paperId, fields: row ? summaryFieldsSchema.parse(row.fields) : {} };
}

export function readConfirmedSummary(db: ReaderDatabase, paperId: string): Partial<Record<SummaryFieldKey, string>> {
  const { fields } = readPaperSummary(db, paperId);
  const confirmed: Partial<Record<SummaryFieldKey, string>> = {};
  for (const key of summaryKeys) {
    const field = fields[key];
    if (field?.status === "confirmed" && field.text.trim()) confirmed[key] = field.text;
  }
  return confirmed;
}

function storeFields(db: ReaderDatabase, paperId: string, fields: SummaryFields): PaperSummary {
  const now = new Date();
  db.insert(paperSummaries).values({ id: ulid(), paperId, fields, createdAt: now, updatedAt: now })
    .onConflictDoUpdate({ target: paperSummaries.paperId, set: { fields, updatedAt: now } }).run();
  return { paperId, fields };
}

export function listPaperSummaries(db: ReaderDatabase): PaperSummary[] {
  return db.select({ paperId: paperSummaries.paperId, fields: paperSummaries.fields }).from(paperSummaries).all()
    .map(({ paperId, fields }) => ({ paperId, fields: summaryFieldsSchema.parse(fields) }));
}

export function replaceSummaryFields(db: ReaderDatabase, paperId: string, fields: SummaryFields) {
  db.update(paperSummaries).set({ fields }).where(eq(paperSummaries.paperId, paperId)).run();
}

export function savePaperSummary(db: ReaderDatabase, paperId: string, pageCount: number, input: SummaryFields): PaperSummary {
  return db.transaction((tx) => {
    const current = readPaperSummary(tx, paperId);
    const fields = { ...current.fields };
    for (const key of summaryKeys) {
      const field = input[key];
      if (!field) continue;
      if (field.status === "empty") {
        delete fields[key];
        continue;
      }
      if (field.status === "ai_suggested") {
        const saved = current.fields[key];
        if (saved?.status !== "ai_suggested" || field.text !== saved.text || field.pageNumber !== saved.pageNumber) {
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
      const evidence = current.fields[key]?.evidence;
      fields[key] = { text, status: "confirmed", pageNumber: field.pageNumber, ...(evidence?.length ? { evidence } : {}) };
    }
    return storeFields(tx, paperId, fields);
  }, { behavior: "immediate" });
}

/** Replace earlier suggestions for the requested fields. Confirmed fields never change. */
export function saveSummarySuggestions(
  db: ReaderDatabase, paperId: string, suggested: SummaryFields, requested: SummaryFieldKey[],
  onlyBlank = false,
): PaperSummary {
  return db.transaction((tx) => {
    const current = readPaperSummary(tx, paperId);
    const fields = { ...current.fields };
    for (const key of requested) {
      if (fields[key]?.status === "confirmed" || (onlyBlank && fields[key]?.text.trim())) continue;
      if (suggested[key]?.status === "ai_suggested") fields[key] = suggested[key];
      // Suggestions from earlier versions have no quotes to support them.
      else if (!fields[key]?.evidence) delete fields[key];
    }
    return storeFields(tx, paperId, fields);
  }, { behavior: "immediate" });
}
