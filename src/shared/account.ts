import { z } from "zod";

/** Who is signed in. The owner's own Reader on one computer has no accounts. */
export const accountSchema = z.discriminatedUnion("hosted", [
  z.object({ hosted: z.literal(false) }),
  z.object({ hosted: z.literal(true), id: z.string(), name: z.string(), email: z.string(), owner: z.boolean() }),
]);
export type Account = z.infer<typeof accountSchema>;
