import { z } from "zod";
import { summaryFieldLabels, type SummaryFieldKey } from "./projects";

/**
 * Review (M78): a literature review of a project's papers. Claude plans themes, writes each from the table and the
 * papers' full text, reads it again as a sceptical peer reviewer, and sums it up. Reader checks every sentence and
 * shows what fails; nothing is dropped.
 *
 * A sentence's text cites papers with tokens `[@<paperId>]`. Its n-th token belongs to its n-th cite.
 */

export const reviewStrengths = { consistent: "Consistent", mixed: "Mixed", limited: "Limited" } as const;
export const reviewStrengthSchema = z.enum(["consistent", "mixed", "limited"]);

export const reviewIssueCodes = ["unknown-paper", "no-quote", "quote-not-found", "number-not-found", "uncited-number", "causal-wording"] as const;
export const reviewIssueSchema = z.object({ code: z.enum(reviewIssueCodes), message: z.string() });
export type ReviewIssue = z.infer<typeof reviewIssueSchema>;

/** A quote as Reader found it: on a page, in the abstract (page null, found true), or nowhere (found false). */
export const reviewQuoteSchema = z.object({ text: z.string(), pageNumber: z.number().int().positive().nullable(), found: z.boolean() });
export type ReviewQuote = z.infer<typeof reviewQuoteSchema>;

export const reviewCiteSchema = z.object({ paperId: z.string(), quotes: z.array(reviewQuoteSchema) });
export type ReviewCite = z.infer<typeof reviewCiteSchema>;

export const reviewSentenceSchema = z.object({
  id: z.string(),
  /** With `[@<paperId>]` tokens, one per cite, in order. */
  text: z.string(),
  cites: z.array(reviewCiteSchema),
  /** Reader's checks that failed. */
  issues: z.array(reviewIssueSchema),
  /** What the second reading could not resolve. */
  concerns: z.array(z.string()),
});
export type ReviewSentence = z.infer<typeof reviewSentenceSchema>;

export const reviewReads = { whole: "Read in full", cut: "Shortened", values: "Table values only" } as const;
export const reviewReadSchema = z.enum(["whole", "cut", "values"]);

export const reviewSectionSchema = z.object({
  id: z.string(),
  title: z.string(),
  /** The part of the review question this theme answers. */
  focus: z.string(),
  strength: reviewStrengthSchema,
  strengthReason: z.string(),
  paragraphs: z.array(z.array(reviewSentenceSchema)),
  /** False when the second reading failed and the draft is shown as written. */
  secondReading: z.boolean(),
  /** How much of each paper this theme was written from: its whole text, a shortened text, or its table values only. */
  sources: z.array(z.object({ paperId: z.string(), read: reviewReadSchema })).default([]),
});
export type ReviewSection = z.infer<typeof reviewSectionSchema>;

export const storedReviewSchema = z.object({
  /** The question the review answers, so the page can say when the question has changed since. */
  question: z.string().default(""),
  bottomLine: z.array(reviewSentenceSchema),
  sections: z.array(reviewSectionSchema),
  gaps: z.array(reviewSentenceSchema),
});
export type StoredReview = z.infer<typeof storedReviewSchema>;

export const reviewSteps = { plan: "Planning themes", write: "Writing", review: "Second reading", summary: "Summing up", check: "Checking every quote and number" } as const;
export const reviewStepSchema = z.enum(["plan", "write", "review", "summary", "check"]);

export const reviewProgressSchema = z.object({
  running: z.boolean(),
  step: reviewStepSchema.nullable(),
  /** Calls finished out of all calls: 1 plan, 2 per theme, 1 summary. Total is 0 until the plan is back. */
  done: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
  /** The theme being written or read again. */
  current: z.string().nullable(),
  /** Why the last run stopped without a new review. The previous review is kept. */
  error: z.string().nullable(),
});
export type ReviewProgress = z.infer<typeof reviewProgressSchema>;

const fieldKeySchema = z.enum(Object.keys(summaryFieldLabels) as [SummaryFieldKey, ...SummaryFieldKey[]]);
const studySchema = z.object({ paperId: z.string(), study: z.string() });

export const reviewViewSchema = z.object({
  question: z.string(),
  review: z.object({
    createdAt: z.string(),
    /** The table changed since the review was written. */
    stale: z.boolean(),
    /** The question this review answers; the current question may have changed since. */
    question: z.string(),
    model: z.string(),
    papers: z.number().int().nonnegative(),
    bottomLine: z.array(reviewSentenceSchema),
    sections: z.array(reviewSectionSchema),
    gaps: z.array(reviewSentenceSchema),
  }).nullable(),
  /** Study labels for every paper a token may name, removed papers included. */
  studies: z.record(z.string(), z.string()),
  /** What Write review would do now. */
  write: z.object({
    papers: z.number().int().nonnegative(),
    skipped: z.array(studySchema.extend({ reason: z.string() })),
    blocked: z.string().nullable(),
    /** An upper bound, in millionths of a dollar. */
    costMicros: z.number().nullable(),
  }),
  progress: reviewProgressSchema,
  /** Columns whose value is "Not reported", with the papers that say so. Counted by Reader. */
  reportingGaps: z.array(z.object({ key: fieldKeySchema, papers: z.array(studySchema) })),
});
export type ReviewView = z.infer<typeof reviewViewSchema>;

export const reviewQuestionSchema = z.object({ question: z.string().trim().max(2_000) });

/** A sentence's text in parts: plain text and the cite each token stands for. */
export function sentenceParts(sentence: Pick<ReviewSentence, "text" | "cites">) {
  const parts: ({ text: string } | { cite: ReviewCite; index: number })[] = [];
  let index = 0;
  let last = 0;
  for (const match of sentence.text.matchAll(/\[@([0-9A-Za-z]+)\]/gu)) {
    if (match.index > last) parts.push({ text: sentence.text.slice(last, match.index) });
    const cite = sentence.cites[index];
    if (cite) parts.push({ cite, index });
    index += 1;
    last = match.index + match[0].length;
  }
  if (last < sentence.text.length) parts.push({ text: sentence.text.slice(last) });
  return parts;
}
