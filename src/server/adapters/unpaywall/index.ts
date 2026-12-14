import { readFile } from "node:fs/promises";
import { z } from "zod";
import type { OpenAccess } from "../../../shared/library";
import {
  boundedText, isEmail, requestSignal, serviceBaseUrl, settingTime, type FetchRequest,
} from "../literature-http";
import { downloadPublicPdf } from "./download";

const defaultUrl = "https://api.unpaywall.org/v2/";
const maxMetadataBytes = 2 * 1024 * 1024;
const locationSchema = z.object({
  url_for_pdf: z.string().max(4096).nullish(),
  url: z.string().max(4096).nullish(),
  version: z.string().nullish(),
});
const doiSchema = z.object({
  doi: z.string(),
  is_oa: z.boolean(),
  best_oa_location: locationSchema.nullish(),
  oa_locations: z.array(locationSchema).optional(),
});

export interface UnpaywallProvider {
  findPdf(doi: string, signal?: AbortSignal): Promise<Uint8Array | null>;
  /** Where a person can read the paper for free. Null when Unpaywall cannot say. */
  locate(doi: string, signal?: AbortSignal): Promise<OpenAccess | null>;
}

interface UnpaywallConfig {
  baseUrl: URL;
  email: string;
  timeoutMs: number;
}

export class UnpaywallConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnpaywallConfigurationError";
  }
}

function normalizedDoi(value: string): string | null {
  const doi = value.trim().toLowerCase();
  return /^10\.\d{4,9}\/\S{1,500}$/.test(doi) && !/\/\.{1,2}$/.test(doi) ? doi : null;
}

type Locations = z.infer<typeof locationSchema>[];

/** Open copies, the published version first. Null when the reply is about another paper. */
function openLocations(raw: string, doi: string): Locations | null {
  const result = doiSchema.parse(JSON.parse(raw));
  if (normalizedDoi(result.doi) !== doi) return null;
  if (!result.is_oa) return [];
  const all = [result.best_oa_location, ...result.oa_locations ?? []].filter((location) => !!location);
  const published = ({ version }: Locations[number]) => Number(version === "publishedVersion");
  return all.sort((left, right) => published(right) - published(left));
}

function pdfUrls(locations: Locations | null): string[] {
  const urls = locations?.map((location) => location.url_for_pdf) ?? [];
  return [...new Set(urls.filter((url): url is string => Boolean(url)))].slice(0, 3);
}

const webAddress = (url: string | null | undefined) => url && /^https?:\/\//i.test(url) ? url : undefined;

function bestLocation(locations: Locations | null): OpenAccess | null {
  if (!locations) return null;
  if (!locations.length) return { free: false, url: null, pdf: false };
  const file = locations.map(({ url_for_pdf }) => webAddress(url_for_pdf)).find(Boolean);
  if (file) return { free: true, url: file, pdf: true };
  return { free: true, url: locations.map(({ url }) => webAddress(url)).find(Boolean) ?? null, pdf: false };
}

export function createUnpaywallProvider(
  config: UnpaywallConfig,
  request: FetchRequest = fetch,
  download = downloadPublicPdf,
): UnpaywallProvider {
  async function look(doi: string, signal: AbortSignal) {
    const separator = doi.indexOf("/");
    const endpoint = new URL(`${doi.slice(0, separator)}/${encodeURIComponent(doi.slice(separator + 1))}`, config.baseUrl);
    endpoint.searchParams.set("email", config.email);
    const response = await request(endpoint, {
      redirect: "error", signal, headers: { accept: "application/json" },
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return null;
    }
    return openLocations(await boundedText(response, maxMetadataBytes), doi);
  }

  return {
    async findPdf(value, signal) {
      const doi = normalizedDoi(value);
      if (!doi) return null;
      const timeout = requestSignal(config.timeoutMs, signal);
      try {
        for (const url of pdfUrls(await look(doi, timeout))) {
          timeout.throwIfAborted();
          const pdf = await download(url, timeout);
          if (pdf) return pdf;
        }
      } catch {
        // Unpaywall is optional. Its error payloads and URLs stay internal.
      }
      return null;
    },
    async locate(value, signal) {
      const doi = normalizedDoi(value);
      if (!doi) return null;
      try {
        return bestLocation(await look(doi, requestSignal(config.timeoutMs, signal)));
      } catch {
        return null;
      }
    },
  };
}

const fixtureRoot = new URL("../../../../tests/fixtures/", import.meta.url);
const fixtureDoi = "10.3389/fcvm.2024.1342379";

function fakeUnpaywall(): UnpaywallProvider {
  return {
    async findPdf(value, signal) {
      if (signal?.aborted || normalizedDoi(value) !== fixtureDoi) return null;
      try {
        const fixture = await readFile(new URL("literature/unpaywall.json", fixtureRoot), { encoding: "utf8", signal });
        if (!pdfUrls(openLocations(fixture, fixtureDoi)).length) return null;
        return await readFile(new URL("cardiology.pdf", fixtureRoot), { signal });
      } catch {
        return null;
      }
    },
    locate: async () => null,
  };
}

export function getUnpaywallProvider(env: NodeJS.ProcessEnv = process.env): UnpaywallProvider | null {
  const provider = env.LITERATURE_PROVIDER?.trim();
  if (provider === "fake") return fakeUnpaywall();
  if (provider && provider !== "live") throw new UnpaywallConfigurationError("LITERATURE_PROVIDER must be live or fake.");

  const email = env.UNPAYWALL_EMAIL?.trim();
  if (!email) return null;
  if (!isEmail(email)) throw new UnpaywallConfigurationError("Set UNPAYWALL_EMAIL to a valid contact email.");
  try {
    return createUnpaywallProvider({
      email,
      baseUrl: serviceBaseUrl(env.UNPAYWALL_BASE_URL?.trim() || defaultUrl),
      timeoutMs: settingTime(env.UNPAYWALL_TIMEOUT_MS, 25_000),
    });
  } catch {
    throw new UnpaywallConfigurationError("Check UNPAYWALL_BASE_URL and UNPAYWALL_TIMEOUT_MS.");
  }
}
