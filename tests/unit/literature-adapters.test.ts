import { readFile } from "node:fs/promises";
import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  createPubMedProvider, getPubMedProvider, PubMedProviderError, RollingRequestLimiter,
} from "../../src/server/adapters/pubmed";
import { parsePubMedRecords } from "../../src/server/adapters/pubmed/xml";
import { createUnpaywallProvider, getUnpaywallProvider } from "../../src/server/adapters/unpaywall";
import {
  downloadPublicPdf, publicDestination, type PdfDownloadTransport,
} from "../../src/server/adapters/unpaywall/download";

const doi = "10.3389/fcvm.2024.1342379";
const pmid = "38682102";
const fixtureDir = new URL("../fixtures/literature/", import.meta.url);
const origin = new URL("https://eutils.example/entrez/eutils/");
let searchResponse: string;
let recordsResponse: string;
let similarResponse: string;
let unpaywallResponse: string;

beforeAll(async () => {
  [searchResponse, recordsResponse, similarResponse, unpaywallResponse] = await Promise.all(
    ["esearch.json", "efetch.xml", "elink.xml", "unpaywall.json"]
      .map((file) => readFile(new URL(file, fixtureDir), "utf8")),
  );
});

describe("PubMed adapter contract", () => {
  it("runs ESearch, EFetch, and ELink behind one limiter and returns records in requested order", async () => {
    const request = vi.fn<typeof fetch>(async (url) => {
      const utility = new URL(String(url)).pathname.split("/").at(-1);
      if (utility === "esearch.fcgi") {
        const { esearchresult } = JSON.parse(searchResponse);
        [esearchresult.idlist[1], esearchresult.idlist[2]] = [esearchresult.idlist[2], esearchresult.idlist[1]];
        return Response.json({ esearchresult });
      }
      if (utility === "elink.fcgi") return new Response(similarResponse);
      return new Response(recordsResponse);
    });
    const limiter = new RollingRequestLimiter(10);
    const gate = vi.spyOn(limiter, "run");
    const provider = createPubMedProvider({
      baseUrl: origin, email: "reader@example.test", tool: "reader_test", apiKey: "test-key", timeoutMs: 5000,
    }, request, limiter);

    const records = await provider.search('orthostatic hypotension[Title/Abstract] AND "cohort study"');
    expect(records).toHaveLength(20);
    expect(records[0]).toMatchObject({
      pmid, doi, pmcid: "PMC11048043", year: 2024, journal: "Frontiers in Cardiovascular Medicine",
      authors: expect.arrayContaining(["Jiaman Hu", "Lin Xu"]),
      abstract: expect.stringMatching(/^BACKGROUND: /),
    });
    expect(records[0].authors).toHaveLength(14);
    expect(records.slice(1, 3).map((record) => record.pmid)).toEqual(["900000000002", "900000000001"]);
    expect(records[2]).toMatchObject({
      title: "Offline fixture record 01 with inline markup & escaped text", year: 2023,
      authors: ["Reader Fixture Group"], pmcid: null, doi: null,
      abstract: "Synthetic search record for offline application verification.\n\nNOTE: It contains no clinical findings.",
    });
    const similar = await provider.similar(pmid);
    expect(similar).toHaveLength(19);
    expect(similar[0].pmid).toBe("900000000001");
    expect(similar.some((record) => record.pmid === pmid || record.pmid === "900000000999")).toBe(false);
    await expect(provider.byPmid(pmid)).resolves.toEqual(records[0]);
    await expect(provider.byPmid("abc")).resolves.toBeNull();

    expect(gate).toHaveBeenCalledTimes(5);
    expect(request.mock.calls.map(([url]) => new URL(String(url)).pathname.split("/").at(-1)))
      .toEqual(["esearch.fcgi", "efetch.fcgi", "elink.fcgi", "efetch.fcgi", "efetch.fcgi"]);
    for (const [url, init] of request.mock.calls) {
      expect(new URL(String(url)).search).toBe("");
      expect(init).toMatchObject({ method: "POST", redirect: "error", signal: expect.any(AbortSignal) });
      expect(init?.body).toBeInstanceOf(URLSearchParams);
      expect(Object.fromEntries(init?.body as URLSearchParams)).toMatchObject({
        tool: "reader_test", email: "reader@example.test", api_key: "test-key",
      });
    }
    expect(Object.fromEntries(request.mock.calls[0][1]?.body as URLSearchParams))
      .toMatchObject({ db: "pubmed", retmax: "20", sort: "relevance", retmode: "json" });
    expect(Object.fromEntries(request.mock.calls[2][1]?.body as URLSearchParams))
      .toMatchObject({ id: pmid, db: "pubmed", dbfrom: "pubmed", cmd: "neighbor_score", linkname: "pubmed_pubmed" });
  });

  it("does not fetch records for an empty search and omits the API key in unkeyed requests", async () => {
    const request = vi.fn<typeof fetch>(async () => Response.json({ esearchresult: { idlist: [] } }));
    const provider = createPubMedProvider({ baseUrl: origin, email: "a@example.test", tool: "reader", timeoutMs: 500 }, request);
    await expect(provider.search("not found")).resolves.toEqual([]);
    expect(request).toHaveBeenCalledTimes(1);
    expect((request.mock.calls[0][1]?.body as URLSearchParams).has("api_key")).toBe(false);
  });

  it("fetches a long list in parts and keeps its order", async () => {
    const ids = Array.from({ length: 250 }, (_, index) => String(1000 + index));
    const sent: number[] = [];
    const request = vi.fn<typeof fetch>(async (_url, init) => {
      const form = init?.body as URLSearchParams;
      if (form.has("term")) return Response.json({ esearchresult: { idlist: ids } });
      const part = form.get("id")?.split(",") ?? [];
      sent.push(part.length);
      return new Response(`<PubmedArticleSet>${part.reverse().map((id) => `<PubmedArticle><MedlineCitation><PMID>${id}</PMID><Article><ArticleTitle>Study ${id}</ArticleTitle></Article></MedlineCitation></PubmedArticle>`).join("")}</PubmedArticleSet>`);
    });
    const provider = createPubMedProvider({ baseUrl: origin, email: "a@example.test", tool: "reader", timeoutMs: 500 }, request, new RollingRequestLimiter(10));
    expect((await provider.search("troponin", undefined, 300)).map((record) => record.pmid)).toEqual(ids);
    expect(sent).toEqual([100, 100, 50]);
  });

  it("reads one page of a search and PubMed's total from the same esearch", async () => {
    const ids = Array.from({ length: 20 }, (_, index) => String(5000 + index));
    const request = vi.fn<typeof fetch>(async (_url, init) => {
      const form = init?.body as URLSearchParams;
      if (form.has("term")) return Response.json({ esearchresult: { idlist: ids, count: "1234" } });
      // efetch leaves one PMID out; the next page must still start after it.
      const part = (form.get("id")?.split(",") ?? []).filter((id) => id !== "5003");
      return new Response(`<PubmedArticleSet>${part.map((id) => `<PubmedArticle><MedlineCitation><PMID>${id}</PMID><Article><ArticleTitle>Study ${id}</ArticleTitle></Article></MedlineCitation></PubmedArticle>`).join("")}</PubmedArticleSet>`);
    });
    const provider = createPubMedProvider({ baseUrl: origin, email: "a@example.test", tool: "reader", timeoutMs: 500 }, request, new RollingRequestLimiter(10));
    const page = await provider.page("troponin", 40);
    expect(page.total).toBe(1234);
    expect(page.next).toBe(60);
    expect(page.records.map((record) => record.pmid)).toEqual(ids.filter((id) => id !== "5003"));
    expect(request).toHaveBeenCalledTimes(2);
    expect(Object.fromEntries(request.mock.calls[0][1]?.body as URLSearchParams))
      .toMatchObject({ db: "pubmed", term: "troponin", retstart: "40", retmax: "20", sort: "relevance", retmode: "json" });

    request.mockImplementation(async () => Response.json({ esearchresult: { idlist: [], count: "40" } }));
    await expect(provider.page("troponin", 40)).resolves.toEqual({ total: 40, next: 40, records: [] });
    expect(request).toHaveBeenCalledTimes(3);
  });

  it("tries again when PubMed has a passing server error (502, 503, 504), then explains (M72)", async () => {
    const down = (status: number) => new Response("", { status });
    const replies = [down(502), down(503), Response.json({ esearchresult: { idlist: [], count: "4" } })];
    const request = vi.fn<typeof fetch>(async () => replies.shift() ?? down(504));
    const pause = vi.fn<(milliseconds: number, signal?: AbortSignal) => Promise<void>>(async () => undefined);
    const provider = createPubMedProvider(
      { baseUrl: origin, email: "a@example.test", tool: "reader", timeoutMs: 500 }, request, new RollingRequestLimiter(10), pause,
    );
    await expect(provider.count("cohort")).resolves.toBe(4);
    await expect(provider.count("cohort")).rejects.toThrow("PubMed returned HTTP 504.");
    expect(request).toHaveBeenCalledTimes(7);
  });

  it("waits and tries again when PubMed is busy, then explains", async () => {
    const busy = (after?: string) => new Response("", { status: 429, headers: after ? { "retry-after": after } : {} });
    const replies = [busy("2"), busy(), Response.json({ esearchresult: { idlist: [], count: "7" } })];
    const request = vi.fn<typeof fetch>(async () => replies.shift() ?? busy("600"));
    const pause = vi.fn<(milliseconds: number, signal?: AbortSignal) => Promise<void>>(async () => undefined);
    const provider = createPubMedProvider(
      { baseUrl: origin, email: "a@example.test", tool: "reader", timeoutMs: 500 }, request, new RollingRequestLimiter(10), pause,
    );
    await expect(provider.count("troponin")).resolves.toBe(7);
    expect(pause.mock.calls.map(([milliseconds]) => milliseconds)).toEqual([2000, 2000]);
    await expect(provider.count("troponin")).rejects.toThrow("PubMed is busy. Wait a minute, then try again.");
    expect(request).toHaveBeenCalledTimes(7);
    // A long wait is shortened, so the screen does not hang.
    expect(pause).toHaveBeenLastCalledWith(5000, undefined);
  });

  it("fails closed on malformed or unsafe XML and sanitizes upstream errors", async () => {
    expect(() => parsePubMedRecords("<PubmedArticleSet><PubmedArticle></PubmedArticleSet>")).toThrow();
    expect(() => parsePubMedRecords('<!DOCTYPE PubmedArticleSet [<!ENTITY test "invalid">]><PubmedArticleSet/>')).toThrow();
    const provider = createPubMedProvider(
      { baseUrl: origin, email: "a@example.test", tool: "reader", apiKey: "invalid", timeoutMs: 1000 },
      async () => new Response("<ERROR>upstream private diagnostic</ERROR>"),
    );
    await expect(provider.byPmid(pmid)).rejects.toThrow(PubMedProviderError);
    await expect(provider.byPmid(pmid)).rejects.toThrow("PubMed could not complete the request.");
    expect(getPubMedProvider({})).toBeNull();
  });
});

describe("rolling PubMed request windows", () => {
  it.each([3, 10])("permits no more than %i concurrent request starts per rolling second", async (limit) => {
    let now = 0;
    const sleepers: { until: number; release: () => void }[] = [];
    const limiter = new RollingRequestLimiter(limit, {
      now: () => now,
      sleep: (milliseconds) => new Promise<void>((release) => sleepers.push({ until: now + milliseconds, release })),
    });
    const starts: number[] = [];
    const pending = Array.from({ length: limit * 2 + 1 }, () => limiter.run(() => starts.push(now)));
    async function advance(time: number) {
      now = time;
      const due = sleepers.filter(({ until }) => until <= now);
      for (const entry of due) {
        sleepers.splice(sleepers.indexOf(entry), 1);
        entry.release();
      }
      await Promise.resolve();
      await Promise.resolve();
    }
    await advance(0);
    expect(starts).toHaveLength(limit);
    await advance(999);
    expect(starts).toHaveLength(limit);
    await advance(1000);
    expect(starts).toHaveLength(limit * 2);
    await advance(1999);
    expect(starts).toHaveLength(limit * 2);
    await advance(2000);
    await Promise.all(pending);

    const maxStartsPerWindow = Math.max(...starts.map((time) =>
      starts.filter((start) => start >= time && start < time + 1000).length));
    expect(maxStartsPerWindow).toBe(limit);
  });
});

describe("Unpaywall lookups and restricted downloads", () => {
  it.each([
    ["the published file first", true, [{ url_for_pdf: "https://archive.example/am.pdf", version: "acceptedVersion" }, { url_for_pdf: "https://journal.example/a.pdf", version: "publishedVersion" }], { free: true, url: "https://journal.example/a.pdf", pdf: true }],
    ["a page when there is no file", true, [{ url_for_pdf: null, url: "https://journal.example/a", version: "publishedVersion" }], { free: true, url: "https://journal.example/a", pdf: false }],
    ["nothing for an unsafe address", true, [{ url_for_pdf: "javascript:alert(1)", url: "file:///a" }], { free: true, url: null, pdf: false }],
    ["that a paper is not free", false, [], { free: false, url: null, pdf: false }],
  ])("locates %s", async (_name, isOa, locations, expected) => {
    const provider = createUnpaywallProvider({ baseUrl: new URL("https://api.unpaywall.example/v2/"), email: "a@example.test", timeoutMs: 500 },
      async () => Response.json({ doi: "10.1000/a", is_oa: isOa, oa_locations: locations }));
    expect(await provider.locate("10.1000/A")).toEqual(expected);
    expect(await provider.locate("10.1000/other")).toBeNull();
  });

  it("uses the configured email and downloads only a matching DOI's direct OA PDF", async () => {
    const request = vi.fn<typeof fetch>(async () => new Response(unpaywallResponse));
    const bytes = Buffer.from("%PDF-1.7\nfixture");
    const download = vi.fn(async () => bytes);
    const provider = createUnpaywallProvider({
      baseUrl: new URL("https://api.unpaywall.example/v2/"), email: "reader@example.test", timeoutMs: 500,
    }, request, download);

    await expect(provider.findPdf(doi.toUpperCase())).resolves.toEqual(bytes);
    const [url, init] = request.mock.calls[0];
    expect(new URL(String(url)).pathname).toBe(`/v2/${doi}`);
    expect(new URL(String(url)).searchParams.get("email")).toBe("reader@example.test");
    expect(init?.redirect).toBe("error");
    expect(download).toHaveBeenCalledTimes(1);
    expect(download.mock.calls[0]).toBeDefined();
    await expect(provider.findPdf("10.1234/another-paper")).resolves.toBeNull();
    await expect(provider.findPdf("not a DOI")).resolves.toBeNull();
    expect(download).toHaveBeenCalledTimes(1);
  });

  it("accepts public addresses and rejects loopback, private, reserved and scoped addresses", () => {
    expect(publicDestination({ address: "1.1.1.1", family: 4 })).toBe(true);
    expect(publicDestination({ address: "2606:4700:4700::1111", family: 6 })).toBe(true);
    for (const address of ["0.0.0.0", "10.0.0.1", "100.64.0.1", "127.0.0.1", "169.254.0.1", "172.31.0.1", "192.168.0.1", "224.0.0.1"]) {
      expect(publicDestination({ address, family: 4 })).toBe(false);
    }
    for (const address of ["::1", "::ffff:127.0.0.1", "2001:db8::1", "3fff::1", "fc00::1", "fe80::1%lo0"]) {
      expect(publicDestination({ address, family: 6 })).toBe(false);
    }
  });

  function response(
    chunks: Uint8Array[] = [Buffer.from("%PDF-1.7\nfixture")],
    status = 200,
    headers = { "content-type": "application/pdf" } as Record<string, string>,
  ) {
    return { status, headers, body: (async function* () { yield* chunks; })(), close: vi.fn() };
  }

  it("uses only the validated DNS address on each redirect hop", async () => {
    const redirects = response([], 302, { location: "https://repository.example/article.pdf" });
    const good = response();
    const resolve = vi.fn<PdfDownloadTransport["resolve"]>(async (host) =>
      [{ address: host === "journal.example" ? "1.1.1.1" : "8.8.8.8", family: 4 }]);
    const request = vi.fn<PdfDownloadTransport["request"]>(async (url) => url.hostname === "journal.example" ? redirects : good);
    const pdf = await downloadPublicPdf("https://journal.example/file.pdf", new AbortController().signal, { resolve, request });
    expect(Buffer.from(pdf ?? []).toString()).toBe("%PDF-1.7\nfixture");
    expect(resolve.mock.calls.map(([host]) => host)).toEqual(["journal.example", "repository.example"]);
    expect(request.mock.calls.map(([url, address]) => [url.hostname, address.address]))
      .toEqual([["journal.example", "1.1.1.1"], ["repository.example", "8.8.8.8"]]);
    expect(redirects.close).toHaveBeenCalledOnce();
    expect(good.close).toHaveBeenCalledOnce();
  });

  it("blocks disallowed destinations before connecting, including mixed public and private DNS answers", async () => {
    const request = vi.fn<PdfDownloadTransport["request"]>(async () => response());
    const resolve = vi.fn<PdfDownloadTransport["resolve"]>(async () => [
      { address: "1.1.1.1", family: 4 }, { address: "127.0.0.1", family: 4 },
    ]);
    const signal = new AbortController().signal;
    const transport = { resolve, request };
    const disallowed = [
      "http://journal.example/file.pdf", "https://journal.example:444/file.pdf",
      "https://a:b@journal.example/file.pdf", "https://localhost/file.pdf", "https://127.0.0.1/file.pdf",
    ];
    for (const url of disallowed) {
      await expect(downloadPublicPdf(url, signal, transport)).resolves.toBeNull();
    }
    expect(resolve).not.toHaveBeenCalled();
    await expect(downloadPublicPdf("https://journal.example/file.pdf", signal, transport)).resolves.toBeNull();
    expect(resolve).toHaveBeenCalledOnce();
    expect(request).not.toHaveBeenCalled();
  });

  it("rejects HTML, invalid signatures and streams that exceed the byte budget", async () => {
    const resolve: PdfDownloadTransport["resolve"] = async () => [{ address: "1.1.1.1", family: 4 }];
    const invalid = [
      response([Buffer.from("%PDF-pretend")], 200, { "content-type": "text/html" }),
      response([Buffer.from("not a PDF")]),
      response([Buffer.from("%PDF-"), Buffer.alloc(100)]),
      response([Buffer.from("%PDF-")], 200, { "content-type": "application/pdf", "content-length": "105" }),
    ];
    for (const fixture of invalid) {
      await expect(downloadPublicPdf("https://journal.example/file.pdf", new AbortController().signal, {
        resolve, request: async () => fixture,
      }, 32)).resolves.toBeNull();
      expect(fixture.close).toHaveBeenCalledOnce();
    }
  });
});

it("uses only local fixture data in fake mode", async () => {
  const env = { LITERATURE_PROVIDER: "fake" };
  const pubmed = getPubMedProvider(env);
  const unpaywall = getUnpaywallProvider(env);
  const records = await pubmed?.search("orthostatic hypotension");
  expect(records).toHaveLength(20);
  await expect(pubmed?.search("unrelated search")).resolves.toEqual([]);
  await expect(pubmed?.byPmid(pmid)).resolves.toMatchObject({ pmid, doi });
  await expect(pubmed?.similar(pmid)).resolves.toHaveLength(19);
  expect(Buffer.from(await unpaywall?.findPdf(doi) ?? []).subarray(0, 5).toString()).toBe("%PDF-");
  await expect(unpaywall?.findPdf("10.1234/unavailable")).resolves.toBeNull();
});
