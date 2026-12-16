import { and, asc, desc, eq, getTableColumns, gte, inArray, isNotNull, isNull, ne, or, sql } from 'drizzle-orm'
import { ulid } from 'ulid'

import {
  type Bookmark,
  type MarkStyle,
  libraryHighlightSchema,
  type LibraryHighlightInput,
  type NoteInput,
  type Paper,
  type ReadStatus,
} from '../shared/library'
import type { ReaderDatabase } from './database'
import { ftsExpression, searchPapers } from './library-search'
import { highlights, noteTags, notes, pages, papers, paperTags, projectPapers, tags } from './schema'

const { id, title, authors, journal, year, doi, pmid, pmcid, abstract, citekey,
  readStatus, aiPolicy, fileSha256, hasTextLayer, pageCount, sourceFormat, readingPosition, lastReadAt, bookmarks, openAccess,
  volume, issue, pages: paperPages, journalAbbrev, acceptedManuscript } = getTableColumns(papers)

const paperFields = {
  id, title, authors, journal, year, doi, pmid, pmcid, abstract, citekey,
  readStatus, aiPolicy, fileSha256, hasTextLayer, pageCount, sourceFormat, readingPosition, lastReadAt, bookmarks, openAccess,
  volume, issue, pages: paperPages, journalAbbrev, acceptedManuscript,
  tags: sql<string>`(
    SELECT json_group_array(name)
    FROM (
      SELECT tags.name FROM paper_tags
      JOIN tags ON tags.id = paper_tags.tag_id
      WHERE paper_tags.paper_id = papers.id
      ORDER BY tags.normalized
    )
  )`.mapWith({ mapFromDriverValue: (value: string) => JSON.parse(value) as string[] }),
}

export function findPaper(db: ReaderDatabase, paperId: string) {
  return db.select(paperFields).from(papers)
    .where(and(eq(papers.id, paperId), isNull(papers.deletedAt))).get()
}

export function findPaperByHash(db: ReaderDatabase, sha: string) {
  return db.select(paperFields).from(papers).where(and(eq(papers.fileSha256, sha), isNull(papers.deletedAt))).get()
}

/** A deleted paper that already holds this PDF or Word file. Importing the file again brings it back. */
export function findDeletedFile(db: ReaderDatabase, sha: string) {
  return db.select({ id: papers.id }).from(papers)
    .where(and(or(eq(papers.fileSha256, sha), eq(papers.sourceSha256, sha)), isNotNull(papers.deletedAt))).get()
}

export function findPaperBySource(db: ReaderDatabase, sha: string) {
  return db.select(paperFields).from(papers).where(and(eq(papers.sourceSha256, sha), isNull(papers.deletedAt))).get()
}

export function findPaperByPmid(db: ReaderDatabase, pmid: string, excludedId?: string) {
  return db.select(paperFields).from(papers)
    .where(and(eq(papers.pmid, pmid), isNull(papers.deletedAt), excludedId ? ne(papers.id, excludedId) : undefined))
    .orderBy(papers.createdAt, papers.id).get()
}

export function findPaperByDoi(db: ReaderDatabase, doi: string, excludedId?: string) {
  return db.select(paperFields).from(papers)
    .where(and(sql`lower(${papers.doi}) = ${doi}`, isNull(papers.deletedAt), excludedId ? ne(papers.id, excludedId) : undefined))
    .orderBy(papers.createdAt, papers.id).get()
}

export function readPage(db: ReaderDatabase, paperId: string, pageNumber: number) {
  return db.select({ pageNumber: pages.pageNumber, text: pages.text }).from(pages)
    .where(and(eq(pages.paperId, paperId), eq(pages.pageNumber, pageNumber))).get()
}

export function readPages(db: ReaderDatabase, paperId: string) {
  return db.select({ pageNumber: pages.pageNumber, text: pages.text })
    .from(pages).where(eq(pages.paperId, paperId)).orderBy(asc(pages.pageNumber)).all()
}

function tagKey(tag: string) {
  return tag.normalize('NFKC').toLowerCase()
}

function findOrCreateTag(db: ReaderDatabase, name: string, now: Date) {
  const normalized = tagKey(name)
  db.insert(tags).values({ id: ulid(), name, normalized, createdAt: now, updatedAt: now })
    .onConflictDoNothing({ target: tags.normalized }).run()
  const tag = db.select({ id: tags.id }).from(tags).where(eq(tags.normalized, normalized)).get()
  if (!tag) throw new Error('Tag was not saved.')
  return tag.id
}

function replaceNoteTags(db: ReaderDatabase, noteId: string, tagNames: string[], now: Date) {
  db.delete(noteTags).where(eq(noteTags.noteId, noteId)).run()
  for (const name of tagNames) {
    const tagId = findOrCreateTag(db, name, now)
    db.insert(noteTags).values({ id: ulid(), noteId, tagId, createdAt: now, updatedAt: now })
      .onConflictDoNothing({ target: [noteTags.noteId, noteTags.tagId] }).run()
  }
}

export function listPapers(
  db: ReaderDatabase,
  filters: { q: string; status?: ReadStatus; tag: string; year?: number; projectId?: string; withoutPdf?: boolean },
) {
  const expression = ftsExpression(filters.q)
  const found = db.select(paperFields).from(papers)
    .where(and(
      isNull(papers.deletedAt),
      filters.status ? eq(papers.readStatus, filters.status) : undefined,
      filters.year ? eq(papers.year, filters.year) : undefined,
      filters.withoutPdf ? isNull(papers.fileSha256) : undefined,
      filters.projectId ? sql`exists (
        SELECT 1 FROM ${projectPapers} WHERE ${projectPapers.paperId} = ${papers.id}
        AND ${projectPapers.projectId} = ${filters.projectId}
      )` : undefined,
      filters.tag ? sql`exists (
        SELECT 1 FROM ${paperTags} JOIN ${tags} ON ${tags.id} = ${paperTags.tagId}
        WHERE ${paperTags.paperId} = ${papers.id} AND ${tags.normalized} = ${tagKey(filters.tag)}
      )` : undefined,
      expression ? sql`${papers.id} IN (
        SELECT paper_id FROM library_fts WHERE library_fts MATCH ${expression}
      )` : undefined,
    ))
    .orderBy(desc(papers.updatedAt), asc(papers.title), asc(papers.id)).all()
  if (!expression) return found
  const order = new Map(searchPapers(db, filters.q).map(({ paperId }, index) => [paperId, index]))
  return found.sort((left, right) => (order.get(left.id) ?? order.size) - (order.get(right.id) ?? order.size))
}

export function updatePaper(
  db: ReaderDatabase,
  paperId: string,
  changes: Partial<Pick<Paper, 'title' | 'readStatus' | 'aiPolicy' | 'tags'>>,
) {
  const { tags: tagNames, ...fields } = changes
  return db.transaction((tx) => {
    const now = new Date()
    const updated = tx.update(papers).set({ ...fields, updatedAt: now })
      .where(and(eq(papers.id, paperId), isNull(papers.deletedAt))).run()
    if (!updated.changes) return undefined

    if (tagNames) {
      tx.delete(paperTags).where(eq(paperTags.paperId, paperId)).run()
      for (const name of tagNames) {
        const tagId = findOrCreateTag(tx, name, now)
        tx.insert(paperTags)
          .values({ id: ulid(), paperId, tagId, createdAt: now, updatedAt: now })
          .onConflictDoNothing({ target: [paperTags.paperId, paperTags.tagId] }).run()
      }
    }
    return findPaper(tx, paperId)
  })
}

export function deletePaper(db: ReaderDatabase, paperId: string) {
  return db.update(papers).set({ deletedAt: new Date() })
    .where(and(eq(papers.id, paperId), isNull(papers.deletedAt))).run().changes > 0
}

/** Delete several papers together. Returns those that were still in the library. */
export function deletePapers(db: ReaderDatabase, paperIds: string[]) {
  return db.transaction((tx) => [...new Set(paperIds)].filter((id) => deletePaper(tx, id)), { behavior: 'immediate' })
}

export function restorePapers(db: ReaderDatabase, paperIds: string[]) {
  return db.transaction((tx) => [...new Set(paperIds)].filter((id) => restorePaper(tx, id)), { behavior: 'immediate' })
}

export function restorePaper(db: ReaderDatabase, paperId: string) {
  const restored = db.update(papers).set({ deletedAt: null, updatedAt: new Date() })
    .where(and(eq(papers.id, paperId), isNotNull(papers.deletedAt))).run()
  return restored.changes ? findPaper(db, paperId) : undefined
}

/** Remember the place without changing the library order. */
export function saveReadingPosition(db: ReaderDatabase, paperId: string, position: number) {
  return db.update(papers).set({ readingPosition: position })
    .where(and(eq(papers.id, paperId), isNull(papers.deletedAt), gte(papers.pageCount, Math.floor(position)))).run().changes > 0
}

export function recordOpening(db: ReaderDatabase, paperId: string) {
  return db.update(papers).set({ lastReadAt: Date.now() }).where(and(eq(papers.id, paperId), isNull(papers.deletedAt))).run().changes > 0
}

export function saveBookmarks(db: ReaderDatabase, paperId: string, list: Bookmark[]) {
  const byPage = new Map(list.map((bookmark) => [bookmark.pageNumber, bookmark]))
  const saved = [...byPage.values()].sort((left, right) => left.pageNumber - right.pageNumber)
  const result = db.update(papers).set({ bookmarks: saved })
    .where(and(eq(papers.id, paperId), isNull(papers.deletedAt), gte(papers.pageCount, saved.at(-1)?.pageNumber ?? 0))).run()
  return result.changes ? saved : undefined
}

/** Change how a highlight looks. Only marked text has a style. */
export function restyleHighlight(
  db: ReaderDatabase, paperId: string, highlightId: string, { color, style }: { color?: LibraryHighlightInput['color']; style?: MarkStyle },
) {
  const known = findHighlight(db, paperId, highlightId)
  if (!known) return undefined
  db.update(highlights).set({ color, style: known.kind === 'text' ? style : undefined, updatedAt: new Date() })
    .where(eq(highlights.id, highlightId)).run()
  return findHighlight(db, paperId, highlightId)
}

function publicHighlight(row: typeof highlights.$inferSelect) {
  const { id: highlightId, paperId, pageNumber, kind, rects, color } = row
  const common = { id: highlightId, paperId, pageNumber, kind, rects, color }
  return libraryHighlightSchema.parse(kind === 'text' ? {
    ...common,
    style: row.style,
    quote: row.quote,
    prefix: row.prefix ?? undefined,
    suffix: row.suffix ?? undefined,
  } : { ...common, imageDataUrl: row.imageDataUrl })
}

export function findHighlight(db: ReaderDatabase, paperId: string, highlightId: string) {
  const row = db.select().from(highlights)
    .where(and(eq(highlights.paperId, paperId), eq(highlights.id, highlightId), isNull(highlights.deletedAt))).get()
  return row && publicHighlight(row)
}

export function listHighlights(db: ReaderDatabase, paperId: string) {
  return db.select().from(highlights)
    .where(and(eq(highlights.paperId, paperId), isNull(highlights.deletedAt)))
    .orderBy(highlights.pageNumber, highlights.createdAt, highlights.id)
    .all().map(publicHighlight)
}

export function saveHighlight(db: ReaderDatabase, paperId: string, input: LibraryHighlightInput) {
  const now = new Date()
  return publicHighlight(db.insert(highlights).values({
    ...input, id: ulid(), paperId, createdAt: now, updatedAt: now,
  }).returning().get())
}

export function removeHighlight(db: ReaderDatabase, paperId: string, highlightId: string) {
  return db.transaction((tx) => {
    const now = new Date()
    const result = tx.update(highlights).set({ deletedAt: now, updatedAt: now })
      .where(and(eq(highlights.paperId, paperId), eq(highlights.id, highlightId), isNull(highlights.deletedAt))).run()
    if (!result.changes) return null
    const detached = tx.update(notes).set({ highlightId: null, updatedAt: now })
      .where(and(eq(notes.highlightId, highlightId), isNull(notes.deletedAt))).returning({ id: notes.id }).all()
    return { noteIds: detached.map(({ id }) => id) }
  })
}

/** Undo a removal, including its link to the notes that the removal detached. */
export function restoreHighlight(db: ReaderDatabase, paperId: string, highlightId: string, noteIds: string[]) {
  return db.transaction((tx) => {
    const now = new Date()
    const result = tx.update(highlights).set({ deletedAt: null, updatedAt: now })
      .where(and(eq(highlights.paperId, paperId), eq(highlights.id, highlightId), isNotNull(highlights.deletedAt))).run()
    if (!result.changes) return false
    if (noteIds.length) {
      tx.update(notes).set({ highlightId, updatedAt: now })
        .where(and(inArray(notes.id, noteIds), eq(notes.paperId, paperId), isNull(notes.highlightId), isNull(notes.deletedAt))).run()
    }
    return true
  })
}

export const noteFields = {
  id: notes.id,
  paperId: notes.paperId,
  highlightId: notes.highlightId,
  pageNumber: notes.pageNumber,
  bodyMd: notes.bodyMd,
  noteType: notes.noteType,
  sectionHint: notes.sectionHint,
  aiWritten: notes.aiWritten,
  tags: sql<string>`(
    SELECT json_group_array(name)
    FROM (
      SELECT tags.name FROM note_tags
      JOIN tags ON tags.id = note_tags.tag_id
      WHERE note_tags.note_id = notes.id
      ORDER BY tags.normalized
    )
  )`.mapWith({ mapFromDriverValue: (value: string) => JSON.parse(value) as string[] }),
}

export function listNotesForPapers(db: ReaderDatabase, paperIds: string[]) {
  return paperIds.length ? db.select(noteFields).from(notes)
    .where(and(inArray(notes.paperId, paperIds), isNull(notes.deletedAt)))
    .orderBy(notes.paperId, notes.pageNumber, notes.createdAt, notes.id).all() : []
}

export function listNotes(db: ReaderDatabase, paperId: string | null, query = '') {
  const expression = ftsExpression(query)
  return db.select(noteFields).from(notes)
    .where(and(
      paperId === null ? isNull(notes.paperId) : eq(notes.paperId, paperId),
      isNull(notes.deletedAt),
      expression ? sql`${notes.id} IN (
        SELECT source_id FROM library_fts WHERE source_kind = 'note' AND library_fts MATCH ${expression}
      )` : undefined,
    ))
    .orderBy(notes.pageNumber, notes.createdAt, notes.id).all()
}

export function findNote(db: ReaderDatabase, noteId: string) {
  return db.select(noteFields).from(notes).where(and(eq(notes.id, noteId), isNull(notes.deletedAt))).get()
}

export function saveNote(
  db: ReaderDatabase,
  paperId: string | null,
  input: NoteInput,
  { aiWritten = false }: { aiWritten?: boolean } = {},
) {
  return db.transaction((tx) => {
    let pageNumber: number | null = null
    if (input.highlightId) {
      if (!paperId) return null
      const highlight = tx.select({ pageNumber: highlights.pageNumber }).from(highlights)
        .where(and(eq(highlights.id, input.highlightId), eq(highlights.paperId, paperId), isNull(highlights.deletedAt))).get()
      if (!highlight) return null
      pageNumber = highlight.pageNumber
    }

    const now = new Date()
    const { tags: tagNames, ...fields } = input
    const id = fields.id ?? ulid()
    tx.insert(notes).values({
      ...fields, id, paperId, pageNumber, aiWritten, createdAt: now, updatedAt: now,
    }).run()
    if (tagNames?.length) replaceNoteTags(tx, id, tagNames, now)
    return findNote(tx, id)
  })
}

/** Store a note whose id came from the browser. Sent again, it changes the same note. Returns 'taken' for the id of another or a deleted note. */
export function saveNoteOnce(db: ReaderDatabase, paperId: string | null, input: NoteInput) {
  const { id, bodyMd, noteType, sectionHint, tags: tagNames } = input
  const known = id && db.select({ paperId: notes.paperId, deletedAt: notes.deletedAt }).from(notes).where(eq(notes.id, id)).get()
  if (!id || !known) return saveNote(db, paperId, input)
  return known.deletedAt || known.paperId !== paperId ? 'taken' : updateNote(db, id, { bodyMd, noteType, sectionHint, tags: tagNames })
}

export function updateNote(
  db: ReaderDatabase,
  noteId: string,
  changes: Partial<Pick<NoteInput, 'bodyMd' | 'noteType' | 'sectionHint' | 'tags'>>,
) {
  return db.transaction((tx) => {
    const { tags: tagNames, ...fields } = changes
    const now = new Date()
    const result = tx.update(notes).set({ ...fields, updatedAt: now })
      .where(and(eq(notes.id, noteId), isNull(notes.deletedAt))).run()
    if (!result.changes) return undefined
    if (tagNames) replaceNoteTags(tx, noteId, tagNames, now)
    return findNote(tx, noteId)
  })
}

/** Attach a note to a paper, or to none. Returns what prevents it. */
export function moveNote(db: ReaderDatabase, noteId: string, paperId: string | null) {
  const note = findNote(db, noteId)
  if (!note || note.paperId === paperId) return null
  if (note.highlightId) return 'This note is about a passage, so it stays with its paper.'
  if (paperId && !findPaper(db, paperId)) return 'Reader could not find this paper.'
  // A page number belongs to the paper it was taken from.
  db.update(notes).set({ paperId, pageNumber: null, updatedAt: new Date() }).where(eq(notes.id, noteId)).run()
  return null
}

/** Undo a deletion. A highlight that was removed in the meantime stays removed. */
export function restoreNote(db: ReaderDatabase, noteId: string) {
  return db.transaction((tx) => {
    const result = tx.update(notes).set({
      deletedAt: null,
      highlightId: sql`(SELECT id FROM highlights WHERE highlights.id = ${notes.highlightId} AND highlights.deleted_at IS NULL)`,
      updatedAt: new Date(),
    }).where(and(eq(notes.id, noteId), isNotNull(notes.deletedAt))).run()
    return result.changes ? findNote(tx, noteId) : undefined
  })
}

export function removeNote(db: ReaderDatabase, noteId: string) {
  const now = new Date()
  return db.update(notes).set({ deletedAt: now, updatedAt: now })
    .where(and(eq(notes.id, noteId), isNull(notes.deletedAt))).run().changes > 0
}
