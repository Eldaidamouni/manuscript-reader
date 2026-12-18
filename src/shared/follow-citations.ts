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
});

/** What was found for one project paper. */
export const citationSourceSchema = z.object({
  paperId: z.string(),
  /** How many references OpenAlex lists for it; null when OpenAlex does not know the paper. */
  references: z.number().int().nonnegative().nullable(),
});

export const citationResultSchema = z.object({
  candidates: z.array(citationCandidateSchema),
  sources: z.array(citationSourceSchema),
  /** Study labels for the project papers, by id. */
  studies: z.record(z.string(), z.string()),
  /** References that are papers of the project already, left out of the candidates. */
  inProject: z.number().int().nonnegative(),
  finishedAt: z.string(),
});

export const citationStateSchema = z.object({
  running: z.boolean(),
  step: z.string().nullable(),
  error: z.string().nullable(),
  /** The last result for the project, kept while Reader runs. */
  result: citationResultSchema.nullable(),
});

export const addCitationSchema = z.object({ key: z.string().min(1).max(600), cloud: z.boolean() }).strict();

/** A candidate shown at first is cited by at least this many of the project's papers; the rest are under Show all. */
export const citedByShown = 2;

export type CitationCandidate = z.infer<typeof citationCandidateSchema>;
export type CitationSource = z.infer<typeof citationSourceSchema>;
export type CitationResult = z.infer<typeof citationResultSchema>;
export type CitationState = z.infer<typeof citationStateSchema>;
