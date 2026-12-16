import { and, desc, eq, inArray, isNotNull, isNull, ne, or, sql } from 'drizzle-orm'
import { ulid } from 'ulid'

import type { Paper } from '../shared/library'
import { referenceDetailFields, type ReferenceDetailField, type ReferenceMetadata } from '../shared/references'
import type { ReaderDatabase } from './database'
import { isDoi, isPmid, normalizeDoi, normalizePmid, normalizeTitle } from './identifiers'
import { findPaper, findPaperByDoi, findPaperByPmid, restorePaper } from './library-store'
import { ReaderError } from './reader-error'
import { papers, zoteroItems } from './schema'

export function canonicalReference(input: ReferenceMetadata): ReferenceMetadata {
  const doi = input.doi?.trim() ? normalizeDoi(input.doi) : null
  const pmid = input.pmid?.trim() ? normalizePmid(input.pmid) : null
  const pmcid = input.pmcid?.trim().toUpperCase().replace(/^PMCID\s*:\s*/, '').replace(/^PMC\s+/, 'PMC') || null
  if (doi !== null && !isDoi(doi)) throw new ReaderError(400, 'Enter a valid DOI.')
  if (pmid !== null && !isPmid(pmid)) throw new ReaderError(400, 'Enter a valid PMID.')
  if (pmcid !== null && !/^PMC\d+$/.test(pmcid)) throw new ReaderError(400, 'Enter a valid PMCID.')
  return { ...input, doi, pmid, pmcid, journal: input.journal?.trim() || null, abstract: input.abstract?.trim() || null }
}

type ReferenceIdentity = Pick<ReferenceMetadata, 'doi' | 'pmid' | 'title' | 'year'>

export function findReferenceMatch(db: ReaderDatabase, input: ReferenceIdentity, excludedId?: string) {
  const doi = input.doi && normalizeDoi(input.doi)
  const pmid = input.pmid && normalizePmid(input.pmid)
  const byDoi = doi ? findPaperByDoi(db, doi, excludedId) : undefined
  if (byDoi) return byDoi

  const byPmid = pmid ? findPaperByPmid(db, pmid, excludedId) : undefined
  if (byPmid) return byPmid

  const normalized = normalizeTitle(input.title)
  if (!input.year || !normalized) return undefined

  const rows = db.select({
    id: papers.id, title: papers.title, doi: papers.doi, pmid: papers.pmid,
  }).from(papers).where(and(
    eq(papers.year, input.year), isNull(papers.deletedAt),
    excludedId ? ne(papers.id, excludedId) : undefined,
  )).orderBy(papers.createdAt, papers.id).all()
  const match = rows.find((row) => {
    if (doi && row.doi && normalizeDoi(row.doi) !== doi) return false
    if (pmid && row.pmid && normalizePmid(row.pmid) !== pmid) return false
    return normalizeTitle(row.title) === normalized
  })
  return match ? findPaper(db, match.id) : undefined
}

export function findLinkedZoteroPaper(db: ReaderDatabase, itemKey: string) {
  const link = db.select({ paperId: zoteroItems.paperId }).from(zoteroItems)
    .where(eq(zoteroItems.itemKey, itemKey)).get()
  return link ? findPaper(db, link.paperId) : undefined
}

/** Adding a deleted paper again brings it back with its notes, instead of making a second copy. */
export function restoreDeletedReference(
  db: ReaderDatabase, { doi, pmid }: Pick<ReferenceMetadata, 'doi' | 'pmid'>, zoteroItemKey?: string,
) {
  const matches = [
    doi ? sql`lower(${papers.doi}) = ${normalizeDoi(doi)}` : undefined,
    pmid ? eq(papers.pmid, normalizePmid(pmid)) : undefined,
    zoteroItemKey ? inArray(papers.id, db.select({ id: zoteroItems.paperId }).from(zoteroItems).where(eq(zoteroItems.itemKey, zoteroItemKey))) : undefined,
  ].filter((match) => match !== undefined)
  if (!matches.length) return undefined
  const deleted = db.select({ id: papers.id }).from(papers)
    .where(and(isNotNull(papers.deletedAt), or(...matches))).orderBy(desc(papers.deletedAt)).get()
  return deleted && restorePaper(db, deleted.id)
}

export function upsertReference(
  db: ReaderDatabase,
  raw: ReferenceMetadata,
  options: { zoteroItemKey?: string; fallbackPaperId?: string } = {},
) {
  const metadata = canonicalReference(raw)
  return db.transaction((tx) => {
    const previouslyImported = options.zoteroItemKey ? findLinkedZoteroPaper(tx, options.zoteroItemKey) : undefined
    const existing = previouslyImported ?? findReferenceMatch(tx, metadata) ??
      (options.fallbackPaperId ? findPaper(tx, options.fallbackPaperId) : undefined) ??
      restoreDeletedReference(tx, metadata, options.zoteroItemKey)
    const id = existing?.id ?? ulid()
    const now = new Date()
    if (existing) {
      const doiAvailable = metadata.doi && !findPaperByDoi(tx, metadata.doi, id)
      const pmidAvailable = metadata.pmid && !findPaperByPmid(tx, metadata.pmid, id)
      tx.update(papers).set({
        authors: existing.authors.length ? existing.authors : metadata.authors,
        journal: existing.journal ?? metadata.journal,
        year: existing.year ?? metadata.year,
        doi: existing.doi ?? (doiAvailable ? metadata.doi : null),
        pmid: existing.pmid ?? (pmidAvailable ? metadata.pmid : null),
        pmcid: existing.pmcid ?? metadata.pmcid,
        abstract: existing.abstract ?? metadata.abstract,
        ...missingDetails(existing, metadata),
        updatedAt: now,
      }).where(eq(papers.id, id)).run()
    } else {
      tx.insert(papers).values({
        ...metadata, id, readStatus: 'queued', aiPolicy: 'local_only',
        hasTextLayer: false, pageCount: 0, createdAt: now, updatedAt: now,
      }).run()
    }

    if (options.zoteroItemKey) {
      tx.insert(zoteroItems).values({
        id: ulid(), itemKey: options.zoteroItemKey, paperId: id, createdAt: now, updatedAt: now,
      }).onConflictDoUpdate({ target: zoteroItems.itemKey, set: { paperId: id, updatedAt: now } }).run()
    }

    const paper = findPaper(tx, id)
    if (!paper) throw new Error('Reference was not saved.')
    return { paper, created: !existing }
  }, { behavior: 'immediate' })
}

/** The details found for fields the paper has empty; a detail already stored is never replaced. */
export function missingDetails(paper: Pick<Paper, ReferenceDetailField>, found: ReferenceMetadata) {
  const filled: Partial<Record<ReferenceDetailField, string>> = {}
  for (const field of referenceDetailFields) {
    const value = found[field]?.trim()
    if (paper[field] === null && value) filled[field] = value
  }
  return filled
}

/** Share of the shorter title's words that both titles contain. */
function titleOverlap(left: string, right: string) {
  const words = (title: string) => new Set(normalizeTitle(title).split(' ').filter((word) => word.length > 2))
  const [small, large] = [words(left), words(right)].sort((a, b) => a.size - b.size)
  return small.size ? [...small].filter((word) => large.has(word)).length / small.size : 0
}

export const sameTitle = (left: string, right: string) => titleOverlap(left, right) >= 0.8

export const lacksDetails = (paper: Paper) => !paper.authors.length || !paper.journal || !paper.year

/** Fill blank details and keep everything already entered. */
export function fillDetails(db: ReaderDatabase, id: string, found: ReferenceMetadata) {
  return db.transaction((tx) => {
    const paper = findPaper(tx, id)
    if (!paper) return undefined
    tx.update(papers).set({
      authors: paper.authors.length ? paper.authors : found.authors,
      journal: paper.journal ?? found.journal,
      year: paper.year ?? found.year,
      abstract: paper.abstract ?? found.abstract,
      ...missingDetails(paper, found),
      updatedAt: new Date(),
    }).where(eq(papers.id, id)).run()
    return findPaper(tx, id)
  }, { behavior: 'immediate' })
}

export function updateReference(db: ReaderDatabase, id: string, raw: ReferenceMetadata) {
  const metadata = canonicalReference(raw)
  return db.transaction((tx) => {
    const existing = findPaper(tx, id)
    if (!existing) return undefined
    const duplicate = findReferenceMatch(tx, metadata, id)
    if (duplicate) throw new ReaderError(409, 'A different library reference already matches these identifiers or this title and year.')

    tx.update(papers).set({ ...metadata, updatedAt: new Date() }).where(eq(papers.id, id)).run()
    return findPaper(tx, id)
  }, { behavior: 'immediate' })
}
