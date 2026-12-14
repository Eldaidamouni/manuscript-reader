import { and, desc, eq, isNull, or } from 'drizzle-orm'
import type { Hono } from 'hono'

import { studyLabel } from '../shared/passages'
import { filterNotes, readNoteFilters, type NoteEntry } from '../shared/notes'
import type { ReaderDatabase } from './database'
import { noteMarkdown } from './library-api'
import { noteFields } from './library-store'
import { highlights, notes, papers, projectPapers, projects } from './schema'

function listEveryNote(db: ReaderDatabase): NoteEntry[] {
  const memberships = new Map<string, string[]>()
  for (const { paperId, projectId } of db.select({ paperId: projectPapers.paperId, projectId: projectPapers.projectId }).from(projectPapers)
    .innerJoin(projects, eq(projects.id, projectPapers.projectId)).where(isNull(projects.deletedAt)).all()) {
    memberships.set(paperId, [...memberships.get(paperId) ?? [], projectId])
  }
  return db.select({
    note: noteFields, updatedAt: notes.updatedAt, quote: highlights.quote, color: highlights.color,
    title: papers.title, authors: papers.authors, year: papers.year,
  }).from(notes)
    .leftJoin(papers, eq(papers.id, notes.paperId))
    .leftJoin(highlights, and(eq(highlights.id, notes.highlightId), isNull(highlights.deletedAt)))
    // Notes of a deleted paper are hidden with it.
    .where(and(isNull(notes.deletedAt), or(isNull(notes.paperId), isNull(papers.deletedAt))))
    .orderBy(desc(notes.updatedAt), desc(notes.id)).all()
    .map(({ note, updatedAt, quote, color, title, authors, year }) => ({
      ...note, updatedAt: updatedAt.toISOString(), quote, color,
      paper: title === null ? null : { title, study: studyLabel({ title, authors: authors ?? [], year }) },
      projectIds: note.paperId ? memberships.get(note.paperId) ?? [] : [],
    }))
}

/** Markdown with one heading per paper, in the order the papers first appear. */
function exportMarkdown(entries: NoteEntry[]) {
  const groups = new Map<string, NoteEntry[]>()
  for (const note of entries) groups.set(note.paperId ?? '', [...groups.get(note.paperId ?? '') ?? [], note])
  return ['# Notes', ...[...groups.values()].flatMap((group) => [
    `## ${(group[0].paper?.title ?? 'Not attached to a paper').replace(/\s+/g, ' ')}`,
    ...group.map((note) => noteMarkdown(note, note.quote)),
  ])].join('\n\n') + '\n'
}

export function registerNoteRoutes(app: Hono, db: ReaderDatabase) {
  app.get('/api/notes/all', (context) => context.json(listEveryNote(db)))

  app.get('/api/notes/all.md', (context) => {
    const filters = readNoteFilters(new URL(context.req.url).searchParams)
    return context.text(exportMarkdown(filterNotes(listEveryNote(db), filters)), 200, {
      'Content-Type': 'text/markdown; charset=UTF-8',
      'Content-Disposition': 'attachment; filename="notes.md"',
    })
  })
}
