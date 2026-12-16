import { z } from "zod";

/** A cited sentence of the manuscript and the papers it cites now. */
export const evidenceClaimSchema = z.object({
  sentence: z.string().trim().min(1).max(4_000),
  sourcePaperIds: z.array(z.ulid()).max(20).default([]),
}).strict();

/** The same, with the PubMed search the owner has seen and may have edited. */
export const evidenceSearchInputSchema = evidenceClaimSchema.extend({
  query: z.string().trim().min(1).max(4_000),
}).strict();

export const evidenceQuerySchema = z.object({ query: z.string() });

/** At most this many PubMed studies are offered as stronger evidence. */
export const maxStronger = 5;
/** PubMed's best matches that Claude reads to choose them. */
export const strongerPool = 40;
/** Library papers listed for a sentence. */
export const maxLibraryCandidates = 10;

export const libraryCandidateSchema = z.object({
  paperId: z.ulid(),
  title: z.string(),
  authors: z.array(z.string()),
  journal: z.string().nullable(),
  year: z.number().int().nullable(),
  /** The paper is in this project. */
  inProject: z.boolean(),
  /** The project's text already cites it. */
  cited: z.boolean(),
  /** How many of the sentence's words the paper has. */
  terms: z.number().int().nonnegative(),
  /** The best place where the words stand, or null when only the title matches. */
  place: z.object({
    kind: z.enum(["abstract", "page", "note"]),
    pageNumber: z.number().int().positive().nullable(),
    parts: z.array(z.object({ text: z.string(), hit: z.boolean() })),
  }).nullable(),
});

export const libraryCandidatesSchema = z.object({
  /** The words that were searched for. */
  terms: z.array(z.string()),
  candidates: z.array(libraryCandidateSchema),
});

/** PubMed publication types, strongest design first, with the label Reader shows. */
const designs: [RegExp, string][] = [
  [/^Meta-Analysis$/i, "Meta-analysis"],
  [/^Systematic Review$/i, "Systematic review"],
  [/^(Randomized Controlled Trial|Pragmatic Clinical Trial|Equivalence Trial)$/i, "Randomized trial"],
  // Not "Clinical Trial Protocol" (no results yet) or "Clinical Trial, Veterinary".
  [/^(Controlled Clinical Trial|Clinical Trial(, Phase (I|II|III|IV))?|Clinical Study)$/i, "Clinical trial"],
  [/^Observational Study$/i, "Observational study"],
  [/^(Practice Guideline|Guideline|Consensus Development Conference.*)$/i, "Guideline"],
  [/^Review$/i, "Review"],
  [/^Case Reports$/i, "Case report"],
];

/** A study design label taken only from PubMed's publication types. Without one, there is no label. */
export function studyDesign(publicationTypes: readonly string[] | undefined): string | null {
  for (const [pattern, label] of designs) {
    if (publicationTypes?.some((type) => pattern.test(type.trim()))) return label;
  }
  return null;
}

export type EvidenceClaim = z.infer<typeof evidenceClaimSchema>;
export type LibraryCandidate = z.infer<typeof libraryCandidateSchema>;
