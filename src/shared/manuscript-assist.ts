import { z } from "zod";
import { manuscriptIssueSchema } from "./projects";

/** What the owner can tell Claude about a draft or a revision ("shorter", "lead with the risk"). */
export const assistInstructionsLimit = 2000;
const instructions = z.string().trim().max(assistInstructionsLimit).optional();
const ticked = z.array(z.ulid()).max(500).default([]);

/** Draft a paragraph for a section from ticked notes and papers (M57). Nothing is stored. */
export const assistDraftSchema = z.object({
  section: z.string().trim().max(300).nullable(),
  noteIds: ticked,
  paperIds: ticked,
  instructions,
  /** Claude's earlier paragraph, when the owner asks to try again. */
  previous: z.string().max(20_000).optional(),
}).strict();

/** Revise a selection of the saved page. The server finds the selection in the saved text, never trusting a section name. */
export const assistReviseSchema = z.object({
  from: z.number().int().nonnegative(),
  selection: z.string().min(1).max(20_000),
  noteIds: ticked,
  instructions,
  previous: z.string().max(20_000).optional(),
}).strict();

/** "draft": a new paragraph. "evidence": a revision checked against the cited papers. "reword": wording only. "answer": an Ask AI answer. */
export const assistModeSchema = z.enum(["draft", "evidence", "reword", "answer"]);

/** Claude's proposal: text and checks only. It enters the page only when the owner presses Keep or Replace. */
export const assistProposalSchema = z.object({
  mode: assistModeSchema,
  text: z.string(),
  issues: z.array(manuscriptIssueSchema),
  /** The papers whose evidence was sent, so the page can label "Cite Author Year". */
  sources: z.array(z.object({ citekey: z.string(), authors: z.array(z.string()), year: z.number().int().nullable() })),
});

/** The answer that asks the owner's permission before their Methods and Results are sent to Claude. */
export const ownTextConsentCode = "own-text-consent";

// One consent contract for every screen that asks (M57, M58): the route and its shape live with the project's schemas.
export { ownTextConsentInputSchema, ownTextConsentSchema, type OwnTextConsent } from "./projects";

/** A project a paper belongs to, with the headings of its manuscript, for "Draft a paragraph from this note?". */
export const paperProjectSchema = z.object({ id: z.ulid(), name: z.string(), sections: z.array(z.string()) });

export type AssistDraft = z.infer<typeof assistDraftSchema>;
export type AssistRevise = z.infer<typeof assistReviseSchema>;
export type AssistProposal = z.infer<typeof assistProposalSchema>;
export type AssistMode = z.infer<typeof assistModeSchema>;
export type PaperProject = z.infer<typeof paperProjectSchema>;
