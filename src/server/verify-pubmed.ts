import type { LiteratureSummary } from "../shared/literature";
import { splitSentences } from "./model-text";

const marker = /\[PMID:\s*(\d{1,12})\]/giu;
const trailingMarkers = /(?:\s*\[PMID:\s*\d{1,12}\])+\s*[.!?:]?[*_]*\s*$/iu;
const listMarker = /^\s*(?:[-*•]|\d{1,3}[.)])\s+/u;

const boldLabel = /^\*\*([^*\d]{1,60}?)[.:]?\*\*[.:]?(?:\s+|$)/u;

/** Join a short bold label to the sentence it introduces. A label on its own line is not a claim, so it is dropped. */
function joinLabel(line: string) {
  const match = boldLabel.exec(line);
  if (!match || match[1].trim().split(/\s+/).length > 6) return line;
  if (match[0].length === line.trimEnd().length) return "";
  return /[.:]\*\*|\*\*[.:]/u.test(match[0]) ? `**${match[1]}:** ${line.slice(match[0].length)}` : line;
}

/** Removing a neighbor can leave half of a bold mark. */
const balanceBold = (sentence: string) => sentence.split("**").length % 2 ? sentence : sentence.replaceAll("**", "").trim();

/**
 * Keep only sentences that end with a returned PMID. Line breaks and bullets are preserved.
 * When the line that introduces a list is removed, its items go too. Without “In univariate analysis:”,
 * a hazard ratio below it would read as something it is not.
 */
export function verifyPubmedSummary(text: string, allowedPmids: Iterable<string>): LiteratureSummary {
  const allowed = new Set(allowedPmids);
  const lines: string[] = [];
  let omitted = 0;
  // Indentation of a removed introduction, or -1 when it was a paragraph.
  let removedIntroduction: number | undefined;

  for (const line of text.split("\n")) {
    if (!line.trim()) {
      if (lines.length && lines.at(-1) !== "") lines.push("");
      continue;
    }
    const bullet = listMarker.exec(line)?.[0] ?? "";
    const indent = bullet ? line.length - line.trimStart().length : -1;
    const orphaned = removedIntroduction !== undefined && indent > removedIntroduction;
    if (!orphaned) removedIntroduction = undefined;
    if (/^\s*#{1,6}\s/u.test(line)) continue;

    const kept: string[] = [];
    for (const { segment } of splitSentences(joinLabel(line.slice(bullet.length)))) {
      const sentence = segment.trim();
      if (!/[\p{L}\p{N}]/u.test(sentence)) continue;
      const references = [...sentence.matchAll(marker)].map((match) => match[1]);
      if (!orphaned && trailingMarkers.test(sentence) && references.every((id) => allowed.has(id))) {
        kept.push(balanceBold(sentence));
        continue;
      }
      omitted += 1;
      if (!orphaned && /:[*_]*$/u.test(sentence)) removedIntroduction = indent;
    }
    if (kept.length) lines.push(bullet + kept.join(" "));
  }
  return { text: lines.join("\n").trim(), omitted };
}
