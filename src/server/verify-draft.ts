import type { DraftIssue } from "../shared/projects";
import { splitSentences } from "./model-text";

export const citekey = /(?<![\p{L}\p{N}_@])@([a-z0-9][a-z0-9_.-]*)/giu;
const noteReference = /\[note:([a-z0-9_-]+)\]/giu;
export const numeral = /(?<![\p{L}\p{N}.])[+-]?(?:\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?/gu;

function sentenceText(markdown: string) {
  return markdown.split("\n").filter((line) => !/^\s{0,3}#{1,6}\s/u.test(line) && !/^\s*(\*\*|__)(?:(?!\1).)+\1[.:]?\s*$/u.test(line)).join("\n");
}

function sentenceSpans(text: string) {
  return splitSentences(sentenceText(text))
    .map(({ segment }) => segment.trim()).filter((sentence) => /[\p{L}\p{N}]/u.test(sentence));
}

export function draftCitekeys(text: string) {
  return [...text.matchAll(citekey)].map((match) => match[1].replace(/\.+$/u, ""));
}

export function sourceNumbers(text: string) {
  const prose = text.normalize("NFKC").replace(/−/gu, "-").replace(citekey, "")
    .replace(/\]\(https?:\/\/[^)]*\)/giu, "]");
  return [...prose.matchAll(numeral)].map((match) => match[0].replace(/,/gu, "").toLowerCase());
}

export function verifyDraft(markdown: string, evidence: { citekeys: string[]; texts: string[] }): DraftIssue[] {
  const allowedKeys = new Set(evidence.citekeys);
  const allowedNumbers = new Set(evidence.texts.flatMap(sourceNumbers));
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
