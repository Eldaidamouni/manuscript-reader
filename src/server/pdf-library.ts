import { and, asc, eq, inArray, isNotNull, isNull, lte } from 'drizzle-orm'
import { ulid } from 'ulid'

import type { AiPolicy } from '../shared/library'
import { convertWordToPdf, looksLikeLegacyWord, looksLikeWord, WordConversionError } from './adapters/word'
import type { ReaderDatabase } from './database'
import { normalizeDoi } from './identifiers'
import { findDeletedFile, findPaper, findPaperByHash, findPaperBySource, restorePaper } from './library-store'
import { extractPdf, lineNumbered, looksLikePdf, pdfSha256, storePdf } from './pdf'
import { ReaderError } from './reader-error'
import { findReferenceMatch, restoreDeletedReference } from './reference-store'
import { pages, papers } from './schema'

export const maxPdfSize = 100 * 1024 * 1024

/** Bring back a deleted paper when its own file is imported again. */
function reviveDeleted(db: ReaderDatabase, sha: string, attaching: boolean) {
  const deleted = findDeletedFile(db, sha)
  if (!deleted) return undefined
  if (attaching) {
    throw new ReaderError(409, 'This file belongs to a deleted paper. Restore or permanently delete that paper under Recently deleted in Settings.')
  }
  return restorePaper(db, deleted.id)
}

/** allowOtherDoi: the owner chose this paper for the file after Reader warned that the DOIs differ (M75). */
type ImportOptions = { paperId?: string; aiPolicy?: AiPolicy; allowOtherDoi?: boolean }

export async function importPaperFile(
  db: ReaderDatabase, dataDirectory: string, bytes: Buffer, filename: string, options: ImportOptions = {},
) {
  if (looksLikeLegacyWord(bytes, filename)) {
    throw new ReaderError(415, 'This is an older .doc file. Open it in Word, save it as .docx, then import that file.')
  }
  if (!looksLikeWord(bytes)) return importPaperPdf(db, dataDirectory, bytes, filename, options)

  const sha256 = pdfSha256(bytes)
  const existing = findPaperBySource(db, sha256)
  if (existing) {
    if (options.paperId && options.paperId !== existing.id) throw new ReaderError(409, 'This document already belongs to a different library paper.')
    return { paper: existing, created: false, fileAdded: false }
  }
  const revived = reviveDeleted(db, sha256, !!options.paperId)
  if (revived) return { paper: revived, created: false, fileAdded: false }
  try {
    const { pdf, title } = await convertWordToPdf(bytes, filename)
    return await importPaperPdf(db, dataDirectory, pdf, filename, { ...options, word: { sha256, title } })
  } catch (error) {
    if (error instanceof WordConversionError) throw new ReaderError(error.unavailable ? 503 : 422, error.message)
    throw error
  }
}

export async function importPaperPdf(
  db: ReaderDatabase,
  dataDirectory: string,
  bytes: Buffer,
  filename: string,
  options: ImportOptions & { word?: { sha256: string; title: string } } = {},
) {
  if (bytes.length > maxPdfSize) throw new ReaderError(413, 'Choose a PDF smaller than 100 MiB.')
  if (!looksLikePdf(bytes)) throw new ReaderError(415, 'Choose a PDF or Word (.docx) file.')

  const target = options.paperId ? findPaper(db, options.paperId) : undefined
  if (options.paperId && !target) throw new ReaderError(404, 'Paper not found.')

  const sha = pdfSha256(bytes)
  const existing = findPaperByHash(db, sha)
  if (existing) {
    if (target && target.id !== existing.id) throw new ReaderError(409, 'This PDF already belongs to a different library paper.')
    await storePdf(dataDirectory, sha, bytes)
    return { paper: existing, created: false, fileAdded: false }
  }
  const revived = reviveDeleted(db, sha, !!target)
  if (revived) {
    await storePdf(dataDirectory, sha, bytes)
    return { paper: revived, created: false, fileAdded: false }
  }
  if (target?.fileSha256) throw new ReaderError(409, 'This paper already has a PDF.')

  const meta = await extractPdf(bytes, filename).catch(() => null)
  // A manuscript draft cites other papers' DOIs and does not have its own.
  if (meta && options.word) Object.assign(meta, { title: options.word.title.slice(0, 1000), authors: [], doi: null, year: null, acceptedManuscript: false, hasTextLayer: meta.extractedPages.some(({ text }) => text.trim()) })
  if (!meta) throw new ReaderError(422, 'Could not open the PDF. Check that it is readable and has no password.')
  if (target?.doi && meta.doi && normalizeDoi(target.doi) !== normalizeDoi(meta.doi) && !options.allowOtherDoi) {
    throw new ReaderError(409, `This PDF’s DOI is ${normalizeDoi(meta.doi)}, but this paper’s is ${normalizeDoi(target.doi)}. Check that it is the same paper.`, 'doi_differs')
  }

  const identity = { title: meta.title, doi: meta.doi, year: meta.year, pmid: null }
  // Successive Word drafts often share a title, so only an identical file counts as a duplicate.
  const match = (connection: ReaderDatabase) => options.word ? undefined
    : findReferenceMatch(connection, identity) ?? (target ? undefined : restoreDeletedReference(connection, identity))
  const source = options.word ? { sourceFormat: 'docx' as const, sourceSha256: options.word.sha256 } : {}
  const knownPaper = target ?? match(db)
  if (!target && knownPaper?.fileSha256) return { paper: knownPaper, created: false, fileAdded: false }

  // Content-addressed bytes come first, so a failed database write can be retried at the same path.
  await storePdf(dataDirectory, sha, bytes)
  return db.transaction((tx) => {
    const duplicate = findPaperByHash(tx, sha)
    if (duplicate) {
      if (target && target.id !== duplicate.id) throw new ReaderError(409, 'This PDF already belongs to a different library paper.')
      return { paper: duplicate, created: false, fileAdded: false }
    }

    const attachment = target ?? match(tx)
    if (!target && attachment?.fileSha256) return { paper: attachment, created: false, fileAdded: false }
    const id = attachment?.id ?? ulid()
    const now = new Date()
    const { extractedPages, ...metadata } = meta
    if (attachment) {
      const updated = tx.update(papers).set({
        doi: attachment.doi ?? metadata.doi,
        authors: attachment.authors.length ? attachment.authors : metadata.authors,
        year: attachment.year ?? metadata.year,
        ...source,
        fileSha256: sha,
        hasTextLayer: metadata.hasTextLayer,
        pageCount: metadata.pageCount,
        acceptedManuscript: metadata.acceptedManuscript,
        aiPolicy: options.aiPolicy ?? attachment.aiPolicy,
        updatedAt: now,
      }).where(and(eq(papers.id, id), isNull(papers.fileSha256), isNull(papers.deletedAt))).run()
      if (!updated.changes) throw new ReaderError(409, 'This paper already has a PDF.')
    } else {
      tx.insert(papers).values({
        ...metadata, ...source, id, readStatus: 'queued', aiPolicy: options.aiPolicy ?? 'local_only', fileSha256: sha,
        createdAt: now, updatedAt: now,
      }).run()
    }
    for (const page of extractedPages) {
      tx.insert(pages).values({ ...page, id: ulid(), paperId: id, createdAt: now, updatedAt: now }).run()
    }
    const paper = findPaper(tx, id)
    if (!paper) throw new Error('Imported paper was not saved.')
    return { paper, created: !attachment, fileAdded: true }
  }, { behavior: 'immediate' })
}

/**
 * Label the line-numbered manuscripts imported before Reader recognised them (M69), from the stored text of their first
 * three pages. Run when Reader starts; it only ever adds the label, so running it again changes nothing.
 */
export function labelLineNumberedManuscripts(db: ReaderDatabase) {
  const candidates = db.select({ id: papers.id }).from(papers)
    .where(and(eq(papers.acceptedManuscript, false), isNotNull(papers.fileSha256), isNull(papers.deletedAt))).all().map(({ id }) => id)
  if (!candidates.length) return 0
  const firstPages = new Map<string, string[]>()
  for (const { paperId, text } of db.select({ paperId: pages.paperId, text: pages.text }).from(pages)
    .where(and(inArray(pages.paperId, candidates), lte(pages.pageNumber, 3))).orderBy(asc(pages.paperId), asc(pages.pageNumber)).all()) {
    firstPages.set(paperId, [...firstPages.get(paperId) ?? [], text])
  }
  const found = candidates.filter((id) => lineNumbered(firstPages.get(id) ?? []))
  if (found.length) db.update(papers).set({ acceptedManuscript: true }).where(inArray(papers.id, found)).run()
  return found.length
}
