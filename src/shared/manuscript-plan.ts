import { z } from "zod";

/**
 * Plan a section (M59). Claude lists the paragraphs of an Introduction or a Discussion in order: what each says and
 * which notes or papers it uses. In a Discussion each paragraph also says how the owner's result compares with a paper.
 * Every part is checked on the server before it is stored; the owner can only reorder, untick or delete paragraphs.
 */

/** A unit of evidence a paragraph uses: a note's ID, "abstract:<paper ID>" or "summary:<paper ID>". */
export const planUnitIdSchema = z.string().regex(/^(?:(?:abstract|summary):)?[0-9A-HJKMNP-TV-Z]{26}$/u);

export const planRelationSchema = z.enum(["consistent", "differs"]);

/** How the owner's result compares with one paper: "consistent with Jones 2020", "differs from Lee 2019, older patients". */
export const planComparisonSchema = z.object({
  paperId: z.ulid(),
  relation: planRelationSchema,
  /** Why or how, in a few words ("older patients"); may be empty. */
  detail: z.string(),
});

export const planItemSchema = z.object({
  id: z.ulid(),
  /** What the paragraph says, in a sentence. */
  says: z.string().min(1),
  unitIds: z.array(planUnitIdSchema).min(1),
  comparisons: z.array(planComparisonSchema),
  /** Unticked paragraphs stay in the plan but are skipped by Write next. */
  included: z.boolean(),
  /** The owner kept Claude's paragraph for this item. */
  written: z.boolean(),
});

export const manuscriptPlanSchema = z.object({
  id: z.ulid(),
  section: z.string(),
  items: z.array(planItemSchema),
  updatedAt: z.number().int(),
});

/** A new plan, with what the checks left out. */
export const newPlanSchema = manuscriptPlanSchema.extend({
  /** Paragraphs and comparisons left out because they used a source or a number not in the evidence. */
  dropped: z.number().int().nonnegative(),
  /** Papers left out because their AI setting does not allow it. */
  skippedPapers: z.number().int().nonnegative(),
});

const ticked = z.array(z.ulid()).max(500).default([]);

/** Plan a section from the ticked notes and papers, or from all of the project's when none is ticked. */
export const planInputSchema = z.object({
  section: z.string().trim().min(1).max(300),
  noteIds: ticked,
  paperIds: ticked,
}).strict();

/** The owner's changes: the items in their new order with their ticks. An item left out is deleted. Text never changes here. */
export const planEditSchema = z.object({
  items: z.array(z.object({ id: z.ulid(), included: z.boolean(), written: z.boolean() }).strict()).max(100),
}).strict();

/** Write next: one paragraph for one item, checked against that item's evidence only. */
export const planDraftSchema = z.object({
  instructions: z.string().trim().max(2000).optional(),
  previous: z.string().max(20_000).optional(),
}).strict();

export type ManuscriptPlan = z.infer<typeof manuscriptPlanSchema>;
export type NewPlan = z.infer<typeof newPlanSchema>;
export type PlanItem = z.infer<typeof planItemSchema>;
export type PlanComparison = z.infer<typeof planComparisonSchema>;
export type PlanInput = z.infer<typeof planInputSchema>;
export type PlanEdit = z.infer<typeof planEditSchema>;
