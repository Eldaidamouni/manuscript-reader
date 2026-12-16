import type { ZodType } from "zod";

export async function fetchReader(url: string, init?: RequestInit) {
  try {
    const response = await fetch(url, init);
    // Only a shared Reader answers 401. The session ended, so nothing on this page can work.
    if (response.status === 401) window.location.assign("/sign-in");
    return response;
  } catch (error) {
    if (init?.signal?.aborted) throw error;
    throw new Error("Could not contact Reader. Check that the local server is running.");
  }
}

/** Reader's own message, with the name a page can act on when the server sends one (such as asking permission). */
export class ReaderRequestError extends Error {
  constructor(message: string, readonly code?: string) {
    super(message);
  }
}

export async function libraryRequest<Value>(url: string, schema: ZodType<Value>, init?: RequestInit): Promise<Value> {
  const response = await fetchReader(url, init);
  const data: unknown = await response.json().catch(() => undefined);
  if (!response.ok) {
    const error = typeof data === "object" && data !== null && "error" in data ? data.error : null;
    const code = typeof data === "object" && data !== null && "code" in data && typeof data.code === "string" ? data.code : undefined;
    if (typeof error === "string") throw new ReaderRequestError(error, code);
    if (response.status === 404) throw new Error("Reader could not find this item.");
    throw new Error("Reader could not complete the request.");
  }
  const parsed = schema.safeParse(data);
  if (!parsed.success) throw new Error("Reader received an unexpected response. Try again.");
  return parsed.data;
}

export function libraryJson(method: "POST" | "PATCH" | "PUT", data: object): RequestInit {
  return { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(data) };
}
