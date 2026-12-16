import { citekeyPattern, citekeysIn } from "../shared/citations";
import type { DraftIssue } from "../shared/projects";
import { splitSentences } from "./model-text";

export const citekey = citekeyPattern;
const noteReference = /\[note:([a-z0-9_-]+)\]/giu;
export const numeral = /(?<![\p{L}\p{N}.])[+-]?(?:\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?/gu;

function sentenceText(markdown: string) {
  return markdown.split("\n").filter((line) => !/^\s{0,3}#{1,6}\s/u.test(line) && !/^\s*(\*\*|__)(?:(?!\1).)+\1[.:]?\s*$/u.test(line)).join("\n");
}

function sentenceSpans(text: string) {
  return splitSentences(sentenceText(text))
    .map(({ segment }) => segment.trim()).filter((sentence) => /[\p{L}\p{N}]/u.test(sentence));
}

export const draftCitekeys = citekeysIn;

/** A numbered citation from an uploaded Word file, marked in the text (M58): "[unlinked reference 12]", "[unlinked reference 1-3]". */
export const unlinkedReference = /\[unlinked reference \d[\d\s,–—-]*\]/gu;

export function sourceNumbers(text: string) {
  const prose = text.normalize("NFKC").replace(/−/gu, "-").replace(citekey, "").replace(unlinkedReference, "")
    .replace(/\]\(https?:\/\/[^)]*\)/giu, "]");
  return [...prose.matchAll(numeral)].map((match) => match[0].replace(/,/gu, "").toLowerCase());
}

/** PDF text can print a gap beside a decimal point or a thousands comma, as in "0. 87" or a line break after "0.", or a minus sign apart from its number. */
export const joinedNumbers = (text: string) => text.replace(/(\d)\s?([.,])\s?(?=\d)/gu, "$1$2")
  .replace(/[\u2212\u0000-\u0008\u000e-\u001f]\s{0,2}(?=\d)/gu, "-");

/** A highlighted passage: the paper's own words, under the paper's citation key. */
export type PassageEvidence = { citekey: string | null; quote: string };

const superscript = "\u2070\u00b9\u00b2\u00b3\u2074-\u2079";
const nameWord = String.raw`(?!(?:January|February|March|April|May|June|July|August|September|October|November|December)\b)\p{Lu}\p{Ll}[\p{L}'’-]*`;
const names = String.raw`${nameWord}(?:\s+et\s+al\.?|\s+(?:and|&)\s+${nameWord})`;
const year = String.raw`(?:19|20)\d{2}[a-z]?`;
/** Ways a passage shows that a statement comes from another source. See the M43 execution plan for what they miss. */
const referenceMarkers = [
  // Superscript digits, found before NFKC turns them into plain digits: "inflammation.²", "inflammation²".
  // Only after a word or its punctuation, so the units "m²", "kg/m²" and "10⁹/L" are not markers.
  new RegExp(`(?<=\\p{Ll}{3}|\\p{Ll}{2}\\)?[.,;:])[${superscript}]+(?:[,\u2013\u207b-][${superscript}]+)*`, "gu"),
  // A bracketed number list: "[12]", "[1, 3]", "[4–6]".
  /\[\d{1,3}(?:\s*[,\u2013-]\s*\d{1,3})*\]/gu,
  // A number list in parentheses after a word, as Frontiers cites: "common (1, 2)", "falls (6–8)".
  // Not after ":" or ";", where "(1)" numbers a list, and never a year: "(2020 data".
  /(?<=[\p{L}\p{N}%\]]\s?)\(\d{1,3}(?:\s*[,\u2013-]\s*\d{1,3})*\)/gu,
  // A superscript flattened after punctuation: "inflammation.2 Multiple", "smoking,3,4 and". Not "0.2" or "p<.05".
  /(?<=\p{Ll}{2}\)?[.,;:])\d{1,3}(?:[,\u2013-]\d{1,3})*(?=\s|$)/gu,
  // A superscript flattened onto a lower-case word: "inflammation2 and". Not "CO2", "SGLT2", "HbA1c" or "m2".
  /(?<=\p{Ll}{3})\d{1,3}(?:[,\u2013-]\d{1,3})*(?=[\s.,;:)]|$)/gu,
  // An author and year in brackets: "(Smith et al., 2019)", "(Smith and Jones 2018; Lee 2020)".
  new RegExp(String.raw`\((?:[^()]*?;\s*)?${nameWord}(?:\s+et\s+al\.?|\s+(?:and|&)\s+${nameWord})?,?\s+${year}(?:\s*[;,][^()]*)?\)`, "gu"),
  // A named author with the year after: "Smith et al. (2019)".
  new RegExp(String.raw`${names}\s*\(${year}\)`, "gu"),
];

/** Each reference marker, blanked out with spaces so that positions in the passage stay the same. */
function withoutMarkers(quote: string) {
  // "(1) death, (2) stroke" numbers a list: a single number in parentheses before a word is then not a marker.
  const numbersList = /\(1\)\s+\p{L}/u.test(quote) && /\(2\)\s+\p{L}/u.test(quote);
  const listNumber = (start: number, end: number) => numbersList && /^\(\d+\)$/u.test(quote.slice(start, end)) && /^\s+\p{L}/u.test(quote.slice(end));
  const spans = referenceMarkers.flatMap((pattern) => [...quote.matchAll(pattern)].map((match) => [match.index, match.index + match[0].length] as const))
    .filter(([start, end]) => !listNumber(start, end));
  let text = quote;
  for (const [start, end] of spans) text = text.slice(0, start) + " ".repeat(end - start) + text.slice(end);
  return { text, spans };
}

// A sentence ends at a full stop and any marker after it, so "inflammation.2 Multiple" ends after the 2.
const partEnd = new RegExp(`[.!?]["\u201d\u2019)\\]]*(?:[${superscript}]+(?:[,\u2013-][${superscript}]+)*|\\d{1,3}(?:[,\u2013-]\\d{1,3})*)?(?=\\s+["\u201c(]?\\p{Lu}|\\s*$)`, "gu");

/** The sentences of a passage, each marked when it carries a reference marker: the paper citing another source. */
export function passageParts(quote: string) {
  const { text: cleaned, spans } = withoutMarkers(quote);
  const parts: { text: string; cited: boolean; words: Set<string> }[] = [];
  let start = 0;
  const ends = [...quote.matchAll(partEnd)].map((match) => match.index + match[0].length);
  for (const end of [...ends, quote.length]) {
    if (end <= start) continue;
    const text = quote.slice(start, end).trim();
    if (/[\p{L}\p{N}]/u.test(text)) {
      parts.push({ text, cited: spans.some(([from]) => from >= start && from < end), words: contentWords(cleaned.slice(start, end)) });
    }
    start = end;
  }
  return parts;
}

/** Words as both checks compare them: line-break hyphens joined, NFKC, lower case, letters and digits only. */
function plainWords(text: string) {
  return text.replace(/\u00ad/gu, "").replace(/(\p{L})-[^\S\n]*\n\s*(?=\p{L})/gu, "$1")
    .normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

const functionWords = new Set([
  "about", "above", "after", "again", "against", "also", "among", "another", "because", "been", "before", "being", "below",
  "between", "both", "could", "does", "doing", "down", "during", "each", "either", "even", "every", "from", "further", "have",
  "having", "here", "however", "into", "itself", "just", "least", "less", "many", "more", "most", "much", "must", "neither",
  "only", "other", "over", "same", "several", "should", "since", "some", "such", "than", "that", "their", "them", "then",
  "there", "these", "they", "this", "those", "through", "thus", "under", "until", "upon", "very", "were", "what", "when",
  "where", "whether", "which", "while", "whom", "whose", "will", "with", "within", "without", "would",
  "studies", "study", "show", "shown", "shows", "showed", "report", "reported", "reports", "found", "suggest", "suggests",
  "suggested", "evidence", "previous", "previously", "earlier", "work", "data", "research", "result", "results",
  "include", "includes", "including", "present", "paper", "authors",
]);

/** Content words cut to five letters, so "metabolism" meets "metabolic"; numbers of two or more digits stay whole. */
function contentWords(text: string) {
  return new Set(plainWords(text).flatMap((word) => /^\p{N}+$/u.test(word)
    ? word.length >= 2 ? [word] : []
    : word.length >= 4 && !functionWords.has(word) ? [word.slice(0, 5)] : []));
}

/**
 * Eight words in a row from a passage: longer than a technical term. Numbers inside a run must match too but are not
 * counted, so a reported estimate copied exactly, as it must be ("HR, 1.45; 95% CI, 1.20-1.75"), is not copied wording.
 */
const closeRun = 8;
const isWord = (token: string) => /\p{L}/u.test(token);
function wordRuns(tokens: string[]) {
  const runs = new Set<string>();
  for (let start = 0; start < tokens.length; start += 1) {
    if (!isWord(tokens[start])) continue;
    let words = 0;
    for (let end = start; end < tokens.length; end += 1) {
      if (isWord(tokens[end])) words += 1;
      if (words === closeRun) {
        runs.add(tokens.slice(start, end + 1).join(" "));
        break;
      }
    }
  }
  return runs;
}

/**
 * A sentence is drawn from a cited part when that part shares more content words with it than any other part does,
 * at least 3 and at least 40% of the sentence's. Topic words that recur across a passage then go to the closer part.
 */
function drawnFromCited(sentence: Set<string>, parts: { cited: boolean; words: Set<string> }[]) {
  let best: { shared: number; cited: boolean } | undefined;
  for (const part of parts) {
    let shared = 0;
    for (const word of sentence) if (part.words.has(word)) shared += 1;
    if (!best || shared > best.shared || (shared === best.shared && part.cited)) best = { shared, cited: part.cited };
  }
  return !!best?.cited && best.shared >= 3 && best.shared >= 0.4 * sentence.size;
}

const pandocCitation = /\[[^\]]*@[^\]]*\]/gu;
const quotation = /\u201c[^\u201d]*\u201d|"[^"]*"/gu;

/** A passage prepared for the wording checks: its runs of eight words, and its sentences marked when they cite elsewhere. */
export function passageEvidence(key: string | null, quote: string) {
  return { citekey: key, runs: wordRuns(plainWords(withoutMarkers(quote).text)), parts: passageParts(quote) };
}

/** A written sentence prepared for the wording checks. Citations and wording in quotation marks are not its own words. */
export function sentenceWording(sentence: string) {
  const own = sentence.replace(pandocCitation, " ").replace(citekey, " ").replace(quotation, " ");
  const words = contentWords(own);
  return {
    runs: wordRuns(plainWords(own)),
    drawnFrom: (parts: { cited: boolean; words: Set<string> }[]) => drawnFromCited(words, parts),
  };
}

export function verifyDraft(markdown: string, evidence: { citekeys: string[]; texts: string[]; passages?: PassageEvidence[] }): DraftIssue[] {
  const allowedKeys = new Set(evidence.citekeys);
  const passages = (evidence.passages ?? []).map(({ citekey: key, quote }) => passageEvidence(key, quote));
  // A gap between digits, as in "2.0 9", could be two numbers, so it is not joined.
  const allowedNumbers = new Set(evidence.texts.flatMap((text) => [...sourceNumbers(text), ...sourceNumbers(joinedNumbers(text))]));
  const issues: DraftIssue[] = [];

  for (const sentence of sentenceSpans(markdown)) {
    const keys = new Set(draftCitekeys(sentence));
    if (keys.size === 0) {
      issues.push({ code: "missing-citation", text: sentence, message: "This sentence needs an assigned citation." });
    }
    for (const key of keys) {
      if (!allowedKeys.has(key)) {
        issues.push({ code: "unknown-citekey", text: key, message: `Citation @${key} is outside the assigned notes.` });
      }
    }
    for (const value of new Set(sourceNumbers(sentence))) {
      if (!allowedNumbers.has(value)) {
        issues.push({ code: "unsupported-number", text: value, message: `The assigned evidence does not contain ${value}.` });
      }
    }
    // Wording in quotation marks is a marked quotation, not copying.
    const wording = sentenceWording(sentence);
    if (passages.some((passage) => [...wording.runs].some((run) => passage.runs.has(run)))) {
      issues.push({ code: "close-wording", text: sentence, message: "Close to the paper's wording. Rephrase before using." });
    }
    if (passages.some((passage) => passage.citekey && keys.has(passage.citekey) && wording.drawnFrom(passage.parts))) {
      issues.push({ code: "secondary-citation", text: sentence, message: "The paper cites another source for this. Cite the original if you use it." });
    }
  }

  return issues;
}

export function verifyProjectAnswer(text: string, noteIds: Iterable<string>): DraftIssue[] {
  const allowed = new Set(noteIds);
  const issues: DraftIssue[] = [];
  // A line that introduces a list is supported by the items below it.
  const statements = text.split("\n").filter((line) => !/:\s*(?:\*\*|__)?\s*$/u.test(line)).join("\n");
  for (const sentence of sentenceSpans(statements)) {
    const ids = new Set([...sentence.matchAll(noteReference)].map((match) => match[1]));
    if (ids.size === 0) {
      issues.push({ code: "missing-note", text: sentence, message: "This statement has no source note." });
    }
    for (const id of ids) {
      if (!allowed.has(id)) {
        issues.push({ code: "unknown-note", text: id, message: "This source note was outside the supplied project evidence." });
      }
    }
  }
  return issues;
}
