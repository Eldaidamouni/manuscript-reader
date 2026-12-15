import { sourceNumbers } from "../../verify-draft";
import { LlmProviderError, outputLimit, type LlmProvider } from "./types";

const fixtureQuote = "on long-term prognosis of elderly";

function scriptedAnswer(prompt: string): string {
  if (prompt.startsWith("TASK: PAPER_SUMMARY")) {
    return JSON.stringify({ fields: { studyDesign: {
      value: "retrospective cohort study", evidence: [{ quote: "retrospective cohort study", pageNumber: 1 }],
    } } });
  }
  if (prompt.startsWith("TASK: DRAFT_PARAGRAPH")) {
    if (/unsupported-fixture/i.test(prompt)) return "The reported estimate was 987654 [@unassigned-fixture].";
    // A revision begins "In brief," so tests can tell it from a fresh draft.
    if (/"currentDraft"\s*:/.test(prompt)) {
      const fresh = scriptedAnswer(prompt.replace(/,?"currentDraft"\s*:\s*"(?:[^"\\]|\\.)*"/, ""));
      if (fresh === "NO_FINDING") return fresh;
      return `In brief, ${fresh.charAt(0).toLowerCase()}${fresh.slice(1)}`;
    }
    const key = /"citekey"\s*:\s*"([^"]+)"/i.exec(prompt)?.[1];
    // Write from the first highlighted passage, in other words than its own, so tests can see that it arrived.
    const quote = /"passage"\s*:\s*\{"pageNumber"\s*:\s*\d+\s*,\s*"quote"\s*:\s*("(?:[^"\\]|\\.)*")/.exec(prompt)?.[1];
    if (key && quote) {
      const values = [...new Set(sourceNumbers(JSON.parse(quote) as string))];
      return values.length ? `Reported values included ${values.join(" and ")} [@${key}].` : `The cited passage addresses this point [@${key}].`;
    }
    // Without a passage, a confirmed field, or a number in a note, the fake finds no finding.
    if (!quote && !/"fields"\s*:\s*\{"/.test(prompt) && !/"bodyMd"\s*:\s*"[^"]*\d/.test(prompt)) return "NO_FINDING";
    return key ? `The assigned evidence describes follow-up [@${key}].` : "The assigned evidence was insufficient.";
  }
  if (prompt.startsWith("TASK: RANK_ARTICLES")) {
    const wanted = Number(/^Requested number: (\d+)$/m.exec(prompt)?.[1]);
    const pmids = [...prompt.matchAll(/^PMID (\d+)$/gm)].map((match) => match[1]);
    return JSON.stringify({ articles: ["999999999", ...pmids].slice(0, wanted + 1).map((pmid, index) => ({
      pmid, reason: index === 2 ? "It enrolled 987654 people." : "It studies the same exposure and outcome.",
    })) });
  }
  if (prompt.startsWith("TASK: SUGGEST_PLACEMENT")) {
    const noteId = /"noteId"\s*:\s*"([^"]+)"/i.exec(prompt)?.[1];
    const nodeId = /"nodeId"\s*:\s*"([^"]+)"/i.exec(prompt)?.[1];
    return JSON.stringify({ suggestions: noteId && nodeId ? [{ noteId, nodeId }] : [] });
  }
  if (prompt.startsWith("TASK: PROJECT_ASK")) {
    const noteId = /"notes"\s*:\s*\[\s*\{\s*"id"\s*:\s*"([^"]+)"/i.exec(prompt)?.[1];
    return noteId ? `A project note supplies evidence about follow-up [note:${noteId}].` : "There are no eligible source notes.";
  }
  if (prompt.includes("TASK: PUBMED_QUERY")) return "orthostatic hypotension AND prognosis";
  if (prompt.includes("TASK: ABSTRACT_SUMMARY")) {
    const pmid = /(?:PMID:\s*|"pmid"\s*:\s*")(\d+)/i.exec(prompt)?.[1];
    const summary = pmid ? `The source is an abstract returned by the lookup [PMID:${pmid}].` : "";
    return /\bfabricated\b/i.test(prompt)
      ? summary + " Fabricated evidence was included [PMID:999999999999]."
      : summary;
  }
  const [question, ...source] = prompt.split(/(?:^|\n)\[p\.(\d+)\][\t ]*\r?\n/);
  if (/\bfabricated\b/i.test(question)) return 'The paper states "purple bicycles predict cardiac survival" [p.1].';

  const fixtureIndex = source.findIndex((text, index) => index % 2 === 1 && text.includes(fixtureQuote));
  if (fixtureIndex >= 1) return `The paper states "${fixtureQuote}" [p.${source[fixtureIndex - 1]}].`;

  const firstLine = source[1]?.trim().split(/\r?\n/, 1)[0];
  const quote = firstLine?.split('"').find((part) => part.trim())?.trim().slice(0, 120);
  return quote ? `The paper states "${quote}" [p.${source[0]}].` : "The supplied text has no page-marked passage.";
}

function waitOrAbort(milliseconds: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, milliseconds);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(new LlmProviderError("The AI request was canceled."));
    }, { once: true });
  });
}

export function fakeLlm(model: string, maxOutputTokens: number): LlmProvider {
  return {
    name: "fake",
    model,
    baseUrl: null,
    maxOutputTokens,
    async *stream(input) {
      if (input.signal?.aborted) throw new LlmProviderError("The AI request was canceled.");
      const limit = outputLimit(input, maxOutputTokens);
      if (/\bslowly\b/i.test(input.prompt)) await waitOrAbort(2500, input.signal);
      const earlier = input.history?.at(-1)?.question;
      const script = input.context ? `${input.prompt}\n\n${input.context}` : input.prompt;
      const answer = (earlier && /previous question/i.test(input.prompt) ? `You asked: ${earlier}` : scriptedAnswer(script)).slice(0, limit * 4);
      const split = answer.indexOf(" ") + 1;
      if (split) yield { type: "text", text: answer.slice(0, split) };
      if (input.signal?.aborted) throw new LlmProviderError("The AI request was canceled.");
      if (answer.length > split) yield { type: "text", text: answer.slice(split) };
      yield {
        type: "usage",
        inputTokens: Math.ceil((input.system.length + input.prompt.length + (input.context?.length ?? 0)) / 4),
        outputTokens: Math.ceil(answer.length / 4),
      };
    },
  };
}
