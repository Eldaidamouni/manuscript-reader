import { z } from "zod";
import { aiPolicySchema } from "./library";
import { summaryFieldLabels, type SummaryFieldKey } from "./projects";

/** Short column headings for the fields of a paper summary. */
export const evidenceColumns: Record<SummaryFieldKey, string> = {
  aim: "What it studies",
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
export const defaultEvidenceKeys: SummaryFieldKey[] = ["aim", "studyDesign", "sampleSize", "exposure", "outcome", "effect"];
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
  /** Removed values appear here only when the table is asked to show them. */
  cells: z.partialRecord(fieldKeySchema, z.object({
    text: z.string(), status: z.enum(["ai_suggested", "confirmed", "dismissed"]), warning: z.string().optional(),
    /** Claude's short form, shown in the cell. The cell's dialog shows the whole value. */
    brief: z.string().optional(),
    /** "abstract" when Claude read the value from the abstract only. */
    source: z.enum(["pdf", "abstract"]).optional(),
    /** Claude's value from the PDF whose quotes Reader found and which hold every number in it (M76). Not yet confirmed. */
    checked: z.boolean().optional(),
  })),
  /** Fields whose value was removed. Show removed counts them all. */
  removed: z.array(fieldKeySchema),
  /** The removed fields that Clear table emptied: blank for the next read. A value removed from its own cell is not blank. */
  cleared: z.array(fieldKeySchema),
  /** How many projects the paper is in. Its values are the paper's own, so they are shared by all of them. */
  projectCount: z.number().int(),
  /** Why Claude cannot read this paper, or null when it can. */
  blocked: z.string().nullable(),
  /** Likely cost of reading this paper, or null when the model has no known price. */
  costMicros: z.number().nullable(),
  /** How Claude has read the paper: its PDF, only its abstract, or not yet. */
  reading: z.enum(["pdf", "abstract"]).nullable(),
  /** The next read is of the abstract, because the paper has no searchable PDF. */
  readsAbstract: z.boolean(),
  hasFile: z.boolean(),
  /** Where to get the paper free, by the Papers tab's rule, or null. */
  freeCopyUrl: z.string().nullable(),
  /** The PDF is the author's accepted manuscript (M63), so its page numbers differ from the journal's. */
  acceptedManuscript: z.boolean().optional(),
  /** The paper's AI access, which attaching a PDF keeps unless the reader changes it. */
  aiPolicy: aiPolicySchema,
});
export type EvidenceRow = z.infer<typeof evidenceRowSchema>;

/** Each paper is read for every value that is not checked or removed, so a fill names papers, not columns. */
export const evidenceFillSchema = z.object({
  projectId: z.string().min(1).max(100),
  paperIds: z.array(z.ulid()).min(1).max(1000),
}).strict();

export const evidenceProgressSchema = z.object({
  /** The project whose table is being filled, or null before the first fill. */
  projectId: z.string().nullable(),
  running: z.boolean(),
  total: z.number().int(),
  done: z.number().int(),
  current: z.string().nullable(),
  failures: z.array(z.object({ paperId: z.string(), study: z.string(), error: z.string() })),
  /** Why filling ended before every paper was read. */
  stopped: z.string().nullable(),
  /** A fill reads papers; "quotes" asks Claude only for quotes its values lack (M76). */
  kind: z.enum(["read", "quotes"]).default("read"),
});
export type EvidenceProgress = z.infer<typeof evidenceProgressSchema>;

/** What Claude has read of a project's papers, and what it could read. */
export const evidenceCoverageSchema = z.object({
  total: z.number().int(),
  /** Papers with at least one value Claude found in the paper. */
  read: z.number().int(),
  /** Papers with a PDF that has searchable text. */
  withText: z.number().int(),
  /** Papers with a PDF that has no searchable text. */
  scanned: z.number().int(),
  withoutPdf: z.number().int(),
  /** Papers without a PDF that have an abstract. */
  withAbstract: z.number().int(),
  /** Papers without a PDF that are free to read, by the same rule as the Papers tab. */
  freeCopy: z.number().int(),
  /** Papers with searchable text that Claude has not read yet. */
  toRead: z.array(z.ulid()),
  /** Claude's values that state numbers the paper prints but their quotes do not hold, and their papers (M76). */
  quotes: z.object({ values: z.number().int(), paperIds: z.array(z.ulid()), costMicros: z.number().nullable() }),
});
export type EvidenceCoverage = z.infer<typeof evidenceCoverageSchema>;

/** What a bulk remove changes: unchecked values, and the papers they belong to. */
/** Find missing quotes for these papers' values (M76). */
export const evidenceQuotesSchema = z.object({ paperIds: z.array(z.ulid()).min(1).max(1000) }).strict();

export const evidenceRemoveCountSchema = z.object({ values: z.number().int(), papers: z.number().int() });
export type EvidenceRemoveCount = z.infer<typeof evidenceRemoveCountSchema>;
export const evidenceRemoveSchema = z.object({ paperIds: z.array(z.ulid()).min(1).max(1000).optional() }).strict();
export const leftOutInputSchema = z.object({ leftOut: z.boolean() }).strict();
export const leftOutPaperSchema = z.object({ paperId: z.ulid(), study: z.string(), title: z.string() });
