import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, sep } from 'node:path'

import type { Page } from '../shared/library'

const require = createRequire(import.meta.url)
const pdfjsDirectory = dirname(require.resolve('pdfjs-dist/package.json'))

export function pdfSha256(bytes: Buffer) {
  return createHash('sha256').update(bytes).digest('hex')
}

export function pdfPath(dataDirectory: string, sha: string) {
  if (!/^[0-9a-f]{64}$/.test(sha)) throw new Error('Invalid PDF file hash.')
  return join(dataDirectory, 'pdfs', sha + '.pdf')
}

export async function storePdf(dataDirectory: string, sha: string, bytes: Buffer) {
  const target = pdfPath(dataDirectory, sha)
  const directory = dirname(target)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const temporaryDirectory = await mkdtemp(join(directory, '.import-'))
  try {
    const temporary = join(temporaryDirectory, 'document.pdf')
    await writeFile(temporary, bytes, { flag: 'wx', mode: 0o600 })
    await rename(temporary, target)
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true })
  }
}

export function looksLikePdf(bytes: Buffer) {
  return bytes.subarray(0, 1024).includes('%PDF-')
}

function cleanDoi(candidate: string) {
  const doi = candidate.replace(/[.;:,]+$/, '').toLowerCase()
  const opens = doi.split('(').length - 1
  const closes = doi.split(')').length - 1
  return closes > opens && doi.endsWith(')') ? doi.slice(0, -(closes - opens)) : doi
}

// Words that introduce the DOI of an editorial, correction, or companion article.
const otherArticle = /\b(?:editorial|comment(?:s|ary)?|correspondence|erratum|corrigendum|correction|related article|companion|accompanying|see (?:also|page|p\.))\b[^.]*$/i

export function findDoi(pages: Page[]) {
  // A DOI cannot end in a hyphen or slash, so one that does was broken across lines by the PDF:
  // "10.1000/S0000-" then "0000(10)00001-5" (M75).
  const text = pages.slice(0, 2).map((page) => page.text).join('\n')
    .replace(/(\b10\.\d{4,9}\/(?:[-._;()/:A-Z0-9]*[-/])?)[ \t]*\n[ \t]*(?=[A-Z0-9(])/gi, '$1')
  const pattern = /(\bdoi\s*:?\s*|https?:\/\/(?:dx\.)?doi\.org\/)?\b(10\.\d{4,9}\/[-._;()/:A-Z0-9]+)/gi
  const own = [...text.matchAll(pattern)].filter((match) =>
    !otherArticle.test(text.slice(Math.max(0, match.index - 160), match.index).replace(/\s+/g, ' ')))
  const choice = own.find((match) => match[1]) ?? own[0]
  return choice ? cleanDoi(choice[2]) : null
}

type TextRun = { str: string; transform: unknown[]; width: number; hasEOL: boolean }

const rightToLeft = /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufeff]/

/**
 * Join text in reading order. A PDF can list Arabic or Hebrew letter shapes one by one from the left,
 * so a line that contains them is read from the right and its letter shapes become ordinary letters.
 */
export function pageLines(runs: TextRun[]) {
  let text = ''
  let line: TextRun[] = []
  const finish = () => {
    if (!line.some(({ str }) => rightToLeft.test(str))) {
      text += line.map(({ str, hasEOL }) => str + (hasEOL ? '\n' : ' ')).join('')
    } else {
      const left = ({ transform }: TextRun) => Number(transform[4])
      const ordered = line.filter(({ str }) => str.trim()).sort((a, b) => left(b) - left(a))
      ordered.forEach((run, index) => {
        const previous = ordered[index - 1]
        const size = Math.hypot(Number(run.transform[2]), Number(run.transform[3]))
        if (previous && left(previous) - (left(run) + run.width) > size * 0.12) text += ' '
        text += run.str.trim().normalize('NFKC')
      })
      text += '\n'
    }
    line = []
  }
  for (const run of runs) {
    line.push(run)
    if (run.hasEOL) finish()
  }
  finish()
  return text
}

const placeholderTitle = /^(?:untitled.*|document\s*\d*|title|microsoft word\b.*|[^\s]*\.(?:docx?|pdf|indd|tex|dvi|qxd|eps|rtf)|[^\s]*\d[^\s]*)$/i

type PositionedText = { text: string; size: number }

/** Use the largest text on page 1, which is the article title in journal layouts. */
export function printedTitle(items: PositionedText[]) {
  const runs: PositionedText[] = []
  for (const { text, size } of items) {
    if (!text.trim()) continue
    const previous = runs.at(-1)
    if (previous && Math.abs(previous.size - size) < 0.6) previous.text += ' ' + text
    else runs.push({ text, size })
  }
  return runs.map(({ text, size }) => ({ text: text.replace(/\s+/g, ' ').trim(), size }))
    .filter(({ text }) => text.length >= 15 && text.length <= 400 && (text.match(/\p{L}{2,}/gu)?.length ?? 0) >= 3)
    .sort((a, b) => b.size - a.size)[0]?.text ?? null
}

// Windows-1252 letters at 0x80–0x9f, to turn text that was read in that character set back into its bytes.
const windows1252 = '€\u0081‚ƒ„…†‡ˆ‰Š‹Œ\u008dŽ\u008f\u0090‘’“”•–—˜™š›œ\u009džŸ'
const misread = /[\u00c2-\u00f4][\u0080-\u00bf€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ]/

/** Text a PDF stored in UTF-8 but that was read as Windows-1252 ("120â€ˆ000", "patientâ€™s") is read again; odd spaces become plain ones (M75). */
export function repairText(text: string) {
  let repaired = text
  if (misread.test(text)) {
    const bytes: number[] = []
    for (const letter of text) {
      const code = letter.codePointAt(0)!
      const high = windows1252.indexOf(letter)
      if (high >= 0) bytes.push(0x80 + high)
      else if (code <= 0xff) bytes.push(code)
      else { bytes.length = 0; break }
    }
    try {
      if (bytes.length) repaired = new TextDecoder('utf-8', { fatal: true }).decode(new Uint8Array(bytes))
    } catch {
      // Not UTF-8 read the wrong way after all: the text stays as it was.
    }
  }
  return repaired.replace(/[\u00a0\u2000-\u200a\u202f\u205f]/g, ' ')
}

function infoField(info: object, key: string) {
  const value: unknown = Reflect.get(info, key)
  return typeof value === 'string' ? repairText(value).trim() : ''
}

function splitAuthors(author: string) {
  if (!author) return []
  if (author.includes(';')) return author.split(';').map((name) => name.trim()).filter(Boolean)
  const commaSeparated = author.split(',').map((name) => name.trim())
  // Separate comma-delimited full names while retaining a single "Surname, Given" name.
  return commaSeparated.every((name) => /\S\s+\S/.test(name)) ? commaSeparated : [author]
}

/**
 * The cover lines of an author's accepted manuscript: NIH and HHS public access, Europe PMC, and publishers' own.
 * Only the first page is read, where these lines are; a sentence that the manuscript "was accepted" does not count.
 */
const manuscriptLines = [/\bHHS Public Access\b/i, /\bNIH Public Access\b/i, /\bEurope PMC Funders Group\b/i, /\bauthor manuscript\b/i, /\baccepted manuscript\b/i]
export const acceptedManuscript = (firstPage: string) => manuscriptLines.some((line) => line.test(firstPage))

/** The number a manuscript prints at the end or the start of a line: up to four digits, alone, not "1." of a list. */
function printedLineNumber(line: string) {
  const text = line.trim()
  const found = /(?:^|\s)(\d{1,4})$/.exec(text) ?? /^(\d{1,4})(?=\s|$)/.exec(text)
  return found ? Number(found[1]) : null
}

/**
 * A submitted or accepted manuscript numbers its lines (M69): its first pages hold a long run of consecutive line
 * numbers (1, 2, 3, ..., going on across pages). Other numbers in the text do not break the run, and a typeset page
 * has no such run. Only the first three pages are read.
 */
export function lineNumbered(pageTexts: string[]) {
  const lines = pageTexts.slice(0, 3).join('\n').split('\n').filter((line) => line.trim())
  const longest = new Map<number, number>()
  let best = 0
  let numbered = 0
  for (const line of lines) {
    const number = printedLineNumber(line)
    if (number === null) continue
    numbered += 1
    const run = (longest.get(number - 1) ?? 0) + 1
    if (run > (longest.get(number) ?? 0)) longest.set(number, run)
    best = Math.max(best, run)
  }
  // Every line of a manuscript has its number; a numbered list of affiliations leaves its wrapped lines without one.
  return best >= 15 && numbered >= 0.8 * lines.length
}

export async function extractPdf(bytes: Buffer, filename: string) {
  const { getDocument, VerbosityLevel } = await import('pdfjs-dist/legacy/build/pdf.mjs')
  const loading = getDocument({
    data: new Uint8Array(bytes),
    isEvalSupported: false,
    useSystemFonts: false,
    disableFontFace: true,
    useWorkerFetch: false,
    cMapUrl: join(pdfjsDirectory, 'cmaps') + sep,
    cMapPacked: true,
    standardFontDataUrl: join(pdfjsDirectory, 'standard_fonts') + sep,
    verbosity: VerbosityLevel.ERRORS,
  })
  try {
    const document = await loading.promise
    const { info, metadata } = await document.getMetadata()
    const extractedPages: Page[] = []
    let characterCount = 0
    let titleOnPage: string | null = null
    for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber += 1) {
      const page = await document.getPage(pageNumber)
      const content = await page.getTextContent()
      if (pageNumber === 1) {
        titleOnPage = printedTitle(content.items.flatMap((item) => 'str' in item
          ? [{ text: item.str, size: Math.hypot(Number(item.transform[2]), Number(item.transform[3])) }] : []))
      }
      const text = pageLines(content.items.flatMap((item) => 'str' in item ? [item] : []))
        .replace(/[ \t]+/g, ' ')
        .trim()
      characterCount += text.length
      extractedPages.push({ pageNumber, text })
      page.cleanup()
    }

    const metadataTitle = infoField(info, 'Title')
    const filenameTitle = filename.split(/[\\/]/).at(-1)?.replace(/\.pdf$/i, '').trim()
    const usableTitle = metadataTitle && !placeholderTitle.test(metadataTitle) ? metadataTitle : null
    const title = (usableTitle || titleOnPage || filenameTitle || 'Untitled paper').slice(0, 1000)
    const creators: unknown = metadata?.get('dc:creator')
    const authors = Array.isArray(creators) && creators.every((name): name is string => typeof name === 'string')
      ? creators.flatMap(splitAuthors)
      : splitAuthors(infoField(info, 'Author'))
    const firstPage = extractedPages[0]?.text ?? ''
    const publicationYear = firstPage.match(/\bPUBLISHED\s+\d{1,2}\s+[A-Za-z]+\s+(\d{4})/i)?.[1]
    return {
      title,
      authors,
      doi: findDoi(extractedPages),
      acceptedManuscript: acceptedManuscript(firstPage) || lineNumbered(extractedPages.map(({ text }) => text)),
      year: publicationYear ? Number(publicationYear) : null,
      hasTextLayer: characterCount >= 200,
      pageCount: document.numPages,
      extractedPages,
    }
  } finally {
    await loading.destroy()
  }
}
