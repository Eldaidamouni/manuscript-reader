import { readFile } from "node:fs/promises";
import { setTimeout as wait } from "node:timers/promises";
import { z } from "zod";
import { pmidSchema, pubMedPage, type PubMedRecord } from "../../../shared/literature";
import {
  boundedText, isEmail, requestSignal, serviceBaseUrl, settingTime, type FetchRequest,
} from "../literature-http";
import { RollingRequestLimiter, sharedPubMedLimiter } from "./limiter";
import { parsePubMedRecords, parseSimilarPmids } from "./xml";

const defaultUrl = "https://eutils.ncbi.nlm.nih.gov/entrez/eutils/";
const topRecords = pubMedPage;
const maxBytes = 8 * 1024 * 1024;
const busyRetries = 3;
const recordsPerRequest = 100;
const searchSchema = z.object({
  esearchresult: z.object({
    idlist: z.array(pmidSchema),
    count: z.string().regex(/^\d+$/).optional(),
    ERROR: z.string().optional(),
  }),
});

/** One page of a search in PubMed's best-match order. */
export interface PubMedPage {
  /** How many articles PubMed has for the search. */
  total: number;
  /** Where the following page starts. Records PubMed listed but could not return still count. */
  next: number;
  records: PubMedRecord[];
}

export interface PubMedProvider {
  search(query: string, signal?: AbortSignal, limit?: number): Promise<PubMedRecord[]>;
  /** The page of `pubMedPage` articles that starts at `start`, with the total from the same request. */
  page(query: string, start: number, signal?: AbortSignal): Promise<PubMedPage>;
  /** How many articles match, without fetching them. */
  count(query: string, signal?: AbortSignal): Promise<number>;
  byPmid(pmid: string, signal?: AbortSignal): Promise<PubMedRecord | null>;
  similar(pmid: string, signal?: AbortSignal): Promise<PubMedRecord[]>;
}

interface PubMedConfig {
  baseUrl: URL;
  email: string;
  tool: string;
  apiKey?: string;
  timeoutMs: number;
}

export class PubMedConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PubMedConfigurationError";
  }
}

export class PubMedProviderError extends Error {
  constructor(message = "PubMed could not complete the request.") {
    super(message);
    this.name = "PubMedProviderError";
  }
}

export function createPubMedProvider(
  config: PubMedConfig,
  request: FetchRequest = fetch,
  limiter = sharedPubMedLimiter(config.apiKey),
  pause: (milliseconds: number, signal?: AbortSignal) => Promise<unknown> = (milliseconds, signal) => wait(milliseconds, undefined, { signal }),
): PubMedProvider {
  async function query<T>(
    endpoint: string, form: Record<string, string>, parse: (body: string) => T, signal?: AbortSignal,
  ): Promise<T> {
    try {
      const body = new URLSearchParams({ ...form, email: config.email, tool: config.tool });
      if (config.apiKey) body.set("api_key", config.apiKey);
      const url = new URL(endpoint, config.baseUrl);
      const send = () => limiter.run(() => request(url, {
        method: "POST",
        redirect: "error",
        signal: requestSignal(config.timeoutMs, signal),
        body,
      }), signal);
      let response = await send();
      // PubMed counts its second differently from the limiter, so steps in quick succession can still be refused.
      // A passing server error (502, 503, 504) is tried again the same way (M72).
      const again = (status: number) => status === 429 || status === 502 || status === 503 || status === 504
      for (let retry = 1; again(response.status) && retry <= busyRetries; retry += 1) {
        await response.body?.cancel().catch(() => undefined);
        const asked = Number(response.headers.get("retry-after")) * 1000;
        await pause(Math.min(5000, asked > 0 ? asked : retry * 1000), signal);
        response = await send();
      }
      if (!response.ok) {
        // NCBI answers a key it does not know with HTTP 400 and "API key invalid".
        if (response.status === 400 && config.apiKey && /api.key/i.test(await boundedText(response, 10_000).catch(() => ""))) {
          throw new PubMedProviderError("NCBI did not accept your NCBI API key. Check it in Settings, or remove it to search without one.");
        }
        await response.body?.cancel().catch(() => undefined);
        if (response.status === 429) throw new PubMedProviderError("PubMed is busy. Wait a minute, then try again.");
        throw new PubMedProviderError(`PubMed returned HTTP ${response.status}.`);
      }
      return parse(await boundedText(response, maxBytes));
    } catch (error) {
      if (error instanceof PubMedProviderError) throw error;
      if (signal?.aborted) throw new PubMedProviderError("The PubMed request was canceled.");
      throw new PubMedProviderError();
    }
  }

  async function fetchRecords(input: string[], signal?: AbortSignal, limit = topRecords) {
    const ids = [...new Set(input)].slice(0, limit);
    if (ids.length === 0) return [];
    const records: PubMedRecord[] = [];
    for (let start = 0; start < ids.length; start += recordsPerRequest) {
      const id = ids.slice(start, start + recordsPerRequest).join(",");
      records.push(...await query("efetch.fcgi", { db: "pubmed", id, retmode: "xml" }, parsePubMedRecords, signal));
    }
    const byId = new Map(records.map((record) => [record.pmid, record]));
    return ids.flatMap((id) => {
      const record = byId.get(id);
      return record ? [record] : [];
    });
  }

  return {
    async count(term, signal) {
      if (!term.trim()) return 0;
      return query("esearch.fcgi", { db: "pubmed", term, retmode: "json", retmax: "0" }, (body) => {
        const { esearchresult } = searchSchema.parse(JSON.parse(body));
        if (esearchresult.ERROR) throw new PubMedProviderError();
        return Number(esearchresult.count ?? 0);
      }, signal);
    },
    async page(term, start, signal) {
      if (!term.trim()) return { total: 0, next: start, records: [] };
      const found = await query("esearch.fcgi", {
        db: "pubmed", term, retmode: "json", retstart: String(start), retmax: String(pubMedPage), sort: "relevance",
      }, (body) => {
        const { esearchresult } = searchSchema.parse(JSON.parse(body));
        if (esearchresult.ERROR) throw new PubMedProviderError();
        return { total: Number(esearchresult.count ?? 0), ids: esearchresult.idlist };
      }, signal);
      return { total: found.total, next: start + found.ids.length, records: await fetchRecords(found.ids, signal) };
    },
    async search(term, signal, limit = topRecords) {
      if (!term.trim()) return [];
      const ids = await query("esearch.fcgi", { db: "pubmed", term, retmode: "json", retmax: String(limit), sort: "relevance" }, (body) => {
        const { esearchresult } = searchSchema.parse(JSON.parse(body));
        if (esearchresult.ERROR) throw new PubMedProviderError();
        return esearchresult.idlist;
      }, signal);
      return fetchRecords(ids, signal, limit);
    },
    async byPmid(pmid, signal) {
      if (!pmidSchema.safeParse(pmid).success) return null;
      return (await fetchRecords([pmid], signal))[0] ?? null;
    },
    async similar(pmid, signal) {
      if (!pmidSchema.safeParse(pmid).success) return [];
      const ids = await query("elink.fcgi", {
        dbfrom: "pubmed", db: "pubmed", id: pmid, cmd: "neighbor_score", linkname: "pubmed_pubmed", retmode: "xml",
      }, parseSimilarPmids, signal);
      return fetchRecords(ids.filter((id) => id !== pmid), signal);
    },
  };
}

const fixtureRoot = new URL("../../../../tests/fixtures/literature/", import.meta.url);
function createFakePubMedProvider(): PubMedProvider {
  let fixture: Promise<PubMedRecord[]> | undefined;
  const read = () => fixture ??= readFile(new URL("efetch.xml", fixtureRoot), "utf8").then(parsePubMedRecords);
  return {
    async count(term, signal) {
      return (await this.search(term, signal)).length;
    },
    async page(term, start, signal) {
      const records = await this.search(term, signal);
      return { total: records.length, next: Math.min(records.length, start + pubMedPage), records: records.slice(start, start + pubMedPage) };
    },
    async search(term, signal) {
      signal?.throwIfAborted();
      // The searches the older tests use answer with every fixture, as before.
      if (/orthostatic|hypotension|cardiovascular|coronary|mortality|\bfixture\b|38682102/i.test(term) && !/\[(doi|pmc)\]/i.test(term)) return read();
      // Field searches (M68): every [ti] word in the title, a [doi] or a [pmc] id.
      const fields = [...term.matchAll(/"?([^"\s]+)"?\[(ti|doi|pmc)\]/gi)];
      if (fields.length) {
        const records = await read();
        return records.filter((record) => fields.every(([, value, field]) => {
          const wanted = value.toLowerCase();
          if (field.toLowerCase() === "doi") return record.doi?.toLowerCase() === wanted;
          if (field.toLowerCase() === "pmc") return record.pmcid?.toLowerCase() === wanted;
          return record.title.toLowerCase().match(/[\p{L}\p{N}]+/gu)?.includes(wanted) ?? false;
        }));
      }
      return [];
    },
    async byPmid(pmid, signal) {
      signal?.throwIfAborted();
      return (await read()).find((record) => record.pmid === pmid) ?? null;
    },
    async similar(pmid, signal) {
      signal?.throwIfAborted();
      const records = await read();
      return records.some((record) => record.pmid === pmid)
        ? records.filter((record) => record.pmid !== pmid)
        : [];
    },
  };
}

export function getPubMedProvider(env: NodeJS.ProcessEnv = process.env): PubMedProvider | null {
  const provider = env.LITERATURE_PROVIDER?.trim();
  if (provider === "fake") return createFakePubMedProvider();
  if (provider && provider !== "live") throw new PubMedConfigurationError("LITERATURE_PROVIDER must be live or fake.");

  const email = env.NCBI_EMAIL?.trim();
  if (!email) return null;
  const tool = env.NCBI_TOOL?.trim() || "manuscript_reader";
  if (!isEmail(email)) throw new PubMedConfigurationError("Set NCBI_EMAIL to a valid contact email.");
  if (!/^[a-z0-9_.-]{1,80}$/i.test(tool)) throw new PubMedConfigurationError("Set NCBI_TOOL to a tool name without spaces.");

  try {
    return createPubMedProvider({
      email, tool, apiKey: env.NCBI_API_KEY?.trim() || undefined,
      baseUrl: serviceBaseUrl(env.NCBI_BASE_URL?.trim() || defaultUrl),
      timeoutMs: settingTime(env.NCBI_TIMEOUT_MS, 15_000),
    });
  } catch {
    throw new PubMedConfigurationError("Check NCBI_BASE_URL and NCBI_TIMEOUT_MS.");
  }
}

export { RollingRequestLimiter };
