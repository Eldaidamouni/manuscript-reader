import { and, eq, isNull } from "drizzle-orm";
import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { validator } from "hono/validator";
import { z } from "zod";
import { ownTextConsentInputSchema, type OwnTextConsent } from "../shared/projects";
import { getConfiguredProvider, type LlmProvider } from "./adapters/llm";
import type { ReaderDatabase } from "./database";
import { ReaderError } from "./reader-error";
import { projects } from "./schema";

const identifier = z.ulid();

/**
 * The provider a yes was given to: its kind and its address, since one kind (`openai_compatible`) can be a model on
 * this Mac or a remote service (M57).
 */
export const providerIdentity = (provider: LlmProvider) => provider.baseUrl ? `${provider.name} ${provider.baseUrl.href}` : provider.name;

/**
 * The one consent rule: whether the owner's own Methods and Results, or a sentence about their study, may be sent to
 * this provider in this project. Only after a yes, and only to the provider the yes was given to: a switch of provider
 * asks again. Every request that would send that text (Revise, Plan a section, Write next, Find stronger evidence)
 * and every answer that reports it (the consent route, the manuscript) reads it here, never `own_text_ai` alone.
 */
export function ownTextAllowed(db: ReaderDatabase, projectId: string, provider: LlmProvider | null) {
  if (!provider) return false;
  const row = db.select({ allowed: projects.ownTextAi, provider: projects.ownTextAiProvider }).from(projects)
    .where(and(eq(projects.id, projectId), isNull(projects.deletedAt))).get();
  return !!row?.allowed && row.provider === providerIdentity(provider);
}

/**
 * Whether Claude may read the author's own Methods and Results in a project (M57, M58): the one consent route. Off until
 * the author allows it, and only for the AI provider in use when they did: a switch to another provider asks again. An answer, yes or no, is
 * stored with its time, so the upload asks once. Nothing here sends text anywhere, and the project's own updated time
 * is left alone, so the project list keeps its order. The path and body follow M57's consent route.
 */
/** The AI provider in use, or null when none is set up or its settings cannot be read. */
export function providerInUse(getProvider: () => LlmProvider | null) {
  try {
    return getProvider();
  } catch {
    return null;
  }
}

export function registerOwnTextRoutes(
  app: Hono,
  db: ReaderDatabase,
  { getProvider = getConfiguredProvider }: { getProvider?: () => LlmProvider | null } = {},
) {
  const currentProvider = () => providerInUse(getProvider);

  function readConsent(projectId: string): OwnTextConsent | undefined {
    const row = db.select({ allowed: projects.ownTextAi, provider: projects.ownTextAiProvider, at: projects.ownTextAiAt }).from(projects)
      .where(and(eq(projects.id, projectId), isNull(projects.deletedAt))).get();
    if (!row) return undefined;
    const provider = currentProvider();
    return {
      allowed: ownTextAllowed(db, projectId, provider),
      provider: provider?.name ?? null,
      answeredAt: row.at?.toISOString() ?? null,
    };
  }

  app.get("/api/projects/:id/own-text-consent", (context) => {
    const id = identifier.safeParse(context.req.param("id"));
    const consent = id.success ? readConsent(id.data) : undefined;
    return consent ? context.json(consent) : context.notFound();
  });

  app.put(
    "/api/projects/:id/own-text-consent",
    bodyLimit({ maxSize: 1_000 }),
    validator("json", (value, context) => {
      const parsed = ownTextConsentInputSchema.safeParse(value);
      return parsed.success ? parsed.data : context.json({ error: "Answer yes or no." }, 400);
    }),
    (context) => {
      const id = identifier.safeParse(context.req.param("id"));
      if (!id.success || !readConsent(id.data)) return context.notFound();
      const { allow } = context.req.valid("json");
      const provider = currentProvider();
      if (allow && !provider) throw new ReaderError(503, "Set up Claude in Settings first.");
      db.update(projects)
        .set({ ownTextAi: allow, ownTextAiAt: new Date(), ownTextAiProvider: allow && provider ? providerIdentity(provider) : null })
        .where(and(eq(projects.id, id.data), isNull(projects.deletedAt))).run();
      return context.json(readConsent(id.data));
    },
  );
}
