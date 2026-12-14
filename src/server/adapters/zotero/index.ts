import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { ZodType } from "zod";
import type { ZoteroCollection } from "../../../shared/references";
import {
  boundedText, requestSignal, responseLength, settingTime, type FetchRequest,
} from "../literature-http";
import { getZoteroPdf } from "./attachment";
import {
  canReadAttachment, collectionEnvelopeSchema, itemEnvelopeSchema, itemKeySchema, readCollection,
  zoteroMetadata, type ZoteroEntry, type ZoteroItem,
} from "./selection";

export type { ZoteroItem } from "./selection";

const localApi = new URL("http://127.0.0.1:23119/api/users/0/");
const pageSize = 100;
const maxPages = 200;
const maxPageBytes = 8 * 1024 * 1024;

export interface ZoteroProvider {
  listCollections(signal?: AbortSignal): Promise<ZoteroCollection[]>;
  listCollectionItems(collectionKey: string, signal?: AbortSignal): Promise<ZoteroItem[]>;
  readAttachment(attachmentKey: string, signal?: AbortSignal): Promise<Uint8Array | null>;
}

interface ZoteroConfig {
  storageDir: string;
  timeoutMs: number;
}

export class ZoteroUnavailableError extends Error {
  constructor(message = "Zotero is unavailable. Open Zotero and enable its local API in Settings.") {
    super(message);
    this.name = "ZoteroUnavailableError";
  }
}

export class ZoteroConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ZoteroConfigurationError";
  }
}

export function createZoteroProvider(config: ZoteroConfig, request: FetchRequest = fetch): ZoteroProvider {
  async function readPage<T>(url: URL, schema: ZodType<T[]>, signal?: AbortSignal) {
    try {
      const response = await request(url, {
        headers: { accept: "application/json", "zotero-api-version": "3" },
        redirect: "error",
        signal: requestSignal(config.timeoutMs, signal),
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        if (response.status === 403) {
          throw new ZoteroUnavailableError("The local API is disabled in Zotero. Enable it in Zotero Settings.");
        }
        throw new ZoteroUnavailableError(`Zotero returned HTTP ${response.status}.`);
      }
      return {
        entries: schema.parse(JSON.parse(await boundedText(response, maxPageBytes))),
        total: responseLength(response.headers.get("total-results")),
        hasNext: /\brel\s*=\s*"next"/i.test(response.headers.get("link") ?? ""),
      };
    } catch (error) {
      if (error instanceof ZoteroUnavailableError) throw error;
      if (signal?.aborted) throw new ZoteroUnavailableError("The Zotero request was canceled.");
      throw new ZoteroUnavailableError();
    }
  }

  async function list<T extends { data: { key: string } }>(path: string, schema: ZodType<T[]>, signal?: AbortSignal) {
    const collected = new Map<string, T>();
    let start = 0;
    for (let page = 0; page < maxPages; page += 1) {
      const url = new URL(path, localApi);
      url.searchParams.set("format", "json");
      url.searchParams.set("limit", String(pageSize));
      url.searchParams.set("start", String(start));

      const { entries, total, hasNext } = await readPage(url, schema, signal);
      if (!entries.length) return [...collected.values()];
      const previousSize = collected.size;
      for (const entry of entries) collected.set(entry.data.key, entry);
      start += entries.length;
      if (total !== undefined ? start >= total : (!hasNext && entries.length < pageSize)) {
        return [...collected.values()];
      }
      if (previousSize === collected.size) break;
    }
    throw new ZoteroUnavailableError("Zotero did not provide the complete collection. Try importing a smaller collection.");
  }

  return {
    async listCollections(signal) {
      return (await list("collections", collectionEnvelopeSchema.array(), signal)).map(readCollection);
    },
    async listCollectionItems(collectionKey, signal) {
      if (!itemKeySchema.safeParse(collectionKey).success) return [];
      const entries = await list(`collections/${collectionKey}/items`, itemEnvelopeSchema.array(), signal);
      const attachments = new Map<string, ZoteroEntry>();
      for (const entry of entries) {
        const parent = entry.data.parentItem;
        if (parent && !attachments.has(parent) && canReadAttachment(entry)) attachments.set(parent, entry);
      }

      const items: ZoteroItem[] = [];
      for (const entry of entries) {
        const metadata = zoteroMetadata(entry);
        if (!metadata) continue;
        const key = entry.data.key;
        let attachment = canReadAttachment(entry) ? entry : attachments.get(key);
        if (!attachment && entry.meta?.numChildren !== 0) {
          const children = await list(`items/${key}/children`, itemEnvelopeSchema.array(), signal);
          attachment = children.find((child) => child.data.parentItem === key && canReadAttachment(child));
        }
        items.push({ key, metadata, attachmentKey: attachment?.data.key ?? null });
      }
      return items;
    },
    async readAttachment(attachmentKey, signal) {
      if (!itemKeySchema.safeParse(attachmentKey).success) return null;
      const timeout = requestSignal(config.timeoutMs, signal);
      try {
        const response = await request(new URL(`items/${attachmentKey}/file`, localApi), {
          headers: { accept: "application/pdf, application/octet-stream;q=0.9", "zotero-api-version": "3" },
          redirect: "manual",
          signal: timeout,
        });
        return await getZoteroPdf(response, attachmentKey, config.storageDir, timeout);
      } catch {
        return null;
      }
    },
  };
}

const fixtureRoot = new URL("../../../../tests/fixtures/", import.meta.url);
const fixturePaths = new Map([
  ["/api/users/0/collections", "zotero-collections.json"],
  ["/api/users/0/collections/CARDIO01/items", "zotero-items.json"],
  ["/api/users/0/items/CARDREF1/children", "zotero-children.json"],
]);

function fakeZotero(): ZoteroProvider {
  const fixtureFetch: FetchRequest = async (input, init) => {
    const url = new URL(String(input));
    if (url.origin !== localApi.origin) return new Response(null, { status: 404 });
    if (url.pathname === "/api/users/0/items/CARDPDF1/file") {
      const bytes = await readFile(new URL("cardiology.pdf", fixtureRoot), { signal: init?.signal ?? undefined });
      return new Response(new Uint8Array(bytes), { headers: { "content-type": "application/pdf" } });
    }
    if (url.pathname === "/api/users/0/collections/EMPTYCOL/items") return Response.json([]);
    const path = fixturePaths.get(url.pathname);
    if (!path) return new Response(null, { status: 404 });
    const fixture = await readFile(new URL(`references/${path}`, fixtureRoot), {
      encoding: "utf8", signal: init?.signal ?? undefined,
    });
    return new Response(fixture, { headers: { "content-type": "application/json" } });
  };
  return createZoteroProvider({ storageDir: "", timeoutMs: 5000 }, fixtureFetch);
}

export function getZoteroProvider(env: NodeJS.ProcessEnv = process.env): ZoteroProvider | null {
  if (env.ZOTERO_LOCAL_API?.trim().toLowerCase() !== "on") return null;
  const provider = env.REFERENCES_PROVIDER?.trim();
  if (provider === "fake") return fakeZotero();
  if (provider && provider !== "live") throw new ZoteroConfigurationError("REFERENCES_PROVIDER must be live or fake.");
  const storageDir = env.ZOTERO_STORAGE_DIR?.trim() || join(homedir(), "Zotero", "storage");
  if (!isAbsolute(storageDir)) throw new ZoteroConfigurationError("Set ZOTERO_STORAGE_DIR to an absolute path.");
  try {
    return createZoteroProvider({ storageDir, timeoutMs: settingTime(env.ZOTERO_TIMEOUT_MS, 5000) });
  } catch {
    throw new ZoteroConfigurationError("Check ZOTERO_TIMEOUT_MS.");
  }
}
