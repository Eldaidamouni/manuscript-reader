import type { Page } from '../shared/library'
import { hasMisreadSymbols, repairSymbols } from '../shared/passages'

/**
 * Compare passages by their wording. Line-break hyphens, spacing, case, and quote or dash styles vary between
 * a PDF and a quotation of it. Digits, signs, and the spaces that separate numbers are kept.
 */
export function evidenceKey(text: string) {
  return text.normalize('NFKC').replaceAll('1⁄4', '¼')
    .replace(/[­​-‍﻿]/gu, '')
    .replace(/[‘’‛′]/gu, "'").replace(/[“”„″]/gu, '"')
    .replace(/[‐‑‒–—−]/gu, '-')
    .replace(/\s+/gu, ' ')
    .replace(/(?<!\d|\d[.,]) | (?!\d)/gu, '')
    .replace(/(?<=\p{L})-(?=\p{L})/gu, '')
    .toLowerCase()
}

export const misreadSymbolNote = [
  'This PDF stores some math symbols incorrectly, so its extracted text misreads them:',
  '"¼" stands for "=", a comma with a space on both sides before a number stands for "<",',
  'a full stop with a space on both sides before a number stands for ">", and "+" between two numbers usually stands for "±".',
  'Write the intended symbol in your answer, including inside quotations, without mentioning this problem. Only if the meaning is uncertain, say so and tell the reader to check the page.',
].join(' ')

// A reference number printed after a sentence is not part of its wording.
const withoutReferenceNumbers = (text: string) =>
  text.replace(/(?<=(?:\p{L}{2}|\d{4})\.)\s+\d{1,3}(?:\s*[,–-]\s*\d{1,3})*\s+(?=\p{Lu})/gu, ' ')

export type EvidencePage = { pageNumber: number; versions: string[] }

const prepared = new WeakMap<Page[], EvidencePage[]>()

/** Preparing a long paper takes a moment, so one loaded set of pages is prepared once. */
export function evidencePages(pages: Page[]): EvidencePage[] {
  const known = prepared.get(pages)
  if (known) return known
  const misread = hasMisreadSymbols(pages)
  const result = pages.map(({ pageNumber, text }) => {
    const readings = misread ? [text, repairSymbols(text)] : [text]
    return { pageNumber, versions: [...new Set(readings.flatMap((reading) => [reading, withoutReferenceNumbers(reading)]).map(evidenceKey))] }
  })
  prepared.set(pages, result)
  return result
}

/** A match may not begin or end inside a number, or drop its minus sign. */
function completeNumbers(text: string, start: number, end: number) {
  if (/\d/.test(text[start])) {
    const before = text.slice(Math.max(0, start - 2), start)
    if (/\d$|\d\.$/.test(before) || (/\d,$/.test(before) && /^\d{3}(?!\d)/.test(text.slice(start, start + 4)))) return false
    if (text[start - 1] === '-' && !/[\d%)]/.test(text[start - 2] ?? '')) return false
  }
  return !(/\d/.test(text[end - 1]) && /^(?:\d|\.\d|,\d{3}(?!\d))/.test(text.slice(end, end + 5)))
}

function findPassage(text: string, passage: string, from: number) {
  for (let start = text.indexOf(passage, from); start >= 0; start = text.indexOf(passage, start + 1)) {
    if (completeNumbers(text, start, start + passage.length)) return start
  }
  return -1
}

/** Accept a quotation, with or without marked omissions, only when every part appears in order. */
export function pageContains(page: EvidencePage | undefined, quote: string) {
  const parts = quote.split(/\s*(?:\[\s*(?:\.{3}|…)\s*\]|\.{3,}|…)\s*/u)
    .map((part) => evidenceKey(part).replace(/^[.,;:!?]+(?!\d)|[.,;:!?]+$/gu, '')).filter((part) => /[\p{L}\p{N}]/u.test(part))
  if (!page || !parts.length) return false
  return page.versions.some((text) => {
    let position = 0
    return parts.every((part) => {
      const start = findPassage(text, part, position)
      position = start + part.length
      return start >= 0
    })
  })
}
