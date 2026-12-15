import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

const fixtures = new URL("../fixtures/", import.meta.url);

async function serve(port: number, handle: (url: URL, response: ServerResponse, request: IncomingMessage) => Promise<void> | void) {
  const requests: string[] = [];
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    requests.push(url.pathname + url.search);
    Promise.resolve(handle(url, response, request)).catch(() => response.writeHead(500).end());
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", resolve); });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("The stand-in did not start.");
  return {
    url: `http://127.0.0.1:${address.port}/`, requests,
    stop: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }),
  };
}

/** NCBI's E-utilities, answered from the recorded fixtures. */
export function startPubMed() {
  return serve(0, async (url, response) => {
    const name = url.pathname.split("/").pop();
    if (name === "esearch.fcgi" && url.searchParams.get("retmax") === "0") {
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ esearchresult: { count: "20" } }));
      return;
    }
    const file = { "esearch.fcgi": "esearch.json", "efetch.fcgi": "efetch.xml", "elink.fcgi": "elink.xml" }[name ?? ""];
    if (!file) { response.writeHead(404).end(); return; }
    response.writeHead(200).end(await readFile(new URL(`literature/${file}`, fixtures)));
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
