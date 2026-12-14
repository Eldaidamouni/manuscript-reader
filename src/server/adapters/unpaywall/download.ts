import { lookup } from "node:dns/promises";
import { request } from "node:https";
import type { IncomingHttpHeaders } from "node:http";
import { BlockList, isIP } from "node:net";
import { responseLength } from "../literature-http";

interface Destination {
  address: string;
  family: number;
}

interface PdfResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: AsyncIterable<Uint8Array>;
  close(): void;
}

export interface PdfDownloadTransport {
  resolve(hostname: string): Promise<Destination[]>;
  request(url: URL, address: Destination, signal: AbortSignal): Promise<PdfResponse>;
}

const ipv4Reserved = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) ipv4Reserved.addSubnet(address, prefix, "ipv4");

const ipv6Global = new BlockList();
ipv6Global.addSubnet("2000::", 3, "ipv6");
const ipv6Reserved = new BlockList();
for (const [address, prefix] of [
  ["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20],
] as const) ipv6Reserved.addSubnet(address, prefix, "ipv6");

export function publicDestination({ address, family }: Destination): boolean {
  if (address.includes("%") || isIP(address) !== family) return false;
  if (family === 4) return !ipv4Reserved.check(address, "ipv4");
  return family === 6 && ipv6Global.check(address, "ipv6") && !ipv6Reserved.check(address, "ipv6");
}

function publicHostname(url: URL): boolean {
  const host = url.hostname.toLowerCase();
  return url.protocol === "https:" && !url.port && !url.username && !url.password
    && host.length <= 253
    && /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(host)
    && !/\.(?:localhost|local|internal|arpa)$/.test(host)
    && !isIP(host);
}

const network: PdfDownloadTransport = {
  resolve: (hostname) => lookup(hostname, { all: true }),
  request(url, destination, signal) {
    return new Promise((resolve, reject) => {
      const outgoing = request(url, {
        method: "GET",
        agent: false,
        family: destination.family,
        rejectUnauthorized: true,
        // Keep the original hostname for Host, SNI, and certificate validation.
        // Never resolve it again between the public-address check and connection.
        lookup: (_hostname, options, callback) => {
          if (options.all) callback(null, [destination]);
          else callback(null, destination.address, destination.family);
        },
        // Some archives answer 404 unless any type is accepted. The reply is still checked to be a PDF.
        headers: { accept: "application/pdf, application/octet-stream;q=0.9, */*;q=0.1" },
        signal,
      }, (response) => {
        resolve({
          status: response.statusCode ?? 0, headers: response.headers, body: response,
          close: () => { response.destroy(); },
        });
      });
      outgoing.once("error", reject);
      outgoing.end();
    });
  },
};

async function pinnedDestination(hostname: string, signal: AbortSignal, transport: PdfDownloadTransport) {
  signal.throwIfAborted();
  const records = await new Promise<Destination[]>((resolve, reject) => {
    const cancel = () => reject(signal.reason);
    signal.addEventListener("abort", cancel, { once: true });
    void transport.resolve(hostname).then(resolve, reject).finally(() => signal.removeEventListener("abort", cancel));
  });
  signal.throwIfAborted();
  if (!records.length || !records.every(publicDestination)) return null;
  return records.find(({ family }) => family === 4) ?? records[0];
}

export const maxPdfBytes = 32 * 1024 * 1024;
const signature = Buffer.from("%PDF-");
const redirectStatuses = new Set([301, 302, 303, 307, 308]);

async function readPdf(response: PdfResponse, signal: AbortSignal, byteLimit: number): Promise<Uint8Array | null> {
  const type = response.headers["content-type"]?.split(";", 1)[0].trim().toLowerCase();
  const length = responseLength(response.headers["content-length"]);
  if (response.status !== 200 || !["application/pdf", "application/octet-stream", "binary/octet-stream"].includes(type ?? "")
      || (length !== undefined && (length < signature.length || length > byteLimit))) return null;

  const parts: Buffer[] = [];
  let size = 0;
  let checkedSignature = false;
  for await (const chunk of response.body) {
    signal.throwIfAborted();
    size += chunk.byteLength;
    if (size > byteLimit) return null;
    parts.push(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));
    if (!checkedSignature && size >= signature.length) {
      if (!Buffer.concat(parts, signature.length).equals(signature)) return null;
      checkedSignature = true;
    }
  }
  if (!checkedSignature || (length !== undefined && length !== size)) return null;
  return Buffer.concat(parts, size);
}

export async function downloadPublicPdf(
  initialUrl: string,
  signal: AbortSignal,
  transport = network,
  byteLimit = maxPdfBytes,
): Promise<Uint8Array | null> {
  try {
    let url = new URL(initialUrl);
    for (let redirects = 0; redirects <= 4; redirects += 1) {
      if (!publicHostname(url)) return null;
      const address = await pinnedDestination(url.hostname, signal, transport);
      if (!address) return null;
      const response = await transport.request(url, address, signal);
      try {
        if (!redirectStatuses.has(response.status)) return await readPdf(response, signal, byteLimit);
        if (!response.headers.location) return null;
        url = new URL(response.headers.location, url);
      } finally {
        response.close();
      }
    }
  } catch {
    // The queue entry can be used even when a PDF cannot be attached.
  }
  return null;
}
