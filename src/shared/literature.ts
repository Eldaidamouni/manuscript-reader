import { z } from "zod";
import { referenceDetailsSchema } from "./references";

export const pmidSchema = z.string().regex(/^\d{1,12}$/);
export const literatureContextSchema = z.object({
  paperId: z.ulid(),
  pageNumber: z.number().int().positive().optional(),
  highlightId: z.ulid().optional(),
  selectedText: z.string().trim().min(1).max(100_000).optional(),
}).strict();

export const literatureQuestionSchema = z.object({
  question: z.string().trim().min(1).max(10_000),
  context: literatureContextSchema.optional(),
}).strict();

export const literatureSearchInputSchema = literatureQuestionSchema.extend({
  query: z.string().trim().min(1).max(4_000),
});

export const pubMedRecordSchema = z.object({
  pmid: pmidSchema,
  title: z.string(),
  authors: z.array(z.string()),
  journal: z.string().nullable(),
  year: z.number().int().nullable(),
  abstract: z.string().nullable(),
  doi: z.string().nullable(),
  pmcid: z.string().nullable(),
  ...referenceDetailsSchema.shape,
  /** PubMed's publication types. Records saved before Reader kept them have none. */
  publicationTypes: z.array(z.string()).default([]),
});

export const literatureResultSchema = pubMedRecordSchema.extend({
  rank: z.number().int().positive(),
  addedPaperId: z.ulid().nullable(),
  /** Why an article was chosen for a project. */
  reason: z.string().nullable(),
});

export const literatureSummarySchema = z.object({
  text: z.string(),
  omitted: z.number().int().nonnegative(),
  /** How many of the search's articles the summary read. Missing in summaries saved before more could be loaded. */
  covered: z.number().int().nonnegative().optional(),
});

/** Find papers loads PubMed's articles this many at a time, up to `maxLoaded` a search. */
export const pubMedPage = 20;
export const maxLoaded = 100;

export const literatureSearchSchema = z.object({
  id: z.ulid(),
  query: z.string(),
  question: z.string(),
  source: z.enum(["pubmed", "similar", "project", "evidence"]),
  context: literatureContextSchema.nullable(),
  results: z.array(literatureResultSchema),
  summary: literatureSummarySchema.nullable(),
  /** How many articles PubMed has for the query, when it was asked. */
  matched: z.number().int().nonnegative().nullable(),
  /**
   * How many of them, in PubMed's order, Reader has read: for a project, the ones Claude chose from;
   * for Find papers, where the next page starts.
   */
  considered: z.number().int().nonnegative().nullable(),
  createdAt: z.string(),
});

export const maxRanked = 300;
export const articleCountSchema = z.object({
  count: z.number().int().nonnegative(),
  /** Likely cost of ranking them, or null when the model has no known price. */
  costMicros: z.number().nullable(),
});
export const findArticlesSchema = z.object({
  topic: z.string().trim().min(1).max(10_000),
  query: z.string().trim().min(1).max(4_000),
  wanted: z.number().int().min(1).max(50),
}).strict();
export const projectArticlesSchema = z.object({
  running: z.boolean(),
  step: z.string().nullable(),
  error: z.string().nullable(),
  search: literatureSearchSchema.nullable(),
});
export const addArticlesSchema = z.object({
  searchId: z.ulid(),
  pmids: z.array(pmidSchema).min(1).max(50),
  /** Let Claude read the papers that are new to the library. */
  cloud: z.boolean(),
}).strict();
export const projectPdfsSchema = z.object({
  running: z.boolean(),
  total: z.number().int(),
  done: z.number().int(),
  found: z.number().int(),
  /** Whether Reader can look for free copies at all. */
  available: z.boolean(),
});

/** A PubMed record. Parsed records always list their publication types; records saved before Reader kept them do not. */
export type PubMedRecord = z.input<typeof pubMedRecordSchema>;
export type LiteratureContext = z.infer<typeof literatureContextSchema>;
export type LiteratureSearch = z.infer<typeof literatureSearchSchema>;
export type LiteratureSummary = z.infer<typeof literatureSummarySchema>;
