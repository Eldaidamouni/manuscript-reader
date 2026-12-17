import { z } from "zod";
import { noteSchema, paperSchema } from "./library";

export const summaryFieldLabels = {
  aim: "What it studies",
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

/** The longest short form a table cell shows. */
export const summaryBriefLimit = 160;

/** A quote and its page. A null page is the abstract, for a value read from the abstract. */
export const summaryEvidenceSchema = z.object({ quote: z.string().max(5_000), pageNumber: z.number().int().positive().nullable() });

/** The keys an abstract can answer. A paper without page text is read from its abstract for these only. */
export const abstractKeys = ["aim", "studyDesign", "cohort", "sampleSize", "population", "exposure", "outcome", "followUp", "effect"] as const;

export const summaryFieldSchema = z.object({
  text: z.string().max(20_000),
  /** "dismissed" is a removed value: hidden from the table, exports and new suggestions, and kept so it can be restored. */
  status: z.enum(["empty", "ai_suggested", "confirmed", "dismissed"]),
  pageNumber: z.number().int().positive().nullable(),
  /** Passages found on the cited pages. Only the server writes them. */
  evidence: z.array(summaryEvidenceSchema).max(20).optional(),
  /** What to check before confirming a suggestion. */
  warning: z.string().max(1_000).optional(),
  /** A removed value that the reader had checked, so Restore gives it back checked. Only the server writes it. */
  removedFrom: z.literal("confirmed").optional(),
  /**
   * A suggestion removed in bulk, by Clear table or Remove Claude's unchecked values (0.2.2). Its cell is blank for the next
   * read, which replaces it. A suggestion removed from its own cell has no mark and is never read again. Only the server writes it.
   */
  cleared: z.literal(true).optional(),
  /** Claude's short form of the value, for a table cell. Every number in it is in the value. Only the server writes it. */
  brief: z.string().max(summaryBriefLimit).optional(),
  /** What Claude read for the value: the PDF, or only the abstract. Only the server writes it. */
  source: z.enum(["pdf", "abstract"]).optional(),
});

/** What can be wrong with a number in a suggestion, the most serious first. */
export const numberProblems = {
  absent: "Not found anywhere in the paper",
  unsigned: "In the paper, but without a minus sign",
  spaced: "Printed with a gap inside, so compare with the page",
  /** Written once per page, after the page: "0.85 is on p.6, not in these quotes." */
  unquoted: "not in these quotes",
};
/** The same problems for a value read from the abstract, where Reader looked only in the abstract. */
export const abstractNumberProblems = {
  absent: "Not found anywhere in the abstract",
  unsigned: "In the abstract, but without a minus sign",
  spaced: numberProblems.spaced,
};
/**
 * The value written when an abstract does not mention a field. It is not "Not reported": the full paper may report it.
 * A later read of the PDF replaces it.
 */
export const notInAbstract = "Not in the abstract";
/** The last sentence of every note on a value read from the abstract. */
export const abstractNote = "From the abstract only. Check against the full paper.";
/** The wording before notes named the page. A removed value keeps it until it is restored and checked again. */
const olderUnquoted = "In the paper, but not in the quotes below";

const joinNumbers = (numbers: string[]) =>
  numbers.length === 1 ? numbers[0] : `${numbers.slice(0, -1).join(", ")} and ${numbers.at(-1)}`;

/** One sentence for numbers in the abstract but missing from the quotes. It names no page, so it is not a link. */
export const abstractPointer = (numbers: string[]) =>
  `${joinNumbers(numbers)} ${numbers.length === 1 ? "is" : "are"} in the abstract, ${numberProblems.unquoted}.`;

/** One sentence for numbers printed on a page but missing from the quotes. */
export const numberPointer = (numbers: string[], pageNumber: number) =>
  `${joinNumbers(numbers)} ${numbers.length === 1 ? "is" : "are"} on p.${pageNumber}, ${numberProblems.unquoted}.`;

const pointerPattern = /(?<=^|\. )(\S+(?:, \S+)*(?: and \S+)?) (?:is|are) on (p\.(\d{1,5})), not in these quotes\./gu;

/** The page pointers in a note, with the position of each "p.N", so the page can show it as a link. */
export function numberPointers(warning: string | undefined) {
  return [...(warning ?? "").matchAll(pointerPattern)].map((match) => {
    const start = match.index + match[0].lastIndexOf(match[2]);
    return { numbers: match[1].split(/, | and /u), pageNumber: Number(match[3]), start, end: start + match[2].length };
  });
}

/**
 * Claude's value read from the PDF, with quotes that Reader found on their pages and that hold every number it states (M76).
 * The quotes are checked; whether Claude read them right is still the reader's to confirm.
 */
export const quotesChecked = (field: z.infer<typeof summaryFieldSchema> | undefined) =>
  field?.status === "ai_suggested" && !field.warning && field.source !== "abstract" && !!field.evidence?.length;

/** A short label for the table, so a number that is missing stands out from a quote that is incomplete. */
export function suggestionLabel(warning: string | undefined) {
  if (!warning) return "Not confirmed";
  if (warning.includes(numberProblems.absent) || warning.includes(abstractNumberProblems.absent)) return "Number not found";
  if (warning.includes(numberProblems.unsigned) || warning.includes(abstractNumberProblems.unsigned)) return "Check the minus sign";
  if ([numberProblems.spaced, numberProblems.unquoted, olderUnquoted].some((problem) => warning.includes(problem))) return "Not confirmed, quotes incomplete";
  if (warning.includes(abstractNote)) return "From the abstract";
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
export const projectPapersInputSchema = z.object({
  paperIds: z.array(z.ulid()).max(2_000),
  /** Remove papers even when Write cites them. Without it, Reader answers 409 with the counts and changes nothing. */
  confirm: z.boolean().optional(),
}).strict();
/** A cited paper the owner is about to remove from a project, and how many places in Write cite it. */
export const citedPaperSchema = z.object({ paperId: z.ulid(), citedCount: z.number().int().positive() });
export const citedPapersAnswerSchema = z.object({ error: z.string(), cited: z.array(citedPaperSchema) });
export const citekeysInputSchema = z.object({ paperIds: z.array(z.ulid()).min(1).max(100) }).strict();
export const citekeysAnswerSchema = z.object({ citekeys: z.array(z.object({ paperId: z.ulid(), citekey: z.string() })) });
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

/** A check on the one-page manuscript (M53). It points at its sentence by offsets into the stored text. */
export const manuscriptIssueSchema = z.object({
  code: z.enum([
    "missing-citation", "not-in-project", "unsupported-number", "not-in-your-results", "close-wording", "secondary-citation",
    "unknown-citekey", "changed-number", "changed-citation", "unlinked-reference",
  ]),
  text: z.string(),
  message: z.string(),
  start: z.number().int().nonnegative(),
  end: z.number().int().nonnegative(),
  /** SHA-256 of the check and its sentence: "I checked this" stores only this. */
  hash: z.string().regex(/^[a-f0-9]{64}$/u),
  /** SHA-256 of the sentence alone: "This is about my study" stores only this. */
  sentenceHash: z.string().regex(/^[a-f0-9]{64}$/u),
  section: z.string().nullable(),
  /**
   * How the sentence is read in a section about other papers: "papers" needs a citation, "study" is about the author's
   * own study (M56). Null in the author's own sections (Abstract, Methods, Results, Conclusion), where there is no choice.
   */
  about: z.enum(["papers", "study"]).nullable(),
  dismissed: z.boolean(),
  /** For a sentence Claude left uncited: the papers it drafted from, offered as "Cite Author Year". Never inserted by itself. */
  suggestedKeys: z.array(z.string()).optional(),
});
/**
 * A sentence in a section about other papers that is read as about the author's study, or whose reading the author
 * chose (M56). Its place and hash only, never its text.
 */
export const studySentenceSchema = z.object({
  start: z.number().int().nonnegative(),
  end: z.number().int().nonnegative(),
  sentenceHash: z.string().regex(/^[a-f0-9]{64}$/u),
  about: z.enum(["papers", "study"]),
  /** What the author chose for this sentence, or null when Reader's own reading stands. */
  override: z.enum(["own", "literature"]).nullable(),
});
export const manuscriptLimit = 2_000_000;
export const manuscriptSnapshotReasons = ["before-keep", "before-replace", "before-upload"] as const;
export const manuscriptReasonSchema = z.enum(["migrated", "autosave", "before-restore", ...manuscriptSnapshotReasons]);
export const manuscriptSchema = z.object({
  markdown: z.string(),
  version: z.number().int().nonnegative(),
  issues: z.array(manuscriptIssueSchema),
  studySentences: z.array(studySentenceSchema),
  ownTextAi: z.boolean(),
});
export const manuscriptSaveSchema = z.object({
  markdown: z.string().max(manuscriptLimit),
  expectedVersion: z.number().int().nonnegative(),
  /** Keep a copy of the current text first, as Keep, Replace and upload do. */
  snapshot: z.enum(manuscriptSnapshotReasons).optional(),
}).strict();
export const manuscriptRestoreSchema = z.object({ versionId: z.ulid(), expectedVersion: z.number().int().nonnegative() }).strict();
export const manuscriptCheckKindSchema = z.enum(["checked", "own", "literature"]);
export const manuscriptCheckSchema = z.object({ kind: manuscriptCheckKindSchema }).strict();
export const manuscriptVersionSummarySchema = z.object({
  id: z.ulid(), version: z.number().int().nonnegative(), reason: manuscriptReasonSchema, createdAt: z.string(), characters: z.number().int().nonnegative(),
});
export const manuscriptVersionSchema = manuscriptVersionSummarySchema.extend({ markdown: z.string() });

export type ManuscriptIssue = z.infer<typeof manuscriptIssueSchema>;
export type Manuscript = z.infer<typeof manuscriptSchema>;
export type StudySentence = z.infer<typeof studySentenceSchema>;
export type ManuscriptReason = z.infer<typeof manuscriptReasonSchema>;
export type ManuscriptCheckKind = z.infer<typeof manuscriptCheckKindSchema>;
export type PaperSummary = z.infer<typeof paperSummarySchema>;
export type SummaryFields = z.infer<typeof summaryFieldsSchema>;
export type Project = z.infer<typeof projectSchema>;
export type ProjectDetails = z.infer<typeof projectDetailsSchema>;
export type OutlineNode = z.infer<typeof outlineNodeSchema>;
export type DraftIssue = z.infer<typeof draftIssueSchema>;
export type ProjectExport = z.infer<typeof projectExportSchema>;

/**
 * Whether Claude may read the author's own Methods and Results in this project (M58). The same contract as M57's
 * consent route: allowed only for the AI provider in use when the author said yes.
 */
export const ownTextConsentSchema = z.object({
  allowed: z.boolean(),
  /** The AI provider in use now, or null when none is set up. */
  provider: z.string().nullable(),
  /** When the author last answered, yes or no; null until then, so the question is asked once. */
  answeredAt: z.string().nullable(),
});
export const ownTextConsentInputSchema = z.object({ allow: z.boolean() }).strict();
export type OwnTextConsent = z.infer<typeof ownTextConsentSchema>;
