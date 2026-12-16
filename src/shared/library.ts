import { z } from "zod";
import { highlightRectSchema } from "./spike";

export const readStatusSchema = z.enum(["queued", "reading", "done"]);
export const aiPolicySchema = z.enum(["cloud_ok", "local_only", "no_ai"]);
export const noteTypeSchema = z.enum(["highlight", "paper", "claim", "question", "free"]);
export const sectionHintSchema = z.enum(["introduction", "methods", "results", "discussion"]);
/** How marked text is drawn. */
export const markStyleSchema = z.enum(["highlight", "underline", "strikethrough"]);
export const highlightColorSchema = z.enum(["yellow", "green", "blue", "pink"]);

/** Pages to return to, each with an optional name. */
export const bookmarksSchema = z.array(z.object({
  pageNumber: z.number().int().positive(), label: z.string().trim().max(200),
}).strict()).max(500);

/** Where a paper can be read for free, found when Reader could not download it. */
export const openAccessSchema = z.object({
  free: z.boolean(),
  url: z.string().nullable(),
  /** The address is the file itself, not a page about it. */
  pdf: z.boolean(),
});
export type OpenAccess = z.infer<typeof openAccessSchema>;

export const paperSchema = z.object({
  id: z.ulid(),
  title: z.string(),
  authors: z.array(z.string()),
  journal: z.string().nullable(),
  year: z.number().int().nullable(),
  doi: z.string().nullable(),
  pmid: z.string().nullable(),
  pmcid: z.string().nullable(),
  abstract: z.string().nullable(),
  citekey: z.string().nullable(),
  readStatus: readStatusSchema,
  aiPolicy: aiPolicySchema,
  fileSha256: z.string().nullable(),
  hasTextLayer: z.boolean(),
  pageCount: z.number().int().nonnegative(),
  sourceFormat: z.literal("docx").nullable(),
  /** The page at the top of the reader, with the fraction of it already scrolled past. */
  readingPosition: z.number().min(1).nullable(),
  /** When the paper was last opened, in milliseconds. Empty for papers opened before M36. */
  lastReadAt: z.number().int().nullable(),
  bookmarks: bookmarksSchema,
  openAccess: openAccessSchema.nullable(),
  tags: z.array(z.string()),
  /** Details for the reference list (M52). Empty until an import or "Complete reference details" fills them. */
  volume: z.string().nullable(),
  issue: z.string().nullable(),
  pages: z.string().nullable(),
  /** The journal's abbreviation, as AMA and Vancouver print it ("J Am Heart Assoc"). */
  journalAbbrev: z.string().nullable(),
  /** The PDF is the author's accepted manuscript (M63): its page numbers differ from the journal's. */
  acceptedManuscript: z.boolean().optional(),
});

export const readingPositionSchema = z.object({ position: z.number().min(1).max(100_000) }).strict();
export const highlightUpdateSchema = z.object({ color: highlightColorSchema, style: markStyleSchema }).partial().strict();
export const bookmarksUpdateSchema = z.object({ bookmarks: bookmarksSchema }).strict();

/** What a lookup by DOI did. A different title is reported and not applied. */
export const paperLookupSchema = z.object({
  result: z.enum(["filled", "complete", "different", "not_found", "no_doi"]),
  paper: paperSchema,
  foundTitle: z.string().nullable(),
});

export const deletedItemsSchema = z.object({
  papers: z.array(z.object({
    id: z.ulid(), title: z.string(), deletedAt: z.string(), notes: z.number().int(), highlights: z.number().int(),
  })),
  projects: z.array(z.object({ id: z.ulid(), name: z.string(), deletedAt: z.string() })),
});
export type DeletedItems = z.infer<typeof deletedItemsSchema>;

export const paperUpdateSchema = z.object({
  title: z.string().trim().min(1).max(1000).optional(),
  readStatus: readStatusSchema.optional(),
  aiPolicy: aiPolicySchema.optional(),
  tags: z.array(z.string().trim().min(1).max(100)).max(100).optional(),
}).strict();

export const pageSchema = z.object({
  pageNumber: z.number().int().positive(),
  text: z.string(),
});

/** A passage can continue on the next page. Its rectangles there name that page. */
const libraryRectSchema = z.intersection(highlightRectSchema, z.object({ pageNumber: z.number().int().positive().optional() }));
const startsOnItsPage = ({ pageNumber, rects }: { pageNumber: number; rects: { pageNumber?: number }[] }) =>
  rects.some((rect) => (rect.pageNumber ?? pageNumber) === pageNumber)
  && rects.every((rect) => rect.pageNumber === undefined || rect.pageNumber === pageNumber || rect.pageNumber === pageNumber + 1);

const highlightFields = {
  pageNumber: z.number().int().positive(),
  rects: z.array(libraryRectSchema).min(1).max(200),
  color: highlightColorSchema,
};

const textHighlight = z.object({
  ...highlightFields,
  kind: z.literal("text"),
  style: markStyleSchema.default("highlight"),
  quote: z.string().trim().min(1).max(100_000),
  prefix: z.string().max(30).optional(),
  suffix: z.string().max(30).optional(),
});

const areaHighlight = z.object({
  ...highlightFields,
  kind: z.literal("area"),
  imageDataUrl: z.string().max(8_000_000).regex(/^data:image\/(?:png|jpeg);base64,[A-Za-z0-9+/]+=*$/),
});

export const libraryHighlightInputSchema = z.discriminatedUnion("kind", [textHighlight, areaHighlight])
  .refine(startsOnItsPage, "A highlight can continue only on the next page.");
const highlightIdentity = { id: z.ulid(), paperId: z.ulid() };
export const libraryHighlightSchema = z.discriminatedUnion("kind", [
  textHighlight.extend(highlightIdentity),
  areaHighlight.extend(highlightIdentity),
]);

/** Notes that a removed highlight was attached to. The notes themselves are kept. */
export const removedHighlightSchema = z.object({ noteIds: z.array(z.ulid()).max(1000) });

export const noteInputSchema = z.object({
  /** Chosen by the browser, so that a note sent twice is stored once. */
  id: z.ulid().optional(),
  highlightId: z.ulid().nullable().optional(),
  bodyMd: z.string().max(1_000_000),
  noteType: noteTypeSchema,
  sectionHint: sectionHintSchema.nullable().optional(),
  tags: z.array(z.string().trim().min(1).max(100)).max(100).optional(),
});
export const noteUpdateSchema = noteInputSchema.omit({ id: true, highlightId: true }).extend({ paperId: z.ulid().nullable() }).partial().strict();
export const noteSchema = z.object({
  id: z.ulid(),
  paperId: z.ulid().nullable(),
  highlightId: z.ulid().nullable(),
  bodyMd: z.string(),
  noteType: noteTypeSchema,
  sectionHint: sectionHintSchema.nullable(),
  aiWritten: z.boolean(),
  pageNumber: z.number().int().positive().nullable(),
  tags: z.array(z.string()).default([]),
});

export type Bookmark = z.infer<typeof bookmarksSchema>[number];
export type MarkStyle = z.infer<typeof markStyleSchema>;
export type Paper = z.infer<typeof paperSchema>;
export type Page = z.infer<typeof pageSchema>;
export type LibraryHighlightInput = z.infer<typeof libraryHighlightInputSchema>;
export type LibraryHighlight = z.infer<typeof libraryHighlightSchema>;
export type NoteInput = z.infer<typeof noteInputSchema>;
export type Note = z.infer<typeof noteSchema>;
export type AiPolicy = z.infer<typeof aiPolicySchema>;
export type ReadStatus = z.infer<typeof readStatusSchema>;

export const paperIdsSchema = z.object({ paperIds: z.array(z.ulid()).min(1).max(5000) }).strict();

/** The email sent with PubMed and Unpaywall requests. */
export const contactSchema = z.object({ email: z.string().nullable(), source: z.enum(["saved", "environment"]).nullable() });
export type Contact = z.infer<typeof contactSchema>;
export const contactUpdateSchema = z.object({ email: z.string().trim().max(254).regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/).nullable() }).strict();
const settingSource = z.enum(["saved", "environment"]).nullable();
/** What Settings may know about the NCBI key: only whether one is set, never the key. */
export const serviceSettingsSchema = z.object({
  ncbiKey: z.object({ source: settingSource }),
  crossref: z.object({ email: z.string().nullable(), source: settingSource }),
});
export type ServiceSettings = z.infer<typeof serviceSettingsSchema>;
// NCBI keys are 36 letters and digits. A little room either way allows for a change of format.
export const ncbiKeyUpdateSchema = z.object({ apiKey: z.string().trim().regex(/^[A-Za-z0-9]{20,100}$/).nullable() }).strict();
