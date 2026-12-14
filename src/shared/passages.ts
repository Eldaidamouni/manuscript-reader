import type { Page, Paper } from "./library";

// Some journal fonts store math symbols at the wrong character codes. "¼" before a number is their signature.
const symbolSignature = /[\p{L})\]]\s*¼\s*[-−–]?\s*\d/u

export function hasMisreadSymbols(pages: Page[]) {
  return pages.some(({ text }) => symbolSignature.test(text))
}

export function repairSymbols(text: string) {
  return text.replace(/\s*¼\s*/gu, ' = ')
    .replace(/(?<=\s),(?=\s\.?\d)/gu, '<')
    .replace(/(?<=\s)\.(?=\s\d)/gu, '>')
    .replace(/(?<=\d\s)\+(?=\s\d)/gu, '±')
}

/** Rejoin a word that the PDF split across lines when the whole word is used elsewhere in the paper. */
export function rejoinWords(quote: string, words: Set<string>) {
  return quote.replace(/(\p{L}+)-\s*(\p{L}+)/gu, (split, start: string, end: string) =>
    words.has((start + end).toLowerCase()) ? start + end : split);
}

export function authorParts(author: string) {
  if (/\b(group|committee|collaboration|consortium|society|association|team)\b/i.test(author)) {
    return { literal: author };
  }
  const comma = author.indexOf(",");
  if (comma >= 0) return { family: author.slice(0, comma).trim(), given: author.slice(comma + 1).trim() };
  const names = author.trim().split(/\s+/);
  return { family: names.at(-1) ?? "", given: names.slice(0, -1).join(" ") };
}

/** "Hu 2024", "Hu and Chi 2024", or "Hu et al. 2024". A paper without authors uses its title. */
export function studyLabel(paper: Pick<Paper, 'authors' | 'year' | 'title'>) {
  const names = paper.authors.slice(0, 2).map((author) => {
    const parts = authorParts(author)
    return parts.literal ?? parts.family ?? author
  })
  if (!names.length) return paper.title
  const label = paper.authors.length > 2 ? `${names[0]} et al.` : names.join(' and ')
  return paper.year ? `${label} ${paper.year}` : label
}

/**
 * A quotation ready to paste, with its study and page.
 * The label is the page number printed by the journal, when the PDF provides one.
 */
export function quotation(paper: Pick<Paper, "authors" | "year" | "title">, quote: string, pageNumber: number, label: string | undefined, pages: Page[]) {
  const words = new Set(pages.flatMap(({ text }) => text.toLowerCase().match(/\p{L}+/gu) ?? []));
  const joined = rejoinWords(quote, words).replace(/\s+/gu, " ").trim();
  const text = hasMisreadSymbols(pages) ? repairSymbols(joined) : joined;
  const inside = text.replace(/[\u201c\u201d"]/gu, "'");
  return { text: `\u201c${inside}\u201d (${studyLabel(paper)}, ${label ? `${label.includes("–") ? "pp." : "p."} ${label}` : `PDF p. ${pageNumber}`})`, corrected: text !== joined };
}
