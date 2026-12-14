import { z } from "zod";
import { boundedText, requestSignal, serviceBaseUrl, settingTime, type FetchRequest } from "../literature-http";
import { downloadPublicPdf } from "../unpaywall/download";

// PubMed Central's public store of articles it may redistribute. It needs no account.
// https://pmc.ncbi.nlm.nih.gov/tools/pmcaws/
const defaultUrl = "https://pmc-oa-opendata.s3.amazonaws.com/";
const maxMetadataBytes = 2 * 1024 * 1024;
const metadataSchema = z.object({
  doi: z.string().nullish(),
  is_manuscript: z.boolean(),
  pdf_url: z.string().nullish(),
});

export interface PmcProvider {
  findPdf(article: { pmcid: string; doi: string | null }, signal?: AbortSignal): Promise<Uint8Array | null>;
}

interface PmcConfig {
  baseUrl: URL;
  timeoutMs: number;
}

export class PmcConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PmcConfigurationError";
  }
}

export function createPmcProvider(
  config: PmcConfig, request: FetchRequest = fetch, download = downloadPublicPdf,
): PmcProvider {
  async function read(url: URL, signal: AbortSignal) {
    const response = await request(url, { redirect: "error", signal });
    if (response.ok) return boundedText(response, maxMetadataBytes);
    await response.body?.cancel().catch(() => undefined);
    throw new Error("PubMed Central did not answer.");
  }

  return {
    async findPdf({ pmcid, doi }, signal) {
      if (!/^PMC\d{1,12}$/.test(pmcid)) return null;
      const timeout = requestSignal(config.timeoutMs, signal);
      try {
        const listing = new URL(config.baseUrl);
        listing.search = new URLSearchParams({ "list-type": "2", prefix: `${pmcid}.`, delimiter: "/" }).toString();
        const versions = [...(await read(listing, timeout)).matchAll(/<Prefix>(PMC\d+)\.(\d{1,4})\/<\/Prefix>/g)]
          .filter((match) => match[1] === pmcid).map((match) => Number(match[2])).sort((a, b) => b - a);
        for (const version of versions.slice(0, 5)) {
          const name = `${pmcid}.${version}`;
          const metadata = metadataSchema.parse(JSON.parse(await read(new URL(`${name}/${name}.json`, config.baseUrl), timeout)));
          // A manuscript's pages differ from the published article, which would make page citations wrong.
          if (!metadata.pdf_url || metadata.is_manuscript) continue;
          if (doi && metadata.doi && doi.trim().toLowerCase() !== metadata.doi.trim().toLowerCase()) continue;
          // Build the address from the article's own name. Supplements in the same folder are PDFs too.
          const pdf = await download(new URL(`${name}/${name}.pdf`, config.baseUrl).href, timeout);
          if (pdf) return pdf;
        }
      } catch {
        // A free copy is optional. The paper still links to PubMed Central.
      }
      return null;
    },
  };
}

/** Live lookup is on when NCBI lookup is, so a Reader without a contact email stays offline. */
export function getPmcProvider(env: NodeJS.ProcessEnv = process.env): PmcProvider | null {
  const provider = env.LITERATURE_PROVIDER?.trim();
  if (provider === "fake") return { findPdf: async () => null };
  if (provider && provider !== "live") throw new PmcConfigurationError("LITERATURE_PROVIDER must be live or fake.");
  if (!env.NCBI_EMAIL?.trim()) return null;
  try {
    return createPmcProvider({
      baseUrl: serviceBaseUrl(env.PMC_BASE_URL?.trim() || defaultUrl),
      timeoutMs: settingTime(env.PMC_TIMEOUT_MS, 60_000),
    });
  } catch {
    throw new PmcConfigurationError("Check PMC_BASE_URL and PMC_TIMEOUT_MS.");
  }
}
