import { z } from "zod";
import type { AskInput } from "../shared/ai";
import { fetchReader, libraryJson } from "./libraryRequest";

export const aiSettingsKey = ["ai-settings"];
export const aiActivityKey = ["ai-activity"];
export const paperAnswersKey = (paperId: string) => ["paper-answers", paperId];
const errorSchema = z.object({ error: z.string() });

function parseEvent(frame: string) {
  const data: string[] = [];
  for (const line of frame.split(/\r?\n/)) {
    if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
  }
  return { data: data.join("\n") };
}

function decodeEvent(data: string): unknown {
  try {
    return JSON.parse(data);
  } catch {
    return undefined;
  }
}

const startedSchema = z.object({ id: z.ulid(), conversationId: z.ulid() });

/** Hand a question to the server. The answer finishes there, so this returns once the server has taken it. */
export async function startQuestion(url: string, input: AskInput) {
  const response = await fetchReader(url, libraryJson("POST", input));
  if (!response.ok) {
    const error = errorSchema.safeParse(await response.json().catch(() => undefined));
    throw new Error(error.success ? error.data.error : "Reader could not send the question.");
  }
  if (!response.body) throw new Error("Reader could not open the answer stream.");
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  try {
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      buffer += chunk.value;
      const frame = buffer.split(/\r?\n\r?\n/);
      if (frame.length < 2) continue;
      const started = startedSchema.safeParse(decodeEvent(parseEvent(frame[0]).data));
      if (started.success) return started.data;
      break;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  throw new Error("Reader could not confirm the question. Check the chat before asking again.");
}
