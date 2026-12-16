import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import type { WordPreview } from "../shared/word-upload";
import { looksLikeLegacyWord, looksLikeWord, WordConversionError } from "./adapters/word";
import { convertWordToMarkdown } from "./adapters/word/markdown";
import type { ReaderDatabase } from "./database";
import { maxPdfSize } from "./pdf-library";
import { findProject } from "./project-store";
import { ReaderError } from "./reader-error";

export interface WordPreviewOptions {
  convertWord?: (bytes: Buffer, signal?: AbortSignal) => Promise<WordPreview>;
}

const identifier = z.ulid();

/**
 * Shows what an uploaded Word file holds and where its parts would go. Nothing is stored:
 * the bytes live only in a private temporary folder for the conversion.
 */
export function registerWordPreviewRoutes(
  app: Hono,
  db: ReaderDatabase,
  { convertWord = (bytes, signal) => convertWordToMarkdown(bytes, { signal }) }: WordPreviewOptions = {},
) {
  app.post("/api/projects/:id/word-preview", bodyLimit({ maxSize: maxPdfSize + 1024 * 1024 }), async (context) => {
    const id = identifier.safeParse(context.req.param("id"));
    if (!id.success || !findProject(db, id.data)) return context.notFound();

    const form = await context.req.formData().catch(() => undefined);
    const file = form?.get("file");
    if (!(file instanceof File) || file.size === 0) return context.json({ error: "Choose a Word file (.docx) to add." }, 400);
    if (file.size > maxPdfSize) return context.json({ error: "Choose a file smaller than 100 MiB." }, 413);

    const bytes = Buffer.from(await file.arrayBuffer());
    if (looksLikeLegacyWord(bytes, file.name)) {
      return context.json({ error: "Save this document as a Word file (.docx) in Word, then add it again." }, 415);
    }
    if (!looksLikeWord(bytes)) return context.json({ error: "Choose a Word file (.docx)." }, 415);

    try {
      return context.json(await convertWord(bytes, context.req.raw.signal));
    } catch (error) {
      if (error instanceof WordConversionError) throw new ReaderError(error.unavailable ? 503 : 422, error.message);
      throw error;
    }
  });
}
