import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

const fixtures = new URL("../fixtures/", import.meta.url);

async function serve(port: number, handle: (url: URL, response: ServerResponse, request: IncomingMessage, body: string) => Promise<void> | void) {
  const requests: string[] = [];
  const bodies: string[] = [];
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    requests.push(url.pathname + url.search);
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk)).on("end", () => {
      const body = Buffer.concat(chunks).toString();
      bodies.push(body);
      // The body is read once, here. Handlers get it as text.
      Promise.resolve(handle(url, response, request, body)).catch(() => response.writeHead(500).end());
    });
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", resolve); });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("The stand-in did not start.");
  return {
    url: `http://127.0.0.1:${address.port}/`, requests, bodies,
    stop: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }),
  };
}

/** Read a request's form body, which is how Reader sends E-utilities parameters. */
function formOf(body: string, url: URL) {
  const form = new URLSearchParams(body);
  for (const [key, value] of url.searchParams) if (!form.has(key)) form.set(key, value);
  return form;
}

/** A made-up article for positions after the recorded 20. */
function standInArticle(pmid: string, position: number) {
  return `<PubmedArticle><MedlineCitation><PMID Version="1">${pmid}</PMID><Article>` +
    `<Journal><JournalIssue><PubDate><Year>${2000 + (position % 25)}</Year></PubDate></JournalIssue><Title>Stand-in Journal</Title></Journal>` +
    `<ArticleTitle>Stand-in article ${position}</ArticleTitle>` +
    `<Abstract><AbstractText>Synthetic record ${position} for offline paging tests.</AbstractText></Abstract>` +
    `</Article></MedlineCitation></PubmedArticle>`;
}

/**
 * NCBI's E-utilities, answered from the recorded fixtures. PubMed has `total` articles for any search:
 * the recorded 20 first, then made-up ones, paged by `retstart` and `retmax` as PubMed does.
 */
export async function startPubMed({ total = 20 }: { total?: number } = {}) {
  const recorded: { esearchresult: { idlist: string[] } } = JSON.parse(await readFile(new URL("literature/esearch.json", fixtures), "utf8"));
  const records = await readFile(new URL("literature/efetch.xml", fixtures), "utf8");
  const articles = new Map([...records.matchAll(/<PubmedArticle>[\s\S]*?<\/PubmedArticle>/g)]
    .map(([article]) => [/<PMID[^>]*>(\d+)<\/PMID>/.exec(article)?.[1] ?? "", article]));
  const pmidAt = (position: number) => recorded.esearchresult.idlist[position - 1] ?? String(950000000000 + position);
  return serve(0, async (url, response, _request, body) => {
    const name = url.pathname.split("/").pop();
    const form = formOf(body, url);
    if (name === "esearch.fcgi") {
      const start = Number(form.get("retstart") ?? 0);
      const size = Number(form.get("retmax") ?? 20);
      const end = Math.min(total, start + size);
      const idlist = Array.from({ length: Math.max(0, end - start) }, (_, index) => pmidAt(start + index + 1));
      response.writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ esearchresult: { count: String(total), retstart: String(start), retmax: String(idlist.length), idlist } }));
      return;
    }
    if (name === "efetch.fcgi") {
      const ids = (form.get("id") ?? "").split(",").filter(Boolean);
      const body = ids.map((id) => articles.get(id) ?? standInArticle(id, Number(id) - 950000000000)).join("\n");
      response.writeHead(200, { "content-type": "text/xml" }).end(`<?xml version="1.0" encoding="utf-8"?>\n<PubmedArticleSet>${body}</PubmedArticleSet>`);
      return;
    }
    if (name === "elink.fcgi") {
      response.writeHead(200).end(await readFile(new URL("literature/elink.xml", fixtures)));
      return;
    }
    response.writeHead(404).end();
  });
}

/** Zotero's local API on its usual port, answered from the recorded fixtures. */
export function startZotero() {
  const paths: Record<string, string> = {
    "/api/users/0/collections": "zotero-collections.json",
    "/api/users/0/collections/CARDIO01/items": "zotero-items.json",
    "/api/users/0/items/CARDREF1/children": "zotero-children.json",
  };
  return serve(23119, async (url, response) => {
    if (url.pathname === "/api/users/0/items/CARDPDF1/file") {
      response.writeHead(200, { "content-type": "application/pdf" }).end(await readFile(new URL("cardiology.pdf", fixtures)));
      return;
    }
    const file = paths[url.pathname];
    if (!file) { response.writeHead(404).end(); return; }
    response.writeHead(200, { "content-type": "application/json" }).end(await readFile(new URL(`references/${file}`, fixtures)));
  });
}

/** Any other outside service: answers nothing, so no test reaches the internet. */
export function startNowhere() {
  return serve(0, (_url, response) => { response.writeHead(404).end(); });
}

/** A model server on this computer, such as Ollama, through its OpenAI-compatible API. */
export function startLocalModel() {
  return serve(0, (url, response) => {
    if (url.pathname === "/v1/models") {
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: "llama3.2" }] }));
      return;
    }
    if (url.pathname !== "/v1/chat/completions") { response.writeHead(404).end(); return; }
    const chunks = [
      { choices: [{ delta: { content: "The cohort was followed for 6.2 years [p.1]." } }] },
      { choices: [{ delta: {}, finish_reason: "stop" }] },
      { choices: [], usage: { prompt_tokens: 900, completion_tokens: 20 } },
    ];
    response.writeHead(200, { "content-type": "text/event-stream" })
      .end(chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n");
  });
}
