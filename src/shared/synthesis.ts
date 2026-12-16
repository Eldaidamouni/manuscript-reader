import { z } from "zod";
import { summaryFieldLabels, type SummaryFieldKey } from "./projects";

const fieldKeySchema = z.enum(Object.keys(summaryFieldLabels) as SummaryFieldKey[]);

/** The values that make up a paper's one line: what it studies, its data source and size, and its main result. */
export const capsuleKeys = ["aim", "cohort", "sampleSize", "effect"] as const satisfies readonly SummaryFieldKey[];

const paperRefSchema = z.object({ paperId: z.ulid(), study: z.string() });

/** One paper in one line, built by Reader from the table, with no AI. */
export const capsuleSchema = paperRefSchema.extend({
  /** Claude's short form where there is one, else the value. */
  parts: z.array(z.object({ key: fieldKeySchema, text: z.string() })),
  /** The paper has values in the table, in any column. */
  read: z.boolean(),
  /** Every value in the line is checked. */
  checked: z.boolean(),
  /** A value in the line was read from the abstract only. */
  abstractOnly: z.boolean(),
});
export type Capsule = z.infer<typeof capsuleSchema>;

export const synthesisCiteSchema = z.object({ paperId: z.ulid(), field: fieldKeySchema, study: z.string() });

export const synthesisItemSchema = z.object({
  id: z.ulid(),
  text: z.string(),
  /** A possible reason for a difference, or null. */
  reason: z.string().nullable(),
  cites: z.array(synthesisCiteSchema),
  /** Every value the statement cites is checked now. */
  checked: z.boolean(),
  /** A value it cites was read from the abstract only. */
  abstractOnly: z.boolean(),
});
export type SynthesisItem = z.infer<typeof synthesisItemSchema>;

export const synthesisViewSchema = z.object({
  capsules: z.array(capsuleSchema),
  /** Columns whose value is "Not reported", with the papers that say so. Counted by Reader. */
  gaps: z.array(z.object({ key: fieldKeySchema, papers: z.array(paperRefSchema) })),
  /** The latest comparison, or null. */
  comparison: z.object({
    overview: z.string().nullable(),
    agree: z.array(synthesisItemSchema),
    differ: z.array(synthesisItemSchema),
    /** How many papers it was built from, and their values: checked, unchecked, and read from the abstract only. */
    papers: z.number().int(),
    counts: z.object({ checked: z.number().int(), unchecked: z.number().int(), abstract: z.number().int() }),
    /** Statements Reader left out because it could not check them against the table. */
    dropped: z.number().int(),
    /** The table has changed since the comparison. */
    stale: z.boolean(),
    createdAt: z.string(),
  }).nullable(),
  /** What Compare papers would do now. */
  compare: z.object({
    /** Papers whose values would be sent. */
    papers: z.number().int(),
    /** Papers whose AI access does not allow it, with the reason. */
    skipped: z.array(paperRefSchema.extend({ reason: z.string() })),
    /** Why Compare cannot run now, or null. */
    blocked: z.string().nullable(),
    /** Likely cost, or null when the model has no known price. */
    costMicros: z.number().nullable(),
  }),
});
export type SynthesisView = z.infer<typeof synthesisViewSchema>;

/** A comparison as saved: only statements Reader checked, each with the values it cites. */
const storedItemSchema = z.object({
  id: z.ulid(), text: z.string(), reason: z.string().nullable(),
  cites: z.array(z.object({ paperId: z.ulid(), field: fieldKeySchema })),
});
export const storedSynthesisSchema = z.object({
  overview: z.string().nullable(),
  agree: z.array(storedItemSchema),
  differ: z.array(storedItemSchema),
  counts: z.object({ checked: z.number().int(), unchecked: z.number().int(), abstract: z.number().int() }),
  dropped: z.number().int(),
});
export type StoredSynthesis = z.infer<typeof storedSynthesisSchema>;
