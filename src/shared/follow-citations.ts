import { z } from "zod";

/**
 * Follow citations (M82): the papers that a project's papers cite, counted by how many of them cite each. OpenAlex lists
 * each paper's references; code counts them. Nothing here comes from Claude.
 */

/** A paper the project's papers cite. */
export const citationCandidateSchema = z.object({
  /** "pmid:…", else "doi:…", else "openalex:W…": what Add names. */
  key: z.string(),
  title: z.string().nullable(),
  firstAuthor: z.string().nullable(),
  year: z.number().int().nullable(),
  journal: z.string().nullable(),
  pmid: z.string().nullable(),
  doi: z.string().nullable(),
  /** The project papers that cite it, by id. */
  citedBy: z.array(z.string()),
  /** The library paper it already is, when it is in the library but not in the project. */
  paperId: z.string().nullable(),
  /** Without a PMID or a DOI, Reader cannot make a library record of it. */
  canAdd: z.boolean(),
  /** Added from this list since it was made. */
  added: z.boolean(),
  /** Claude's judgement of its fit to the question, from its title and abstract; null before ranking or without an abstract. */
  fit: z.enum(["strong", "possible", "off_topic"]).nullable().default(null),
  /** One sentence on why, kept only when every number in it is in the paper's abstract. */
  reason: z.string().nullable().default(null),
});

/** What was found for one project paper. */
export const citationSourceSchema = z.object({
  paperId: z.string(),
  /** How many references OpenAlex lists for it; null when OpenAlex does not know the paper. */
  references: z.number().int().nonnegative().nullable(),
  /** Its PDF's numbered reference list, when Reader can read one: how many entries, and once read, how many were matched. */
  pdf: z.object({ entries: z.number().int().nonnegative(), matched: z.number().int().nonnegative().nullable() }).nullable().default(null),
});

export const citationResultSchema = z.object({
  candidates: z.array(citationCandidateSchema),
  sources: z.array(citationSourceSchema),
  /** Study labels for the project papers, by id. */
  studies: z.record(z.string(), z.string()),
  /** References that are papers of the project already, left out of the candidates. */
  inProject: z.number().int().nonnegative(),
  finishedAt: z.string(),
  /** The question the candidates were ranked against, once they have been. */
  rankedFor: z.string().nullable().default(null),
});

export const citationStateSchema = z.object({
  running: z.boolean(),
  step: z.string().nullable(),
  error: z.string().nullable(),
  /** The last result for the project, kept while Reader runs. */
  result: citationResultSchema.nullable(),
  /** The project's review question (M78), to start the ranking question with. */
  reviewQuestion: z.string().default(""),
  /**
   * Papers whose PDF prints clearly more references than OpenAlex lists, and what reading them would take: entries sent,
   * those Claude reads (no DOI or PMID), the price, and papers left out for their AI access. Null when there are none.
   */
  fill: z.object({
    papers: z.number().int().nonnegative(), entries: z.number().int().nonnegative(), reading: z.number().int().nonnegative(),
    costMicros: z.number().int().nonnegative().nullable(), leftOut: z.array(z.string()),
  }).nullable().default(null),
  /** What ranking would cost now: how many papers Claude would judge, and the price; null without a result or a Claude key. */
  rank: z.object({ papers: z.number().int().nonnegative(), costMicros: z.number().int().nonnegative().nullable() }).nullable().default(null),
});

export const addCitationSchema = z.object({ key: z.string().min(1).max(600), cloud: z.boolean() }).strict();
export const rankCitationsSchema = z.object({ question: z.string().trim().min(1).max(2_000) }).strict();

/** Fit labels, in the order rows sort by. */
export const citationFits = { strong: "Strong fit", possible: "Possible fit", off_topic: "Off topic" } as const;
/** Claude judges at most this many candidates, the most cited first. */
export const maxRankedCitations = 60;

/** A candidate shown at first is cited by at least this many of the project's papers; the rest are under Show all. */
export const citedByShown = 2;

export type CitationCandidate = z.infer<typeof citationCandidateSchema>;
export type CitationSource = z.infer<typeof citationSourceSchema>;
export type CitationResult = z.infer<typeof citationResultSchema>;
export type CitationState = z.infer<typeof citationStateSchema>;
