export type FetchRequest = typeof fetch;

export function requestSignal(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

export function responseLength(value: string | undefined | null): number | undefined {
  return value && /^\d+$/.test(value) ? Number(value) : undefined;
}

export async function boundedText(response: Response, limit: number): Promise<string> {
  if (!response.body) throw new Error("Missing response body.");
  const reader = response.body.getReader();
  try {
    const announced = responseLength(response.headers.get("content-length"));
    if (announced !== undefined && announced > limit) throw new Error("Response is too large.");
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const text: string[] = [];
    let bytes = 0;
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > limit) throw new Error("Response is too large.");
      text.push(decoder.decode(chunk.value, { stream: true }));
    }
    text.push(decoder.decode());
    return text.join("");
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export function settingTime(raw: string | undefined, fallback: number): number {
  if (!raw?.trim()) return fallback;
  const value = Number(raw);
  if (!/^\d+$/.test(raw.trim()) || !Number.isInteger(value) || value < 1 || value > 120_000) {
    throw new Error("Invalid service timeout.");
  }
  return value;
}

export function isEmail(value: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) && value.length <= 254;
}

export function serviceBaseUrl(raw: string): URL {
  const url = new URL(raw);
  // Plain http only reaches a stand-in on this computer, as the tests of the Mac app use.
  const local = url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if ((url.protocol !== "https:" && !local) || url.username || url.password || url.search || url.hash) {
    throw new Error("Invalid service URL.");
  }
  if (!url.pathname.endsWith("/")) url.pathname += "/";
  return url;
}
