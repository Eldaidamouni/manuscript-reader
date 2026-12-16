import { z } from "zod";

/**
 * Get PDFs (M63): what Reader has found in the Downloads folder since the dialog opened.
 * A file attaches by itself only when its DOI is a waiting paper's; any other waits in `unsure` for the owner.
 */
export const pdfInboxStateSchema = z.object({
  watching: z.boolean(),
  /** Why Reader cannot look in the folder, with how to fix it. */
  problem: z.string().nullable(),
  attached: z.array(z.object({ paperId: z.ulid(), study: z.string(), acceptedManuscript: z.boolean() })),
  unsure: z.array(z.object({
    id: z.string(),
    fileName: z.string(),
    /** The title found in the PDF, to help the owner decide. */
    title: z.string().nullable(),
    /** The paper the owner opened last, which this file most likely is. */
    expected: z.object({ paperId: z.ulid(), study: z.string() }).nullable(),
  })),
});
export type PdfInboxState = z.infer<typeof pdfInboxStateSchema>;

/** The dialog names its own session, so closing an old dialog never stops a newer one. */
export const pdfInboxStartSchema = z.object({ paperIds: z.array(z.ulid()).min(1).max(500), token: z.string().min(1).max(100).optional() }).strict();
export const pdfInboxStopSchema = z.object({ token: z.string().min(1).max(100).optional() }).strict();
export const pdfInboxExpectSchema = z.object({ paperId: z.ulid() }).strict();
export const pdfInboxAttachSchema = z.object({ fileId: z.string().max(100), paperId: z.ulid() }).strict();
export const pdfInboxIgnoreSchema = z.object({ fileId: z.string().max(100) }).strict();

/** The start of a library's proxy link, such as https://proxy.example.edu/login?url=. Only https; Reader only opens it in the browser. */
export const libraryPrefixSchema = z.string().trim().max(500)
  .refine((value) => { try { return new URL(value.replace("{url}", "x")).protocol === "https:"; } catch { return false; } },
    "Enter your library’s link, starting with https://.");
export const libraryLinkSettingSchema = z.object({ prefix: libraryPrefixSchema.nullable() }).strict();

/** The paper's DOI page through the library. "{url}" in the link takes the address, encoded; otherwise the address goes at the end. */
export function libraryLink(prefix: string, doi: string) {
  const target = `https://doi.org/${doi}`;
  return prefix.includes("{url}") ? prefix.replace("{url}", encodeURIComponent(target)) : prefix + target;
}
