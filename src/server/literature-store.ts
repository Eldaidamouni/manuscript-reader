import { and, desc, eq, inArray, isNull } from 'drizzle-orm'
import { ulid } from 'ulid'

import { maxLoaded, type LiteratureContext, type LiteratureSearch, type LiteratureSummary, type PubMedRecord } from '../shared/literature'
import type { ReaderDatabase } from './database'
import { normalizeDoi, normalizePmid } from './identifiers'
import { findPaper } from './library-store'
import { upsertReference } from './reference-store'
import { papers, searchResults, searches } from './schema'

/** Find papers by PMID or DOI, however they came into the library. */
function libraryMatcher(db: ReaderDatabase) {
  const byPmid = new Map<string, string>()
  const byDoi = new Map<string, string>()
  for (const { id, pmid, doi } of db.select({ id: papers.id, pmid: papers.pmid, doi: papers.doi }).from(papers).where(isNull(papers.deletedAt)).all()) {
    if (pmid) byPmid.set(normalizePmid(pmid), id)
    if (doi) byDoi.set(normalizeDoi(doi), id)
  }
  return ({ pmid, doi }: PubMedRecord) => byPmid.get(pmid) ?? (doi ? byDoi.get(normalizeDoi(doi)) : undefined) ?? null
}

function withResults(db: ReaderDatabase, rows: (typeof searches.$inferSelect)[]): LiteratureSearch[] {
  if (!rows.length) return []

  const resultRows = db.select().from(searchResults)
    .where(inArray(searchResults.searchId, rows.map(({ id }) => id))).orderBy(searchResults.rank).all()
  const inLibrary = libraryMatcher(db)
  const grouped = new Map<string, LiteratureSearch['results']>()
  for (const { searchId, record, rank, addedPaperId, reason } of resultRows) {
    const result = { ...record, publicationTypes: record.publicationTypes ?? [], rank, reason, addedPaperId: addedPaperId && findPaper(db, addedPaperId) ? addedPaperId : inLibrary(record) }
    const group = grouped.get(searchId)
    if (group) group.push(result)
    else grouped.set(searchId, [result])
  }
  return rows.map(({ id, source, query, question, context, summary, matched, considered, createdAt }) => ({
    id, source, query, question, context, summary, matched, considered, createdAt: createdAt.toISOString(),
    results: grouped.get(id) ?? [],
  }))
}

export function listSearches(db: ReaderDatabase, paperId?: string, highlightId?: string) {
  const rows = db.select().from(searches).where(and(
    isNull(searches.projectId),
    paperId ? eq(searches.paperId, paperId) : undefined,
    highlightId ? eq(searches.highlightId, highlightId) : undefined,
  )).orderBy(desc(searches.createdAt), desc(searches.id)).all()
  return withResults(db, rows)
}

/** The latest search of a project: Find articles by default, or a search for stronger evidence. */
export function projectSearch(db: ReaderDatabase, projectId: string, source: 'project' | 'evidence' = 'project') {
  const row = db.select().from(searches).where(and(eq(searches.projectId, projectId), eq(searches.source, source)))
    .orderBy(desc(searches.createdAt), desc(searches.id)).get()
  return row ? withResults(db, [row])[0] : null
}

export function findSearch(db: ReaderDatabase, id: string) {
  const row = db.select().from(searches).where(eq(searches.id, id)).get()
  return row ? withResults(db, [row])[0] : undefined
}

export function saveSearch(
  db: ReaderDatabase,
  search: { source: LiteratureSearch['source']; query: string; question: string; context?: LiteratureContext; projectId?: string; matched?: number; considered?: number },
  records: PubMedRecord[],
  reasons = new Map<string, string>(),
) {
  return db.transaction((tx) => {
    const now = new Date()
    const id = ulid()
    const row = tx.insert(searches).values({
      ...search, id, paperId: search.context?.paperId, highlightId: search.context?.highlightId,
      createdAt: now, updatedAt: now,
    }).returning().get()
    const selected = new Set<string>()
    for (const record of records) {
      if (selected.size >= 50) break
      if (selected.has(record.pmid)) continue
      selected.add(record.pmid)
      tx.insert(searchResults).values({
        id: ulid(), searchId: id, pmid: record.pmid, record, rank: selected.size, reason: reasons.get(record.pmid), createdAt: now, updatedAt: now,
      }).run()
    }
    return withResults(tx, [row])[0]
  })
}

/**
 * Add the next page of a Find papers search below the articles already shown, in PubMed's order.
 * Articles already in the search are skipped, but the position still moves past them.
 */
export function appendSearchPage(
  db: ReaderDatabase, id: string, page: { total: number; next: number; records: PubMedRecord[] },
) {
  return db.transaction((tx) => {
    const row = tx.select().from(searches).where(eq(searches.id, id)).get()
    if (!row) return undefined
    const shown = tx.select({ pmid: searchResults.pmid, rank: searchResults.rank }).from(searchResults)
      .where(eq(searchResults.searchId, id)).all()
    const known = new Set(shown.map(({ pmid }) => pmid))
    let rank = Math.max(0, ...shown.map((result) => result.rank))
    const now = new Date()
    for (const record of page.records) {
      if (known.size >= maxLoaded) break
      if (known.has(record.pmid)) continue
      known.add(record.pmid)
      rank += 1
      tx.insert(searchResults).values({ id: ulid(), searchId: id, pmid: record.pmid, record, rank, createdAt: now, updatedAt: now }).run()
    }
    // A summary from before this load read only the articles shown then.
    const summary = row.summary && row.summary.covered === undefined ? { ...row.summary, covered: shown.length } : row.summary
    tx.update(searches).set({
      matched: page.total, considered: Math.max(row.considered ?? shown.length, page.next), summary, updatedAt: now,
    }).where(eq(searches.id, id)).run()
    return withResults(tx, [tx.select().from(searches).where(eq(searches.id, id)).get()!])[0]
  }, { behavior: 'immediate' })
}

export function setSearchSummary(db: ReaderDatabase, id: string, summary: LiteratureSummary) {
  db.update(searches).set({ summary, updatedAt: new Date() }).where(eq(searches.id, id)).run()
}

export function queueSearchResult(db: ReaderDatabase, searchId: string, pmid: string) {
  return db.transaction((tx) => {
    const result = tx.select().from(searchResults)
      .where(and(eq(searchResults.searchId, searchId), eq(searchResults.pmid, pmid))).get()
    if (!result) return undefined

    const previouslyAdded = result.addedPaperId ? findPaper(tx, result.addedPaperId) : undefined
    if (previouslyAdded) return previouslyAdded

    const { paper } = upsertReference(tx, result.record)
    tx.update(searchResults).set({ addedPaperId: paper.id, updatedAt: new Date() })
      .where(eq(searchResults.id, result.id)).run()
    return paper
  }, { behavior: 'immediate' })
}
