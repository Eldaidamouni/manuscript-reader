import { z } from "zod";
import { summaryFieldLabels, type SummaryFieldKey } from "./projects";

/** Short column headings for the fields of a paper summary. */
export const evidenceColumns: Record<SummaryFieldKey, string> = {
  studyDesign: "Design",
  cohort: "Data source",
  sampleSize: "Sample size",
  population: "Population",
  exposure: "Exposure",
  comparator: "Comparator",
  outcome: "Outcome",
  followUp: "Follow-up",
  effect: "Main result",
  adjustment: "Adjustment",
  competingRisks: "Competing risks",
  missingData: "Missing data",
  limitations: "Limitations",
  relevance: "Relevance",
};
export const evidenceKeys = Object.keys(summaryFieldLabels) as SummaryFieldKey[];
export const defaultEvidenceKeys: SummaryFieldKey[] = ["studyDesign", "sampleSize", "exposure", "outcome", "effect"];
/** Relevance is the reader's own judgment, so Claude never fills it. */
export const isFillable = (key: SummaryFieldKey) => key !== "relevance";

export const evidenceSorts = { newest: "Newest first", oldest: "Oldest first", author: "First author" };
export const evidenceSortSchema = z.enum(Object.keys(evidenceSorts) as (keyof typeof evidenceSorts)[]);
export type EvidenceSort = z.infer<typeof evidenceSortSchema>;
const fieldKeySchema = z.enum(evidenceKeys);

export const evidenceRowSchema = z.object({
  paperId: z.ulid(),
  study: z.string(),
  title: z.string(),
  journal: z.string().nullable(),
  year: z.number().int().nullable(),
  doi: z.string().nullable(),
  cells: z.partialRecord(fieldKeySchema, z.object({
    text: z.string(), status: z.enum(["ai_suggested", "confirmed"]), warning: z.string().optional(),
  })),
  /** Why Claude cannot read this paper, or null when it can. */
  blocked: z.string().nullable(),
  /** Likely cost of reading this paper, or null when the model has no known price. */
  costMicros: z.number().nullable(),
});
export type EvidenceRow = z.infer<typeof evidenceRowSchema>;

export const evidenceFillSchema = z.object({
  paperIds: z.array(z.ulid()).min(1).max(1000),
  fields: z.array(fieldKeySchema).min(1),
}).strict();

export const evidenceProgressSchema = z.object({
  running: z.boolean(),
  total: z.number().int(),
  done: z.number().int(),
  current: z.string().nullable(),
  failures: z.array(z.object({ paperId: z.string(), study: z.string(), error: z.string() })),
  /** Why filling ended before every paper was read. */
  stopped: z.string().nullable(),
});
export type EvidenceProgress = z.infer<typeof evidenceProgressSchema>;
