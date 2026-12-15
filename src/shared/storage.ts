import { z } from "zod";

export const backupEntrySchema = z.object({
  name: z.string(),
  createdAt: z.string(),
  bytes: z.number().int().nonnegative(),
});
export const readerStorageSchema = z.object({
  dataDirectory: z.string(),
  backups: z.array(backupEntrySchema),
  restoreAvailable: z.boolean(),
  pandoc: z.object({ available: z.boolean(), version: z.string().nullable() }),
  /** Complete copies saved to a second folder, when one is configured. */
  archives: z.object({ directory: z.string(), entries: z.array(backupEntrySchema), source: z.enum(["environment", "saved"]) }).nullable(),
  warning: z.string().nullable(),
});
export type ReaderStorage = z.infer<typeof readerStorageSchema>;
