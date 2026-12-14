import { z } from "zod";
import {
  referenceMetadataSchema, zoteroCollectionSchema, type ReferenceMetadata,
} from "../../../shared/references";
import { isDoi, normalizeDoi } from "../../identifiers";

export const itemKeySchema = z.string().regex(/^[A-Z0-9]{8}$/);
export const collectionEnvelopeSchema = z.object({
  data: z.object({
    key: itemKeySchema,
    name: z.string().trim().min(1).max(1000),
    parentCollection: z.union([itemKeySchema, z.literal(false), z.null()]).optional(),
  }),
});

export const itemEnvelopeSchema = z.object({
  meta: z.object({ numChildren: z.number().int().nonnegative().optional() }).optional(),
  data: z.object({
    key: itemKeySchema,
    itemType: z.string(),
    title: z.string().optional(),
    publicationTitle: z.string().optional(),
    bookTitle: z.string().optional(),
    proceedingsTitle: z.string().optional(),
    date: z.string().optional(),
    DOI: z.string().optional(),
    abstractNote: z.string().optional(),
    extra: z.string().optional(),
    parentItem: itemKeySchema.optional(),
    contentType: z.string().optional(),
    filename: z.string().optional(),
    linkMode: z.string().optional(),
    creators: z.array(z.object({
      creatorType: z.string().optional(),
      firstName: z.string().optional(),
      lastName: z.string().optional(),
      name: z.string().optional(),
    })).optional(),
  }),
});

export type ZoteroEntry = z.infer<typeof itemEnvelopeSchema>;
type ZoteroCollectionEntry = z.infer<typeof collectionEnvelopeSchema>;

export interface ZoteroItem {
  key: string;
  metadata: ReferenceMetadata;
  attachmentKey: string | null;
}

export function readCollection(entry: ZoteroCollectionEntry) {
  const { key, name, parentCollection } = entry.data;
  return zoteroCollectionSchema.parse({ key, name, parentKey: parentCollection || null });
}

function extraField(extra: string | undefined, name: string): string {
  const entry = extra?.split(/\r?\n/).find((line) => line.toLowerCase().startsWith(name + ":"));
  return entry?.slice(name.length + 1).trim() ?? "";
}

export function canReadAttachment(entry: ZoteroEntry): boolean {
  const item = entry.data;
  if (item.itemType !== "attachment" || !["imported_file", "imported_url", "linked_file"].includes(item.linkMode ?? "")) {
    return false;
  }
  return item.contentType === "application/pdf"
    || (!item.contentType && /\.pdf$/i.test(item.filename ?? item.title ?? ""));
}

export function zoteroMetadata(entry: ZoteroEntry): ReferenceMetadata | null {
  const item = entry.data;
  if (["note", "annotation"].includes(item.itemType)) return null;
  if (item.itemType === "attachment" && (item.parentItem || !canReadAttachment(entry))) return null;
  const title = item.title?.trim() || (item.itemType === "attachment" ? item.filename?.replace(/\.pdf$/i, "").trim() : "");
  if (!title) return null;

  const creators = item.creators ?? [];
  const authors = creators.filter(({ creatorType }) =>
    !creatorType || ["author", "bookAuthor", "inventor", "programmer"].includes(creatorType),
  ).map(({ name, firstName, lastName }) => (name?.trim() || [firstName, lastName].filter(Boolean).join(" ")).trim().slice(0, 500))
    .filter(Boolean);
  const date = /\b(\d{4})\b/.exec(item.date ?? "")?.[1];
  const year = date ? Number(date) || null : null;
  const pmid = extraField(item.extra, "pmid");
  const pmcid = extraField(item.extra, "pmcid");
  const doi = normalizeDoi(item.DOI || extraField(item.extra, "doi"));

  return referenceMetadataSchema.parse({
    title: title.slice(0, 1000),
    authors: authors.slice(0, 1000),
    journal: (item.publicationTitle || item.bookTitle || item.proceedingsTitle || "").trim().slice(0, 1000) || null,
    year,
    doi: isDoi(doi) && doi.length <= 500 ? doi : null,
    pmid: /^\d{1,12}$/.test(pmid) ? pmid : null,
    pmcid: /^PMC\d{1,28}$/i.test(pmcid) ? pmcid.toUpperCase() : null,
    abstract: item.abstractNote?.trim().slice(0, 500_000) || null,
  });
}
