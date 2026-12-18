import { readFile } from "node:fs/promises";
import { setTimeout as wait } from "node:timers/promises";
import { z } from "zod";
import { isDoi, normalizeDoi, normalizePmid } from "../../identifiers";
import { boundedText, requestSignal, serviceBaseUrl, settingTime, type FetchRequest } from "../literature-http";
import { RollingRequestLimiter } from "../pubmed/limiter";

const defaultBaseUrl = "https://api.openalex.org/";
const defaultTimeoutMs = 15_000;
const defaultRequestsPerSecond = 5;
const maxRequestsPerSecond = 10;
const userAgent = "ManuscriptReader/1.0";
const maxBytes = 16 * 1024 * 1024;
const busyRetries = 3;
/** A longer wait than this means OpenAlex will not answer soon. */
const longestWaitMs = 30_000;
const worksPerRequest = 100;
const referencesSelect = "id,referenced_works";
const worksSelect = "id,ids,doi,title,publication_year,primary_location,authorships,abstract_inverted_index";

export interface OpenAlexWork {
  /** Short OpenAlex id, such as W9000000001. */
  id: string;
  /** Digits only. */
  pmid: string | null;
  /** Lower case, without https://doi.org/. */
  doi: string | null;
  title: string | null;
  year: number | null;
  journal: string | null;
  firstAuthor: string | null;
  /** Rebuilt from OpenAlex's inverted index; null when it has none. */
  abstract: string | null;
}

export interface OpenAlexProvider {
  /** One work and the OpenAlex ids of the works it cites; null when OpenAlex has no such work (404). Free single lookup. */
  references(key: { doi?: string | null; pmid?: string | null }, signal?: AbortSignal): Promise<{ id: string; references: string[] } | null>;
  /** Works by OpenAlex id, asked in groups of at most 100, in any order; unknown ids are simply missing. */
  works(ids: string[], signal?: AbortSignal): Promise<OpenAlexWork[]>;
}

export interface OpenAlexConfig {
  baseUrl: URL;
  timeoutMs: number;
  requestsPerSecond: number;
}

/** Thrown when OpenAlex will not answer soon: a 429 asking for a long wait, or the day's allowance at 0. */
export class OpenAlexLimitError extends Error {
  constructor(message = "OpenAlex's daily allowance is used up. Try again tomorrow.") {
    super(message);
    this.name = "OpenAlexLimitError";
  }
}

export class OpenAlexProviderError extends Error {
  constructor(message = "OpenAlex could not complete the request.") {
    super(message);
    this.name = "OpenAlexProviderError";
  }
}

export class OpenAlexConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OpenAlexConfigurationError";
  }
}

const textSchema = z.string().nullish().catch(null);
const workSchema = z.object({
  id: z.string(),
  ids: z.object({ pmid: textSchema, doi: textSchema }).nullish().catch(null),
  doi: textSchema,
  title: textSchema,
  publication_year: z.number().int().nullish().catch(null),
  primary_location: z.object({
    source: z.object({ display_name: textSchema }).nullish().catch(null),
  }).nullish().catch(null),
  authorships: z.array(z.object({
    author: z.object({ display_name: textSchema }).nullish().catch(null),
  }).catch({ author: null })).nullish().catch(null),
  abstract_inverted_index: z.record(z.string(), z.array(z.number().int().nonnegative())).nullish().catch(null),
});
const referencesSchema = z.object({ id: z.string(), referenced_works: z.array(z.string()).nullish() });
const listSchema = z.object({ results: z.array(z.unknown()) });

/** The short form of an OpenAlex work id, or null when it is not one. */
export function openAlexId(value: string): string | null {
  const id = value.trim().replace(/^https?:\/\/openalex\.org\//i, "").toUpperCase();
  return /^W\d{1,15}$/.test(id) ? id : null;
}

function lookupDoi(value: string | null | undefined): string | null {
  if (!value) return null;
  const doi = normalizeDoi(value);
  return isDoi(doi) && doi.length <= 500 && !doi.split("/").some((part) => part === "." || part === "..") ? doi : null;
}

function lookupPmid(value: string | null | undefined): string | null {
  if (!value) return null;
  const pmid = normalizePmid(value);
  return /^\d{1,12}$/.test(pmid) ? pmid : null;
}

function plain(value: string | null | undefined): string | null {
  return value?.replace(/\s+/g, " ").trim() || null;
}

/** The words of an inverted index placed at their positions. */
export function rebuildAbstract(index: Record<string, number[]> | null | undefined): string | null {
  if (!index) return null;
  const words: string[] = [];
  for (const [word, positions] of Object.entries(index)) {
    for (const position of positions) if (position < 1_000_000) words[position] = word;
  }
  return plain(words.filter((word) => word !== undefined).join(" "));
}

/** One OpenAlex work in Reader's terms, or null when it has no usable id. */
export function parseOpenAlexWork(raw: unknown): OpenAlexWork | null {
  const parsed = workSchema.safeParse(raw);
  if (!parsed.success) return null;
  const work = parsed.data;
  const id = openAlexId(work.id);
  if (!id) return null;
  return {
    id,
    pmid: lookupPmid(work.ids?.pmid),
    doi: lookupDoi(work.doi) ?? lookupDoi(work.ids?.doi),
    title: plain(work.title),
    year: work.publication_year ?? null,
    journal: plain(work.primary_location?.source?.display_name),
    firstAuthor: plain(work.authorships?.[0]?.author?.display_name),
    abstract: rebuildAbstract(work.abstract_inverted_index),
  };
}

function parseReferences(raw: unknown): { id: string; references: string[] } | null {
  const { id, referenced_works } = referencesSchema.parse(raw);
  const short = openAlexId(id);
  if (!short) return null;
  const references = (referenced_works ?? []).map(openAlexId).filter((value): value is string => value !== null);
  return { id: short, references: [...new Set(references)] };
}

/** Where to ask for a key: the DOI when there is a usable one, else the PMID. */
function keyPath(key: { doi?: string | null; pmid?: string | null }): string | null {
  const doi = lookupDoi(key.doi);
  // The slashes stay, as OpenAlex expects; everything else in the DOI is encoded.
  if (doi) return `works/doi:${doi.split("/").map(encodeURIComponent).join("/")}`;
  const pmid = lookupPmid(key.pmid);
  return pmid ? `works/pmid:${pmid}` : null;
}

/** Seconds of a Retry-After header, as a number or an HTTP date. */
function retryAfterMs(header: string | null): number | null {
  if (!header?.trim()) return null;
  if (/^\d+$/.test(header.trim())) return Number(header.trim()) * 1000;
  const date = Date.parse(header);
  return Number.isNaN(date) ? null : Math.max(0, date - Date.now());
}

function allowanceUsedUp(headers: Headers): boolean {
  const remaining = headers.get("x-ratelimit-remaining-usd")?.trim();
  return !!remaining && Number(remaining) <= 0;
}

const limiters = new Map<number, RollingRequestLimiter>();
function sharedLimiter(requestsPerSecond: number): RollingRequestLimiter {
  let limiter = limiters.get(requestsPerSecond);
  if (!limiter) {
    limiter = new RollingRequestLimiter(requestsPerSecond);
    limiters.set(requestsPerSecond, limiter);
  }
  return limiter;
}

export function createOpenAlexProvider(
  config: OpenAlexConfig,
  request: FetchRequest = fetch,
  limiter = sharedLimiter(config.requestsPerSecond),
  pause: (milliseconds: number, signal?: AbortSignal) => Promise<unknown> = (milliseconds, signal) => wait(milliseconds, undefined, { signal }),
): OpenAlexProvider {
  /** The parsed JSON body, or null for a 404 when `missing` allows it. */
  async function get(path: string, query: Record<string, string>, signal?: AbortSignal, missing = false): Promise<unknown> {
    try {
      const url = new URL(path, config.baseUrl);
      for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value);
      const send = () => limiter.run(() => request(url, {
        headers: { accept: "application/json", "user-agent": userAgent },
        redirect: "error",
        signal: requestSignal(config.timeoutMs, signal),
      }), signal);
      let response = await send();
      const again = (status: number) => status === 429 || status >= 500;
      for (let retry = 1; again(response.status); retry += 1) {
        await response.body?.cancel().catch(() => undefined);
        const asked = retryAfterMs(response.headers.get("retry-after"));
        if ((response.status === 429 && allowanceUsedUp(response.headers)) || (asked !== null && asked > longestWaitMs)) {
          throw new OpenAlexLimitError();
        }
        if (retry > busyRetries) {
          throw new OpenAlexProviderError(response.status === 429
            ? "OpenAlex is busy. Wait a minute, then try again."
            : `OpenAlex returned HTTP ${response.status}.`);
        }
        await pause(Math.min(longestWaitMs, asked !== null && asked > 0 ? asked : retry * 1000), signal);
        response = await send();
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        if (response.status === 404 && missing) return null;
        throw new OpenAlexProviderError(`OpenAlex returned HTTP ${response.status}.`);
      }
      return JSON.parse(await boundedText(response, maxBytes));
    } catch (error) {
      if (error instanceof OpenAlexLimitError || error instanceof OpenAlexProviderError) throw error;
      if (signal?.aborted) throw new OpenAlexProviderError("The OpenAlex request was canceled.");
      throw new OpenAlexProviderError();
    }
  }

  return {
    async references(key, signal) {
      const path = keyPath(key);
      if (!path) return null;
      const body = await get(path, { select: referencesSelect }, signal, true);
      if (body === null) return null;
      try {
        return parseReferences(body);
      } catch {
        throw new OpenAlexProviderError();
      }
    },
    async works(input, signal) {
      const ids = [...new Set(input.map(openAlexId).filter((id): id is string => id !== null))];
      const works: OpenAlexWork[] = [];
      for (let start = 0; start < ids.length; start += worksPerRequest) {
        const group = ids.slice(start, start + worksPerRequest);
        const body = await get("works", {
          filter: `openalex_id:${group.join("|")}`, per_page: String(worksPerRequest), select: worksSelect,
        }, signal);
        const parsed = listSchema.safeParse(body);
        if (!parsed.success) throw new OpenAlexProviderError();
        works.push(...parsed.data.results.map(parseOpenAlexWork).filter((work): work is OpenAlexWork => work !== null));
      }
      return works;
    },
  };
}

/** The DOI whose lookup the fake answers as if the day's allowance were used up. */
export const fakeLimitDoi = "10.5555/limit";
const fixtureUrl = new URL("../../../../tests/fixtures/openalex/works.json", import.meta.url);

function createFakeOpenAlexProvider(): OpenAlexProvider {
  let fixture: Promise<unknown[]> | undefined;
  const read = () => fixture ??= readFile(fixtureUrl, "utf8").then((text) => z.array(z.unknown()).parse(JSON.parse(text)));
  return {
    async references(key, signal) {
      signal?.throwIfAborted();
      const doi = lookupDoi(key.doi);
      if (doi === fakeLimitDoi) throw new OpenAlexLimitError();
      const pmid = doi ? null : lookupPmid(key.pmid);
      if (!doi && !pmid) return null;
      for (const raw of await read()) {
        const work = parseOpenAlexWork(raw);
        if (work && (doi ? work.doi === doi : work.pmid === pmid)) return parseReferences(raw);
      }
      return null;
    },
    async works(ids, signal) {
      signal?.throwIfAborted();
      const wanted = new Set(ids.map(openAlexId));
      return (await read()).map(parseOpenAlexWork)
        .filter((work): work is OpenAlexWork => work !== null && wanted.has(work.id));
    },
  };
}

function settingRate(raw: string | undefined, fallback: number): number {
  if (!raw?.trim()) return fallback;
  const value = Number(raw.trim());
  if (!/^\d+$/.test(raw.trim()) || value < 1 || value > maxRequestsPerSecond) throw new Error("Invalid request rate.");
  return value;
}

export function getOpenAlexProvider(env: NodeJS.ProcessEnv = process.env): OpenAlexProvider | null {
  const settings = [env.REFERENCES_PROVIDER?.trim(), env.OPENALEX_PROVIDER?.trim()];
  if (settings.includes("fake")) return createFakeOpenAlexProvider();
  if (env.OPENALEX_PROVIDER?.trim() && env.OPENALEX_PROVIDER.trim() !== "live") {
    throw new OpenAlexConfigurationError("OPENALEX_PROVIDER must be live or fake.");
  }
  if (env.REFERENCES_PROVIDER?.trim() && env.REFERENCES_PROVIDER.trim() !== "live") {
    throw new OpenAlexConfigurationError("REFERENCES_PROVIDER must be live or fake.");
  }

  // OpenAlex needs no key or email, so the live provider is always available.
  try {
    return createOpenAlexProvider({
      baseUrl: serviceBaseUrl(env.OPENALEX_BASE_URL?.trim() || defaultBaseUrl),
      timeoutMs: settingTime(env.OPENALEX_TIMEOUT_MS, defaultTimeoutMs),
      requestsPerSecond: settingRate(env.OPENALEX_REQUESTS_PER_SECOND, defaultRequestsPerSecond),
    });
  } catch {
    throw new OpenAlexConfigurationError("Check OPENALEX_BASE_URL, OPENALEX_TIMEOUT_MS and OPENALEX_REQUESTS_PER_SECOND.");
  }
}
