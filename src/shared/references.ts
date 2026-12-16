import { z } from "zod";

/** The details a reference list needs beyond title, authors, journal and year (M52). */
export const referenceDetailFields = ["volume", "issue", "pages", "journalAbbrev"] as const;
export const referenceDetailFieldSchema = z.enum(referenceDetailFields);
/**
 * Optional, so search results saved before M52 and forms that do not show these fields still parse,
 * and an edit that leaves them out keeps what is stored.
 */
export const referenceDetailsSchema = z.object({
  volume: z.string().trim().max(100).nullable().optional(),
  issue: z.string().trim().max(100).nullable().optional(),
  pages: z.string().trim().max(100).nullable().optional(),
  journalAbbrev: z.string().trim().max(1_000).nullable().optional(),
});

export const referenceMetadataSchema = z.object({
  title: z.string().trim().min(1).max(1_000),
  authors: z.array(z.string().trim().min(1).max(500)).max(1_000),
  journal: z.string().trim().max(1_000).nullable(),
  year: z.number().int().min(1).max(9999).nullable(),
  doi: z.string().trim().max(500).nullable(),
  pmid: z.string().trim().max(16).nullable(),
  pmcid: z.string().trim().max(32).nullable(),
  abstract: z.string().max(500_000).nullable(),
  ...referenceDetailsSchema.shape,
}).strict();

export const referenceResolveSchema = z.object({
  source: z.enum(["doi", "pmid"]),
  identifier: z.string().trim().min(1).max(500),
}).strict();

export const referenceFormatSchema = z.enum(["bibtex", "ris", "csl-json"]);

export const zoteroCollectionSchema = z.object({
  key: z.string().min(1),
  name: z.string(),
  parentKey: z.string().nullable(),
});

export const zoteroCollectionsSchema = z.object({
  available: z.boolean(),
  collections: z.array(zoteroCollectionSchema),
  message: z.string().optional(),
});

export const zoteroImportSchema = z.object({ collectionKey: z.string().min(1).max(80) }).strict();
export const zoteroImportResultSchema = z.object({
  imported: z.number().int().nonnegative(),
  matched: z.number().int().nonnegative(),
  pdfs: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
});
/** What "Complete reference details" did for each paper it looked up. */
export const referenceCompletionSchema = z.object({
  results: z.array(z.object({
    paperId: z.ulid(),
    /** The empty details it filled, in a fixed order. */
    filled: z.array(referenceDetailFieldSchema),
    /**
     * Why nothing was filled: no PMID or DOI; PubMed not set up and no DOI; not found;
     * found a different title; or the lookup failed.
     */
    problem: z.enum(["no_identifier", "unavailable", "not_found", "different", "failed"]).nullable(),
  })),
});

export type ReferenceMetadata = z.infer<typeof referenceMetadataSchema>;
export type ReferenceDetailField = z.infer<typeof referenceDetailFieldSchema>;
export type ReferenceCompletion = z.infer<typeof referenceCompletionSchema>;
export type ReferenceFormat = z.infer<typeof referenceFormatSchema>;
export type ZoteroCollection = z.infer<typeof zoteroCollectionSchema>;
export type ReferenceResolve = z.infer<typeof referenceResolveSchema>;
