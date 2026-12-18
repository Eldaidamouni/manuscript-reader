import { sourceNumbers } from "../../verify-draft";
import { LlmProviderError, outputLimit, type LlmProvider } from "./types";

const fixtureQuote = "on long-term prognosis of elderly";

type FakeUnit = { citekey: string; text: string; passage?: { quote: string } };
const payloadOf = <Value>(prompt: string) => JSON.parse(prompt.slice(prompt.indexOf("\n") + 1)) as Value;
const lowerFirst = (text: string) => text.charAt(0).toLowerCase() + text.slice(1);

/**
 * Claude drafting in the page (M57). It writes from the first unit, so tests can see what arrived. Its bad cases:
 * "no-finding-fixture" gives NO_FINDING, "unsupported-fixture" cites a key and a number never sent, and
 * "uncited-fixture" adds a sentence without a citation.
 */
function manuscriptDraft(prompt: string) {
  const { units, previous } = payloadOf<{ units: FakeUnit[]; previous?: string }>(prompt);
  const texts = units.map(({ text, passage }) => [text, passage?.quote ?? ""].join(" ")).join(" ");
  if (/no-finding-fixture/.test(texts)) return "NO_FINDING";
  if (/unsupported-fixture/.test(texts)) return "The reported estimate was 987654 [@unassigned-fixture].";
  const first = units[0];
  const values = first ? [...new Set(sourceNumbers([first.text, first.passage?.quote ?? ""].join(" ")))] : [];
  let text = values.length ? `Reported values included ${values.join(" and ")} [@${first.citekey}].` : `The cited work addresses this point [@${first?.citekey}].`;
  if (/uncited-fixture/.test(texts)) text += " An uncited claim followed.";
  return previous ? `In brief, ${lowerFirst(text)}` : text;
}

/**
 * Claude revising a selection (M57). Rewording puts "Put simply," first; asked to "round", it rounds numbers to one
 * decimal and drops citations, which the reword guard must report. An evidence revision adds a sentence citing the
 * first unit; asked for "unsupported-fixture", it cites a key and a number never sent.
 */
function manuscriptRevision(prompt: string) {
  const { mode, selection, instructions = "", units = [] } = payloadOf<{ mode: string; selection: string; instructions?: string; units?: FakeUnit[] }>(prompt);
  if (mode === "reword") {
    if (/round/i.test(instructions)) {
      return selection.replace(/\d+\.\d{2,}/g, (value) => String(Number(value).toFixed(1))).replace(/\s*\[@[^\]]*\]/g, "");
    }
    return `Put simply, ${lowerFirst(selection)}`;
  }
  if (/unsupported-fixture/.test(instructions)) return `${selection} The estimate was 987654 [@unassigned-fixture].`;
  return units[0] ? `${selection} This held across studies [@${units[0].citekey}].` : selection;
}

/**
 * Claude planning a section (M59): one paragraph per unit, in the order sent, saying the unit's first sentence. With
 * the owner's results sent, each paragraph compares them with its paper. Its bad cases, when a unit holds
 * "plan-bad-fixture": a paragraph using a unit never sent, one with a number in no unit, and comparisons with a paper
 * never sent and with a number in no unit.
 */
function manuscriptPlan(prompt: string) {
  const { units, ownResults } = payloadOf<{ units: (FakeUnit & { unitId: string; paper: string })[]; ownResults?: string }>(prompt);
  const unknown = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
  const items: { says: string; unitIds: string[]; comparisons?: { paper: string; relation: string; detail?: string }[] }[] = units.map((unit, index) => ({
    says: unit.text.split(/(?<=\.)\s/u)[0].slice(0, 160),
    unitIds: [unit.unitId],
    ...ownResults && { comparisons: [{ paper: unit.paper, relation: index % 2 ? "differs" : "consistent", detail: index % 2 ? "older patients" : "" }] },
  }));
  const first = units[0];
  if (first && units.some(({ text }) => /plan-bad-fixture/.test(text))) {
    items.push({ says: "A paragraph from a note never sent.", unitIds: [unknown] });
    items.push({ says: "Risk was 987654 times higher.", unitIds: [first.unitId] });
    items[0].unitIds.push(unknown);
    items[0].comparisons = [
      ...items[0].comparisons ?? [],
      { paper: unknown, relation: "consistent", detail: "" },
      { paper: first.paper, relation: "differs", detail: "in 987654 people" },
    ];
  }
  return "Here is the plan:\n```json\n" + JSON.stringify({ items }) + "\n```";
}

/** Claude finishing its quotes (M76): for each number, the first sentence on the pages sent that states it. */
function paperQuotes(prompt: string) {
  const values = JSON.parse(/^Values: (.*)$/m.exec(prompt)?.[1] ?? "[]") as { key: string; numbers: string[] }[];
  const sentences = [...prompt.slice(prompt.indexOf("Pages:\n")).matchAll(/\[p\.(\d+)\]\n([\s\S]*?)(?=\n\n\[p\.|$)/g)]
    .flatMap(([, page, text]) => text.split(/(?<=\.)\s+/u).map((sentence) => ({ pageNumber: Number(page), sentence: sentence.trim() })));
  return JSON.stringify({ quotes: values.flatMap(({ key, numbers }) => numbers.flatMap((number) => {
    const found = sentences.find(({ sentence }) => sourceNumbers(sentence).map(Number).includes(Number(number)));
    return found ? [{ key, number, quote: found.sentence, pageNumber: found.pageNumber }] : [];
  })) });
}

/*
 * Review (M78). A review prompt is "TASK: …", a line of instructions, then a JSON line; a section and its second
 * reading also get the theme's sources as context, "REVIEW SOURCES" and a JSON line.
 */
type ReviewStudy = { key: string; text?: string; values: Record<string, { value: string; quotes: string[] }> };
type ReviewReplySentence = { text: string; cites: { paper: string; quotes: string[] }[]; concern?: string };
const reviewParts = (script: string) => {
  const [prompt, sources] = script.split("\n\nREVIEW SOURCES\n");
  const payload = JSON.parse(prompt.split("\n")[2] ?? "{}") as Record<string, unknown>;
  return { payload, sources: sources ? JSON.parse(sources) as { studies: ReviewStudy[] } : null };
};

/** The first sentence of a study's text with a number and at least eight words, or one of its value quotes. */
function cleanQuote(study: ReviewStudy) {
  const sentences = (study.text ?? "").replace(/\[p\.\d+\]\n/g, "").split(/(?<=[.!?])\s+/u).map((sentence) => sentence.replace(/\s+/g, " ").trim());
  const found = sentences.find((sentence) => /\d/.test(sentence) && sentence.split(" ").length >= 8 && sentence.length < 300);
  return found ?? Object.values(study.values).flatMap(({ quotes }) => quotes).find((quote) => /\d/.test(quote)) ?? Object.values(study.values)[0]?.quotes[0] ?? "";
}

/**
 * A section from the theme's first two studies. The first sentence is clean: its quote is a sentence of the first
 * study's text and its number is in it. The rest are Reader's bad cases: an invented number (987654), causal wording
 * for one observational study ("causes"), and a quote not in the second study ("FAKE QUOTE NOT IN PAPER").
 */
function reviewSection(script: string) {
  const { sources } = reviewParts(script);
  const [first, second] = sources?.studies ?? [];
  const quote = first ? cleanQuote(first) : "";
  const number = /\d[\d,.]*\d|\d/.exec(quote)?.[0] ?? "";
  const cite = (study: ReviewStudy | undefined, quotes: string[]) => study ? [{ paper: study.key, quotes }] : [];
  const sentences: ReviewReplySentence[][] = [[
    // A cite without its token, as a real reply may give: Reader places it at the end of the sentence (M80).
    { text: `Higher values were associated with the outcome (${number}).`, cites: cite(first, [quote]) },
    { text: `The effect was 987654 in every group [@${first?.key}].`, cites: cite(first, [quote]) },
  ], [
    { text: `The marker causes poor outcomes [@${first?.key}].`, cites: cite(first, [quote]) },
    // A token with no cite: kept as a citation without quotes and flagged (M80).
    { text: `Its design was described in full [@${first?.key}].`, cites: [] },
    ...second ? [{ text: `A second study reached a similar conclusion [@${second.key}].`, cites: cite(second, ["FAKE QUOTE NOT IN PAPER"]) }] : [],
  ]];
  return { strength: "mixed", strengthReason: "The studies differ in design and population.", paragraphs: sentences.map((items) => ({ sentences: items })) };
}

function scriptedReview(script: string) {
  const { payload } = reviewParts(script);
  if (script.startsWith("TASK: REVIEW_PLAN\n")) {
    const studies = (payload.studies ?? []) as { key: string }[];
    return { themes: [{ title: "Markers and outcomes", focus: "How the marker relates to outcomes", papers: studies.map(({ key }) => ({ paper: key, role: "supports" })) }] };
  }
  if (script.startsWith("TASK: REVIEW_SECTION\n")) return reviewSection(script);
  if (script.startsWith("TASK: REVIEW_CRITIQUE\n")) {
    // The draft as it came, with one concern on its first sentence.
    const draft = payload.draft as { strength: string; strengthReason: string; paragraphs: { sentences: ReviewReplySentence[] }[] };
    return { ...draft, paragraphs: draft.paragraphs.map(({ sentences }, paragraph) => ({ sentences: sentences.map((sentence, index) => ({
      ...sentence, concern: paragraph === 0 && index === 0 ? "Does not say which model the estimate comes from." : "",
    })) })) };
  }
  // REVIEW_SUMMARY: a bottom line citing the first section's clean sentence, and a gap without numbers or citations.
  const sections = (payload.sections ?? []) as { paragraphs: ReviewReplySentence[][] }[];
  const clean = sections[0]?.paragraphs[0]?.[0]?.cites[0];
  return {
    bottomLine: clean ? [{ text: `Across the studies, higher values were associated with the outcome [@${clean.paper}].`, cites: [clean] }] : [],
    gaps: [{ text: "No study reported results for women separately.", cites: [] }],
  };
}

function scriptedAnswer(prompt: string): string {
  if (prompt.startsWith("TASK: REVIEW_")) return JSON.stringify(scriptedReview(prompt));
  if (prompt.startsWith("TASK: PAPER_QUOTES\n")) return paperQuotes(prompt);
  // Checked before the full read, whose task name it starts with. The second quote is not in any abstract, so Reader drops it.
  if (prompt.startsWith("TASK: PAPER_SUMMARY_ABSTRACT")) {
    return JSON.stringify({ fields: { studyDesign: {
      value: "retrospective cohort study", brief: "Retrospective cohort",
      evidence: [{ quote: "retrospective cohort study" }, { quote: "purple bicycles predict cardiac survival" }],
    } } });
  }
  if (prompt.startsWith("TASK: PAPER_SUMMARY")) {
    return JSON.stringify({ fields: { studyDesign: {
      value: "retrospective cohort study", brief: "Retrospective cohort", evidence: [{ quote: "retrospective cohort study", pageNumber: 1 }],
    } } });
  }
  if (prompt.startsWith("TASK: MANUSCRIPT_DRAFT\n")) return manuscriptDraft(prompt);
  if (prompt.startsWith("TASK: MANUSCRIPT_REVISE\n")) return manuscriptRevision(prompt);
  if (prompt.startsWith("TASK: MANUSCRIPT_PLAN\n")) return manuscriptPlan(prompt);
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
  if (prompt.startsWith("TASK: READ_CITATIONS")) {
    // Author block, title, journal, year: the title is the second sentence of each citation.
    return JSON.stringify({ citations: [...prompt.matchAll(/^\[(\d+)\] (.*)$/gm)].map(([, n, citation]) => {
      const parts = citation.split(/\.\s+/);
      return {
        n: Number(n), title: parts.length > 1 ? parts[1] : parts[0], firstAuthor: parts.length > 1 ? parts[0].split(/[\s,]+/)[0] : null,
        year: Number(/\b(19|20)\d{2}\b/.exec(citation)?.[0]) || null, journal: parts[2] ?? null,
      };
    }) });
  }
  if (prompt.startsWith("TASK: RANK_CITATIONS")) {
    // Follow citations (M82): the first paper is a strong fit, the last off topic, the rest possible. One reason states a
    // count Claude was never given, and one judgement is for a key that was not sent: Reader must drop both.
    const keys = [...prompt.matchAll(/^KEY (c\d+)$/gm)].map(([, key]) => key);
    return JSON.stringify({ papers: [
      ...keys.map((key, index) => ({
        key, fit: index === 0 ? "strong" : index === keys.length - 1 && keys.length > 1 ? "off_topic" : "possible",
        reason: index === 1 ? "Cited by 9 of the project's papers." : "It studies the question's exposure and outcome.",
      })),
      { key: "c99", fit: "strong", reason: "Invented." },
    ] });
  }
  if (prompt.startsWith("TASK: RANK_ARTICLES")) {
    const wanted = Number(/^Requested number: (\d+)$/m.exec(prompt)?.[1]);
    const pmids = [...prompt.matchAll(/^PMID (\d+)$/gm)].map((match) => match[1]);
    return JSON.stringify({ articles: ["999999999", ...pmids].slice(0, wanted + 1).map((pmid, index) => ({
      pmid, reason: index === 2 ? "It enrolled 987654 people." : "It studies the same exposure and outcome.",
    })) });
  }
  if (prompt.startsWith("TASK: RANK_STRONGER_EVIDENCE")) {
    // An invented PMID first, a reason with a number no abstract has, and every article plus a repeat,
    // more than the requested number, so the server's own limit is what keeps it to 5.
    const pmids = [...prompt.matchAll(/^PMID (\d+)$/gm)].map((match) => match[1]);
    return JSON.stringify({ articles: ["999999999", ...pmids, ...pmids.slice(0, 1)].map((pmid, index) => ({
      pmid, reason: index === 2 ? "It pooled 987654 people." : "It is a larger study of the same exposure and outcome.",
    })) });
  }
  if (prompt.startsWith("TASK: EVIDENCE_QUERY")) {
    // The search repeats the claim it was given, so tests can see what reached the model.
    const claim = /^Claim: (.*)$/m.exec(prompt)?.[1] ?? "";
    return `(${claim}) AND (meta-analysis[pt] OR randomized controlled trial[pt])`;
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
