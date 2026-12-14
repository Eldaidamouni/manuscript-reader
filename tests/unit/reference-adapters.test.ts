import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { CrossrefProviderError, createCrossrefProvider, getCrossrefProvider } from "../../src/server/adapters/crossref";
import { createZoteroProvider, getZoteroProvider, ZoteroUnavailableError } from "../../src/server/adapters/zotero";

const doi = "10.3389/fcvm.2024.1342379";
const zoteroConfig = { storageDir: "/unused-test-storage", timeoutMs: 5000 };
const crossrefConfig = { baseUrl: new URL("https://crossref.example/"), email: "reader@example.test", timeoutMs: 5000 };
const fixtures = new URL("../fixtures/references/", import.meta.url);

let work: Record<string, unknown>;
let collections: unknown[];
let items: unknown[];
let children: unknown[];

beforeAll(async () => {
  [work, collections, items, children] = await Promise.all([
    "crossref-work.json", "zotero-collections.json", "zotero-items.json", "zotero-children.json",
  ].map(async (name) => JSON.parse(await readFile(new URL(name, fixtures), "utf8"))));
});

describe("Crossref adapter", () => {
  it("resolves the requested DOI, strips inline markup, and keeps supplied metadata", async () => {
    const request = vi.fn<typeof fetch>(async () => Response.json(work));
    const provider = createCrossrefProvider(crossrefConfig, request);

    const metadata = await provider.byDoi(`https://doi.org/${doi.toUpperCase()}`);
    expect(metadata).toMatchObject({
      doi, year: 2024, journal: "Frontiers in Cardiovascular Medicine", pmid: null, pmcid: null,
      title: expect.stringContaining("orthostatic hypotension"),
      authors: expect.arrayContaining(["Jiaman Hu", "Lin Xu"]),
      abstract: expect.stringContaining("examined mortality"),
    });
    expect(metadata?.authors).toHaveLength(14);
    expect(metadata?.abstract).not.toMatch(/<jats:/);
    const [rawUrl, init] = request.mock.calls[0];
    const url = new URL(String(rawUrl));
    expect(url.pathname).toBe(`/works/${doi}`);
    expect(url.searchParams.get("mailto")).toBe("reader@example.test");
    expect(init).toMatchObject({ redirect: "error", signal: expect.any(AbortSignal) });
    expect(init?.method ?? "GET").toBe("GET");
    await expect(provider.byDoi("bad DOI")).resolves.toBeNull();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("returns null for missing or mismatched references and sanitizes provider errors", async () => {
    const request = vi.fn<typeof fetch>()
      .mockImplementationOnce(async () => new Response(null, { status: 404 }))
      .mockImplementationOnce(async () => Response.json(work))
      .mockImplementationOnce(async () => new Response("private remote response", { status: 500 }));
    const provider = createCrossrefProvider(crossrefConfig, request);
    await expect(provider.byDoi(doi)).resolves.toBeNull();
    await expect(provider.byDoi("10.1234/unrelated")).resolves.toBeNull();
    await expect(provider.byDoi(doi)).rejects.toThrow("Crossref returned HTTP 500.");
    await expect(createCrossrefProvider(crossrefConfig, async () => new Response("bad response")).byDoi(doi))
      .rejects.toBeInstanceOf(CrossrefProviderError);
  });
});

describe("read-only Zotero adapter", () => {
  it("paginates the requested local paths without following link headers off loopback", async () => {
    const request = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      const path = url.pathname;
      if (path === "/api/users/0/collections" || path.endsWith("/collections/CARDIO01/items")) {
        const entries = (path.endsWith("/items") ? items : collections);
        const index = Number(url.searchParams.get("start"));
        return Response.json([entries[index]], {
          headers: { "Total-Results": String(entries.length), Link: '<https://remote.example/next>; rel="next"' },
        });
      }
      if (path.endsWith("/items/CARDREF1/children")) return Response.json(children);
      return new Response(null, { status: 404 });
    });
    const provider = createZoteroProvider(zoteroConfig, request);
    await expect(provider.listCollections()).resolves.toEqual([
      { key: "CARDIO01", name: "Cardiology fixtures", parentKey: null },
      { key: "EMPTYCOL", name: "Empty fixtures", parentKey: "CARDIO01" },
    ]);
    const references = await provider.listCollectionItems("CARDIO01");
    expect(references).toHaveLength(2);
    expect(references[0]).toMatchObject({
      key: "CARDREF1", attachmentKey: "CARDPDF1",
      metadata: { doi, pmid: "38682102", pmcid: "PMC11048043", year: 2024 },
    });
    expect(references[1]).toMatchObject({ key: "CARDREF2", attachmentKey: null });
    await expect(provider.listCollectionItems("../OTHER")).resolves.toEqual([]);
    expect(request.mock.calls).toHaveLength(5);
    for (const [input, init] of request.mock.calls) {
      const url = new URL(String(input));
      expect(url.origin).toBe("http://127.0.0.1:23119");
      expect(url.pathname.startsWith("/api/users/0/")).toBe(true);
      expect(url.searchParams.get("limit")).toBe("100");
      expect(init?.method ?? "GET").toBe("GET");
      expect(init?.redirect).toBe("error");
      expect(new Headers(init?.headers).has("authorization")).toBe(false);
    }
  });

  it("distinguishes Reader-disabled and Zotero-disabled or unreachable states", async () => {
    expect(getZoteroProvider({ REFERENCES_PROVIDER: "fake" })).toBeNull();
    const disabled = createZoteroProvider(zoteroConfig, async () => new Response(null, { status: 403 }));
    await expect(disabled.listCollections()).rejects.toThrow("The local API is disabled in Zotero.");
    const unreachable = createZoteroProvider(zoteroConfig, async () => { throw new Error("private network details"); });
    await expect(unreachable.listCollections()).rejects.toBeInstanceOf(ZoteroUnavailableError);
    await expect(unreachable.listCollectionItems("CARDIO01")).rejects.toThrow("Zotero is unavailable.");
    await expect(unreachable.readAttachment("CARDPDF1")).resolves.toBeNull();
  });

  it("reads a Zotero file redirect only under that attachment's real storage directory", async () => {
    const temporary = await mkdtemp(join(tmpdir(), "reader-zotero-fixture-"));
    try {
      const storageDir = join(temporary, "storage");
      const allowed = join(storageDir, "CARDPDF1", "Test paper.pdf");
      const symlinked = join(storageDir, "CARDPDF1", "Alias.pdf");
      const outside = join(temporary, "Outside.pdf");
      const bytes = Buffer.from("%PDF-1.7\nfixture");
      await mkdir(join(storageDir, "CARDPDF1"), { recursive: true });
      await writeFile(allowed, bytes);
      await writeFile(outside, bytes);
      await symlink(outside, symlinked);

      let location = pathToFileURL(allowed).href;
      const request = vi.fn<typeof fetch>(async () => new Response(null, { status: 302, headers: { location } }));
      const provider = createZoteroProvider({ ...zoteroConfig, storageDir }, request);
      await expect(provider.readAttachment("CARDPDF1")).resolves.toEqual(bytes);
      expect(request.mock.calls[0][1]?.redirect).toBe("manual");
      expect(String(request.mock.calls[0][0])).toBe("http://127.0.0.1:23119/api/users/0/items/CARDPDF1/file");

      for (const badLocation of [
        pathToFileURL(outside).href, pathToFileURL(symlinked).href, "https://remote.example/document.pdf",
      ]) {
        location = badLocation;
        await expect(provider.readAttachment("CARDPDF1")).resolves.toBeNull();
      }
      expect(request).toHaveBeenCalledTimes(4);
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  });

  it("rejects non-PDF responses and binaries above the attachment limit", async () => {
    const response = () => new Response("%PDF-1.7\nfixture", {
      headers: { "content-type": "application/pdf", "content-length": String(33 * 1024 * 1024) },
    });
    const oversized = createZoteroProvider(zoteroConfig, async () => response());
    await expect(oversized.readAttachment("CARDPDF1")).resolves.toBeNull();
    const mislabeled = createZoteroProvider(zoteroConfig, async () =>
      new Response("<html>Not a PDF</html>", { headers: { "content-type": "application/pdf" } }));
    await expect(mislabeled.readAttachment("CARDPDF1")).resolves.toBeNull();
  });
});

it("uses only recorded fixture data when both fake references and Zotero are enabled", async () => {
  const env = { REFERENCES_PROVIDER: "fake", ZOTERO_LOCAL_API: "on" };
  await expect(getCrossrefProvider(env).byDoi(doi)).resolves.toMatchObject({ doi });
  await expect(getCrossrefProvider(env).byDoi("10.1234/unknown")).resolves.toBeNull();
  const zotero = getZoteroProvider(env);
  expect(zotero).not.toBeNull();
  await expect(zotero?.listCollectionItems("EMPTYCOL")).resolves.toEqual([]);
  const attached = await zotero?.readAttachment("CARDPDF1");
  expect(Buffer.from(attached ?? []).subarray(0, 5).toString()).toBe("%PDF-");
});
