import { z } from "zod";
import { noteSchema, paperSchema } from "./library";

export const summaryFieldLabels = {
  studyDesign: "Study design",
  cohort: "Data source or cohort",
  sampleSize: "Sample size",
  population: "Population and setting",
  exposure: "Exposure or biomarker",
  comparator: "Comparator",
  outcome: "Outcome definition",
  followUp: "Follow-up",
  effect: "Effect measure, estimate, and interval",
  adjustment: "Model and adjustment set",
  competingRisks: "Competing-risk handling",
  missingData: "Missing-data handling",
  limitations: "Main limitations",
  relevance: "Relevance to my work",
} as const;

export const summaryEvidenceSchema = z.object({ quote: z.string().max(5_000), pageNumber: z.number().int().positive() });

export const summaryFieldSchema = z.object({
  text: z.string().max(20_000),
  status: z.enum(["empty", "ai_suggested", "confirmed"]),
  pageNumber: z.number().int().positive().nullable(),
  /** Passages found on the cited pages. Only the server writes them. */
  evidence: z.array(summaryEvidenceSchema).max(10).optional(),
  /** What to check before confirming a suggestion. */
  warning: z.string().max(1_000).optional(),
});

/** What can be wrong with a number in a suggestion, the most serious first. */
export const numberProblems = {
  absent: "Not found anywhere in the paper",
  unsigned: "In the paper, but without a minus sign",
  spaced: "Printed with a gap inside, so compare with the page",
  unquoted: "In the paper, but not in the quotes below",
};

/** A short label for the table, so a number that is missing stands out from a quote that is incomplete. */
export function suggestionLabel(warning: string | undefined) {
  if (!warning) return "Not confirmed";
  if (warning.includes(numberProblems.absent)) return "Number not found";
  if (warning.includes(numberProblems.unsigned)) return "Check the minus sign";
  if (warning.includes(numberProblems.spaced) || warning.includes(numberProblems.unquoted)) return "Not confirmed, quotes incomplete";
  return "Check the paper";
}

export type SummaryFieldKey = keyof typeof summaryFieldLabels;
export const summaryFieldsSchema = z.partialRecord(z.enum(Object.keys(summaryFieldLabels) as SummaryFieldKey[]), summaryFieldSchema);
export const paperSummarySchema = z.object({ paperId: z.ulid(), fields: summaryFieldsSchema });
export const paperSummaryUpdateSchema = paperSummarySchema.omit({ paperId: true }).strict();

export const cslStyleSchema = z.enum(["ama", "vancouver"]);
const projectFields = {
  name: z.string().trim().min(1).max(300),
  targetJournal: z.string().trim().max(300).nullable(),
  cslStyle: cslStyleSchema,
};
export const projectInputSchema = z.object({
  ...projectFields,
  targetJournal: projectFields.targetJournal.default(null),
  cslStyle: cslStyleSchema.default("ama"),
}).strict();
export const projectSchema = projectInputSchema.extend({ id: z.ulid(), paperCount: z.number().int().nonnegative().optional() });
export const projectUpdateSchema = z.object(projectFields).partial().strict();

export const draftIssueSchema = z.object({
  code: z.enum(["unknown-citekey", "missing-citation", "unsupported-number", "unknown-note", "missing-note", "close-wording", "secondary-citation"]),
  text: z.string(),
  message: z.string(),
});

export const outlineNodeSchema = z.object({
  id: z.ulid(), parentId: z.ulid().nullable(),
  title: z.string(), position: z.number().int().nonnegative(),
  draftMd: z.string(), draftInstructions: z.string().nullable(), issues: z.array(draftIssueSchema), noteIds: z.array(z.ulid()),
  version: z.number().int().nonnegative(),
});
export const outlineInputSchema = z.object({
  parentId: z.ulid().nullable().default(null),
  title: z.string().trim().min(1).max(300),
}).strict();
export const outlineUpdateSchema = z.object({
  title: z.string().trim().min(1).max(300).optional(),
  position: z.number().int().nonnegative().optional(),
  draftMd: z.string().max(200_000).optional(),
}).strict();
export const projectPapersInputSchema = z.object({ paperIds: z.array(z.ulid()).max(2_000) }).strict();
export const outlineNotesInputSchema = z.object({ noteIds: z.array(z.ulid()).max(1_000) }).strict();
export const draftInstructionsLimit = 2000;
export const draftRequestSchema = z.object({
  confirmReplace: z.boolean().default(false),
  expectedVersion: z.number().int().nonnegative().optional(),
  // The author's instructions for a new draft, or feedback on the current one when revising.
  instructions: z.string().trim().max(draftInstructionsLimit).optional(),
  revise: z.boolean().default(false),
}).strict().refine(({ revise, instructions }) => !revise || !!instructions, { message: 'Say what to change before revising.' });
export const placementSchema = z.object({ noteId: z.ulid(), nodeId: z.ulid() });
export const projectDetailsSchema = projectSchema.extend({
  papers: z.array(paperSchema), notes: z.array(noteSchema), nodes: z.array(outlineNodeSchema),
});
export const draftVersionSchema = z.object({
  version: z.number().int().nonnegative(), draftMd: z.string(), instructions: z.string().nullable(), createdAt: z.string(),
});
export const projectAnswerSchema = z.object({
  id: z.ulid(), question: z.string(), text: z.string(), issues: z.array(draftIssueSchema), createdAt: z.string(),
});
export const projectQuestionSchema = z.object({ question: z.string().trim().min(1).max(10_000) }).strict();
export const projectExportSchema = z.object({
  id: z.ulid(),
  files: z.array(z.enum(["draft.md", "references.bib", "draft.docx"])),
  warning: z.string().nullable(),
});

export type PaperSummary = z.infer<typeof paperSummarySchema>;
export type SummaryFields = z.infer<typeof summaryFieldsSchema>;
export type Project = z.infer<typeof projectSchema>;
export type ProjectDetails = z.infer<typeof projectDetailsSchema>;
export type OutlineNode = z.infer<typeof outlineNodeSchema>;
export type DraftIssue = z.infer<typeof draftIssueSchema>;
export type ProjectExport = z.infer<typeof projectExportSchema>;
