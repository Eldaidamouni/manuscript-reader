import { expect, it, vi } from "vitest";
import { createPmcProvider, getPmcProvider } from "../../src/server/adapters/pmc";
import { downloadPublicPdf, type PdfDownloadTransport } from "../../src/server/adapters/unpaywall/download";

const baseUrl = new URL("https://store.example/");
const pdf = new TextEncoder().encode("%PDF-1.7 article");
const entry = (name: string, changes: object = {}) => ({
  doi: "10.1000/ABC", is_manuscript: false, pdf_url: `s3://store/${name}.pdf`,
  media_urls: [`s3://store/${name}-s001.pdf`], ...changes,
});

function store(versions: Record<string, object>) {
  const request = vi.fn(async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.search) return new Response(`<L><Prefix>PMC12.</Prefix>${Object.keys(versions).map((name) => `<CommonPrefixes><Prefix>${name}/</Prefix></CommonPrefixes>`).join("")}</L>`);
    const found = versions[url.pathname.split("/")[1]];
    return found ? Response.json(found) : new Response("", { status: 404 });
  });
  const download = vi.fn(async () => pdf);
  return { request, download, provider: createPmcProvider({ baseUrl, timeoutMs: 1000 }, request as typeof fetch, download) };
}
const article = { pmcid: "PMC12", doi: "10.1000/abc" };

it("downloads the published article, not its supplement or manuscript", async () => {
  const { provider, request, download } = store({
    "PMC12.1": entry("PMC12.1"), "PMC12.2": entry("PMC12.2", { is_manuscript: true }), "PMC12.3": entry("PMC12.3", { pdf_url: undefined }),
  });
  expect(await provider.findPdf(article)).toEqual(pdf);
  expect(download.mock.calls).toEqual([["https://store.example/PMC12.1/PMC12.1.pdf", expect.any(AbortSignal)]]);
  expect(String(request.mock.calls[0][0])).toBe("https://store.example/?list-type=2&prefix=PMC12.&delimiter=%2F");
});

it.each([
  ["no stored version", {}],
  ["another article's DOI", { "PMC12.1": entry("PMC12.1", { doi: "10.1000/other" }) }],
  ["another article's number", { "PMC123.1": entry("PMC123.1") }],
  ["unreadable details", { "PMC12.1": { pdf_url: 3 } }],
])("returns nothing for %s", async (_name, versions) => {
  const { provider, download } = store(versions);
  expect(await provider.findPdf(article)).toBeNull();
  expect(download).not.toHaveBeenCalled();
});

it("rejects a malformed number before any request and stays off without NCBI lookup", async () => {
  const { provider, request } = store({});
  expect(await provider.findPdf({ pmcid: "PMC1/../x", doi: null })).toBeNull();
  expect(request).not.toHaveBeenCalled();
  expect(getPmcProvider({})).toBeNull();
  expect(getPmcProvider({ NCBI_EMAIL: "a@example.test" })).not.toBeNull();
  expect(() => getPmcProvider({ NCBI_EMAIL: "a@example.test", PMC_BASE_URL: "http://store.example" })).toThrow(/PMC_BASE_URL/);
});

it("accepts the store's file type but still requires a PDF", async () => {
  const transport = (body: string): PdfDownloadTransport => ({
    resolve: async () => [{ address: "93.184.216.34", family: 4 }],
    request: async () => ({ status: 200, headers: { "content-type": "binary/octet-stream" }, body: (async function* () { yield new TextEncoder().encode(body); })(), close: () => undefined }),
  });
  const { signal } = new AbortController();
  expect(await downloadPublicPdf("https://store.example/a.pdf", signal, transport("%PDF-1.7"))).not.toBeNull();
  expect(await downloadPublicPdf("https://store.example/a.pdf", signal, transport("<html></html>"))).toBeNull();
});
