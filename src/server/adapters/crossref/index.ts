import { readFile } from "node:fs/promises";
import { SaxesParser } from "saxes";
import { z } from "zod";
import { referenceMetadataSchema, type ReferenceMetadata } from "../../../shared/references";
import { isDoi, normalizeDoi } from "../../identifiers";
import {
  boundedText, isEmail, requestSignal, serviceBaseUrl, settingTime, type FetchRequest,
} from "../literature-http";

const defaultBaseUrl = "https://api.crossref.org/";
const maxMetadataBytes = 4 * 1024 * 1024;
const dateSchema = z.object({ "date-parts": z.array(z.array(z.number().int())) }).nullish();
const workSchema = z.object({
  status: z.string(),
  message: z.object({
    DOI: z.string(),
    title: z.array(z.string()).optional(),
    "container-title": z.array(z.string()).optional(),
    "short-container-title": z.array(z.string()).optional(),
    volume: z.string().nullish(),
    issue: z.string().nullish(),
    page: z.string().nullish(),
    "article-number": z.string().nullish(),
    published: dateSchema,
    "published-print": dateSchema,
    "published-online": dateSchema,
    issued: dateSchema,
    abstract: z.string().nullish(),
    author: z.array(z.object({
      family: z.string().nullish(),
      given: z.string().nullish(),
      name: z.string().nullish(),
      suffix: z.string().nullish(),
    })).optional(),
  }),
});

interface CrossrefConfig {
  baseUrl: URL;
  email?: string;
  timeoutMs: number;
}

export interface CrossrefProvider {
  byDoi(doi: string, signal?: AbortSignal): Promise<ReferenceMetadata | null>;
  /** Crossref's best matches for a citation written out (M68). Each one is checked by the caller before it is used. */
  search?(citation: string, signal?: AbortSignal, rows?: number): Promise<ReferenceMetadata[]>;
}

export class CrossrefProviderError extends Error {
  constructor(message = "Crossref could not complete the lookup.") {
    super(message);
    this.name = "CrossrefProviderError";
  }
}

export class CrossrefConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CrossrefConfigurationError";
  }
}

function lookupDoi(value: string): string | null {
  const doi = normalizeDoi(value);
  return isDoi(doi) && doi.length <= 500 && !/\/\.{1,2}$/.test(doi) ? doi : null;
}

function plainText(value: string): string {
  const parser = new SaxesParser({ fragment: true });
  const parts: string[] = [];
  parser.on("text", (text) => parts.push(text));
  parser.on("cdata", (text) => parts.push(text));
  parser.on("closetag", ({ name }) => {
    if (/(?:^|:)(?:p|title|sec|br)$/.test(name)) parts.push(" ");
  });
  try {
    parser.write(value).close();
    return parts.join("").replace(/\s+/g, " ").trim();
  } catch {
    return value.replace(/<[^>]*>/g, "").replace(/\s+/g, " ").trim();
  }
}

export function parseCrossrefWork(raw: string, requestedDoi: string): ReferenceMetadata | null {
  const { status, message } = workSchema.parse(JSON.parse(raw));
  if (status !== "ok" || lookupDoi(message.DOI) !== requestedDoi) return null;
  return crossrefItem(message);
}

const searchSchema = z.object({ status: z.string(), message: z.object({ items: z.array(z.unknown()) }) });

/** The works of a Crossref search; works it cannot read are left out. */
export function parseCrossrefSearch(raw: string): ReferenceMetadata[] {
  const { status, message } = searchSchema.parse(JSON.parse(raw));
  if (status !== "ok") return [];
  return message.items.flatMap((item) => {
    const parsed = workSchema.shape.message.safeParse(item);
    const work = parsed.success ? crossrefItem(parsed.data) : null;
    return work ? [work] : [];
  });
}

function crossrefItem(message: z.infer<typeof workSchema>["message"]): ReferenceMetadata | null {
  const doi = lookupDoi(message.DOI);
  if (!doi) return null;

  const title = plainText(message.title?.find((value) => value.trim()) ?? "");
  if (!title) return null;
  const authorNames = message.author?.map(({ given, family, suffix, name }) =>
    plainText(name?.trim() || [given, family, suffix].filter(Boolean).join(" ")).slice(0, 500),
  ).filter(Boolean) ?? [];
  const year = [message.published, message["published-print"], message["published-online"], message.issued]
    .map((date) => date?.["date-parts"][0]?.[0])
    .find((candidate) => candidate !== undefined && candidate >= 1 && candidate <= 9999);
  const journal = plainText(message["container-title"]?.find((value) => value.trim()) ?? "");
  const detail = (value: string | null | undefined, limit = 100) => plainText(value ?? "").slice(0, limit).trim() || null;
  return referenceMetadataSchema.parse({
    title: title.slice(0, 1000),
    authors: authorNames.slice(0, 1000),
    journal: journal.slice(0, 1000) || null,
    year: year ?? null,
    doi,
    pmid: null,
    pmcid: null,
    abstract: plainText(message.abstract ?? "").slice(0, 500_000) || null,
    volume: detail(message.volume),
    issue: detail(message.issue),
    // Online-only journals give an article number instead of pages.
    pages: detail(message.page) ?? detail(message["article-number"]),
    journalAbbrev: detail(message["short-container-title"]?.find((value) => value.trim()), 1_000),
  });
}

export function createCrossrefProvider(config: CrossrefConfig, request: FetchRequest = fetch): CrossrefProvider {
  return {
    async byDoi(value, signal) {
      const doi = lookupDoi(value);
      if (!doi) return null;
      const separator = doi.indexOf("/");
      const endpoint = new URL(`works/${doi.slice(0, separator)}/${encodeURIComponent(doi.slice(separator + 1))}`, config.baseUrl);
      if (config.email) endpoint.searchParams.set("mailto", config.email);
      try {
        const response = await request(endpoint, {
          headers: { accept: "application/json", "user-agent": "Reader/1.0" },
          redirect: "error",
          signal: requestSignal(config.timeoutMs, signal),
        });
        if (!response.ok) {
          await response.body?.cancel().catch(() => undefined);
          if (response.status === 404) return null;
          throw new CrossrefProviderError(`Crossref returned HTTP ${response.status}.`);
        }
        return parseCrossrefWork(await boundedText(response, maxMetadataBytes), doi);
      } catch (error) {
        if (error instanceof CrossrefProviderError) throw error;
        if (signal?.aborted) throw new CrossrefProviderError("The Crossref request was canceled.");
        throw new CrossrefProviderError();
      }
    },
    async search(citation, signal, rows = 5) {
      const endpoint = new URL("works", config.baseUrl);
      endpoint.searchParams.set("query.bibliographic", citation.slice(0, 2000));
      endpoint.searchParams.set("rows", String(Math.min(Math.max(rows, 1), 20)));
      if (config.email) endpoint.searchParams.set("mailto", config.email);
      try {
        const response = await request(endpoint, {
          headers: { accept: "application/json", "user-agent": "Reader/1.0" },
          redirect: "error",
          signal: requestSignal(config.timeoutMs, signal),
        });
        if (!response.ok) {
          await response.body?.cancel().catch(() => undefined);
          throw new CrossrefProviderError(`Crossref returned HTTP ${response.status}.`);
        }
        return parseCrossrefSearch(await boundedText(response, maxMetadataBytes));
      } catch (error) {
        if (error instanceof CrossrefProviderError) throw error;
        if (signal?.aborted) throw new CrossrefProviderError("The Crossref request was canceled.");
        throw new CrossrefProviderError();
      }
    },
  };
}

function fakeCrossref(): CrossrefProvider {
  const fixtures: Record<string, URL> = {
    "10.3389/fcvm.2024.1342379": new URL("../../../../tests/fixtures/references/crossref-work.json", import.meta.url),
    // A synthetic work with volume, issue, pages and a short journal title (M52).
    "10.5555/reader.fixture.beta": new URL("../../../../tests/fixtures/references/crossref-work-details.json", import.meta.url),
  };
  return {
    async byDoi(value, signal) {
      const doi = lookupDoi(value);
      const fixture = doi ? fixtures[doi] : undefined;
      if (!doi || !fixture) return null;
      return parseCrossrefWork(await readFile(fixture, { encoding: "utf8", signal }), doi);
    },
    // The fixtures whose title words all appear in the citation.
    async search(citation, signal) {
      const words = (text: string) => text.toLowerCase().match(/[a-z0-9]{3,}/g) ?? [];
      const said = new Set(words(citation));
      const works = await Promise.all(Object.keys(fixtures).map(async (doi) => parseCrossrefWork(await readFile(fixtures[doi], { encoding: "utf8", signal }), doi)));
      return works.filter((work) => work !== null && words(work.title).every((word) => said.has(word))) as ReferenceMetadata[];
    },
  };
}

export function getCrossrefProvider(env: NodeJS.ProcessEnv = process.env): CrossrefProvider {
  const provider = env.REFERENCES_PROVIDER?.trim();
  if (provider === "fake") return fakeCrossref();
  if (provider && provider !== "live") throw new CrossrefConfigurationError("REFERENCES_PROVIDER must be live or fake.");

  const email = env.CROSSREF_EMAIL?.trim() || undefined;
  if (email && !isEmail(email)) throw new CrossrefConfigurationError("Set CROSSREF_EMAIL to a valid contact email.");
  try {
    return createCrossrefProvider({
      email, baseUrl: serviceBaseUrl(env.CROSSREF_BASE_URL?.trim() || defaultBaseUrl),
      timeoutMs: settingTime(env.CROSSREF_TIMEOUT_MS, 15_000),
    });
  } catch {
    throw new CrossrefConfigurationError("Check CROSSREF_BASE_URL and CROSSREF_TIMEOUT_MS.");
  }
}
