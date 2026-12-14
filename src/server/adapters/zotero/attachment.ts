import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { responseLength } from "../literature-http";

const maxBytes = 32 * 1024 * 1024;
const signature = Buffer.from("%PDF-");

async function collectPdf(chunks: AsyncIterable<Uint8Array>, signal: AbortSignal, length?: number) {
  const parts: Uint8Array[] = [];
  let count = 0;
  let checked = false;
  for await (const chunk of chunks) {
    signal.throwIfAborted();
    count += chunk.byteLength;
    if (count > maxBytes) return null;
    parts.push(chunk);
    if (!checked && count >= signature.length) {
      if (!Buffer.concat(parts, signature.length).equals(signature)) return null;
      checked = true;
    }
  }
  return checked && (length === undefined || count === length) ? Buffer.concat(parts, count) : null;
}

async function* responseChunks(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader();
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      yield chunk.value;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

async function readStoredAttachment(location: string, key: string, storageDir: string, signal: AbortSignal) {
  const url = new URL(location);
  if (url.protocol !== "file:" || url.hostname || url.search || url.hash) return null;

  const original = fileURLToPath(url);
  const root = await realpath(storageDir);
  const parent = join(root, key);
  if (dirname(original) !== parent && dirname(original) !== join(storageDir, key)) return null;
  const path = await realpath(original);
  if (dirname(path) !== parent || !path.toLowerCase().endsWith(".pdf")) return null;

  signal.throwIfAborted();
  // Refuse a symlink leaf even if the file changes after the realpath check.
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size < signature.length || info.size > maxBytes) return null;
    const stream = file.createReadStream({ autoClose: false, end: maxBytes, signal });
    return await collectPdf(stream, signal, info.size);
  } finally {
    await file.close();
  }
}

export async function getZoteroPdf(
  response: Response, key: string, storageDir: string, signal: AbortSignal,
): Promise<Uint8Array | null> {
  try {
    if (response.status === 302) {
      const location = response.headers.get("location");
      return location ? await readStoredAttachment(location, key, storageDir, signal) : null;
    }
    if (response.status !== 200 || !response.body) return null;

    const contentType = response.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
    if (contentType !== "application/pdf" && contentType !== "application/octet-stream") return null;
    const length = responseLength(response.headers.get("content-length"));
    if (length !== undefined && (length < signature.length || length > maxBytes)) return null;
    return await collectPdf(responseChunks(response.body), signal, length);
  } catch {
    return null;
  } finally {
    if (response.body && !response.body.locked) await response.body.cancel().catch(() => undefined);
  }
}
