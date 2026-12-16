import { z } from "zod";

/**
 * A numbered citation found in an uploaded Word file, such as "(12)" or a raised "³". It is written into the part's
 * text as "[unlinked reference 12]", which the page's checks flag until the owner cites the paper it meant.
 */
export const unlinkedReferenceSchema = z.object({
  code: z.literal("unlinked-reference"),
  /** The index of the part in `sections`. */
  section: z.number().int().nonnegative(),
  /** The marker as it reads in the text, with raised numbers between carets: "(12)", "(3,4)", "^3^" or "^1-3^". */
  marker: z.string(),
  /** The reference numbers it names, with ranges written out. */
  numbers: z.array(z.number().int().positive()),
});

/** One part of the uploaded file: the text under a heading, or the text before the first heading. */
export const wordSectionSchema = z.object({
  /** The heading as plain text, or null for the text before the first heading. */
  heading: z.string().nullable(),
  /** Pandoc Markdown under the heading, without the heading line. Its own subheadings start at "###". */
  markdown: z.string(),
});

/** What Reader found in an uploaded Word file. Nothing is stored. */
export const wordPreviewSchema = z.object({
  /** A lone top heading above the sections, taken as the document's title and left out of the sections. */
  title: z.string().nullable(),
  sections: z.array(wordSectionSchema),
  /** The file's own reference list, one entry per item, kept aside so Word does not get two lists. */
  references: z.array(z.string()),
  unlinkedReferences: z.array(unlinkedReferenceSchema),
  /** Pictures and figures left out. */
  imageCount: z.number().int().nonnegative(),
  /** Tables kept as Markdown tables. */
  tableCount: z.number().int().nonnegative(),
});

export type UnlinkedReference = z.infer<typeof unlinkedReferenceSchema>;
export type WordSection = z.infer<typeof wordSectionSchema>;
export type WordPreview = z.infer<typeof wordPreviewSchema>;
