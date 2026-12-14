import { z } from "zod";

export const referenceMetadataSchema = z.object({
  title: z.string().trim().min(1).max(1_000),
  authors: z.array(z.string().trim().min(1).max(500)).max(1_000),
  journal: z.string().trim().max(1_000).nullable(),
  year: z.number().int().min(1).max(9999).nullable(),
  doi: z.string().trim().max(500).nullable(),
  pmid: z.string().trim().max(16).nullable(),
  pmcid: z.string().trim().max(32).nullable(),
  abstract: z.string().max(500_000).nullable(),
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
export type ReferenceMetadata = z.infer<typeof referenceMetadataSchema>;
export type ReferenceFormat = z.infer<typeof referenceFormatSchema>;
export type ZoteroCollection = z.infer<typeof zoteroCollectionSchema>;
export type ReferenceResolve = z.infer<typeof referenceResolveSchema>;
