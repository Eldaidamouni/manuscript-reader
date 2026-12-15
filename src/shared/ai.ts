import { z } from "zod";

export const askInputSchema = z.object({
  question: z.string().trim().min(1).max(10_000),
  scope: z.enum(["paper", "selection"]),
  selection: z.object({
    text: z.string().trim().min(1).max(100_000),
    pageNumber: z.number().int().positive(),
  }).optional(),
  conversationId: z.ulid().optional(),
}).refine((input) => input.scope !== "selection" || !!input.selection, "Select text for selection questions.");

export const aiIssueSchema = z.object({
  code: z.enum(["quote-not-found", "missing-reference", "unknown-page", "number-not-found"]),
  start: z.number().int().nonnegative(),
  end: z.number().int().nonnegative(),
  pageNumber: z.number().int().positive().optional(),
  message: z.string(),
});

export const aiAnswerSchema = z.object({
  id: z.ulid(),
  conversationId: z.ulid(),
  /** A failed answer holds its explanation in text. */
  state: z.enum(["pending", "complete", "failed"]),
  question: z.string(),
  scope: z.enum(["paper", "selection"]),
  text: z.string(),
  issues: z.array(aiIssueSchema),
  provider: z.string(),
  model: z.string(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  estimated: z.boolean(),
  costMicros: z.number().int().nonnegative().nullable(),
  createdAt: z.string(),
});

export const aiActivitySchema = z.array(z.object({
  id: z.ulid(), paperId: z.ulid(), paperTitle: z.string(), question: z.string(), state: z.enum(["pending", "complete", "failed"]),
}));

export const claudeModelSchema = z.object({
  id: z.string(), name: z.string(), input: z.number(), output: z.number(),
});

export const aiSettingsSchema = z.object({
  provider: z.string().nullable(),
  model: z.string().nullable(),
  local: z.boolean(),
  month: z.string(),
  usedTokens: z.number().int().nonnegative(),
  costMicros: z.number().int().nonnegative(),
  monthlyCap: z.number().int().positive().nullable(),
  monthlyCostCapMicros: z.number().int().positive().nullable(),
  estimated: z.boolean(),
  connection: z.object({
    source: z.enum(["environment", "saved"]).nullable(),
    keyHint: z.string().nullable(),
    defaultModel: z.string(),
    models: z.array(claudeModelSchema),
    pricesCheckedOn: z.string(),
    /** The model saved with the Claude key, which may differ from the one in use. */
    claudeModel: z.string().nullable(),
    localModel: z.object({ baseUrl: z.string(), model: z.string() }).nullable(),
  }),
});

export const aiSettingsUpdateSchema = z.object({
  monthlyCap: z.number().int().positive().max(100_000_000).nullable().optional(),
  monthlyCostCapMicros: z.number().int().min(10_000).max(100_000_000_000).nullable().optional(),
}).strict();

const apiKeySchema = z.string().trim().min(8).max(500).regex(/^[\x21-\x7e]+$/);
export const aiConnectionInputSchema = z.object({
  apiKey: apiKeySchema.optional(),
  model: z.string().trim().min(1).max(200),
}).strict();
export const aiConnectionTestSchema = z.object({ apiKey: apiKeySchema.optional() }).strict();
export const aiConnectionResultSchema = z.object({ models: z.array(z.string()) });
/** Ollama's address on this computer. */
export const defaultLocalModelUrl = "http://127.0.0.1:11434/v1";
const localAddressSchema = z.string().trim().min(1).max(500);
export const localModelInputSchema = z.object({ baseUrl: localAddressSchema, model: z.string().trim().min(1).max(200) }).strict();
export const localModelTestSchema = z.object({ baseUrl: localAddressSchema }).strict();

const usageTotals = {
  costMicros: z.number().int().nonnegative(),
  unknownCostRequests: z.number().int().nonnegative(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  requests: z.number().int().nonnegative(),
};
const usageGroupSchema = z.object({ key: z.string(), label: z.string(), ...usageTotals });
export const aiUsageSchema = z.object({
  month: z.string(),
  estimated: z.boolean(),
  ...usageTotals,
  days: z.array(usageGroupSchema),
  features: z.array(usageGroupSchema),
  papers: z.array(usageGroupSchema),
  models: z.array(usageGroupSchema),
  recent: z.array(z.object({
    id: z.string(), createdAt: z.string(), feature: z.string(), paperId: z.string().nullable(), paperTitle: z.string().nullable(),
    model: z.string(), inputTokens: z.number(), outputTokens: z.number(), costMicros: z.number().nullable(), estimated: z.boolean(),
  })),
});

export type AskInput = z.infer<typeof askInputSchema>;
export type AiIssue = z.infer<typeof aiIssueSchema>;
export type AiAnswer = z.infer<typeof aiAnswerSchema>;
export type AiSettings = z.infer<typeof aiSettingsSchema>;
export type AiActivity = z.infer<typeof aiActivitySchema>;
export type AiUsage = z.infer<typeof aiUsageSchema>;
export type UsageGroup = z.infer<typeof usageGroupSchema>;
export type ClaudeModel = z.infer<typeof claudeModelSchema>;
