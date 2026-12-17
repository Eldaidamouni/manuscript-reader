import { serveStatic } from '@hono/node-server/serve-static'
import type { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { validator } from 'hono/validator'
import { z } from 'zod'

import {
  aiPolicySchema,
  bookmarksUpdateSchema,
  highlightUpdateSchema,
  libraryHighlightInputSchema,
  noteInputSchema,
  noteUpdateSchema,
  paperIdsSchema,
  paperUpdateSchema,
  readingPositionSchema,
  readStatusSchema,
  removedHighlightSchema,
  type Note,
  type Paper,
} from '../shared/library'
import { summaryFieldLabels, type SummaryFields } from '../shared/projects'
import type { ReaderDatabase } from './database'
import { readPaperSummary, summaryKeys } from './summary-store'
import {
  deletePaper,
  deletePapers,
  findPaper,
  listHighlights,
  listNotes,
  listPapers,
  moveNote,
  readPages,
  recordOpening,
  restyleHighlight,
  removeHighlight,
  removeNote,
  restoreHighlight,
  saveHighlight,
  saveBookmarks,
  restoreNote,
  saveNoteOnce,
  saveReadingPosition,
  updateNote,
  updatePaper,
} from './library-store'
import { searchPapers } from './library-search'
import { pdfPath } from './pdf'
import { importPaperFile, maxPdfSize } from './pdf-library'
import { findProject } from './project-store'
const maxNoteSize = 6_250_000
const takenNote = 'This note was deleted, or belongs to another paper.'

const jsonSchema = <Schema extends z.ZodType>(schema: Schema) =>
  validator('json', (value, context) => {
    const parsed = schema.safeParse(value)
    if (!parsed.success) return context.json({ error: 'The submitted fields are invalid.' }, 400)
    return parsed.data
  })

export function noteMarkdown(note: Note, quote: string | null = null) {
  const details = [
    note.pageNumber ? 'Page ' + note.pageNumber : null,
    note.sectionHint,
    note.aiWritten ? 'AI-written' : null,
    note.tags.length ? 'Tags ' + note.tags.join(', ') : null,
  ].filter(Boolean).join(' · ')
  const quoted = quote?.split('\n').map((line) => '> ' + line).join('\n')
  return ['### ' + note.noteType, details ? '*' + details + '*' : '', quoted, note.bodyMd]
    .filter(Boolean).join('\n\n')
}

function notesMarkdown(paper: Paper, notes: Note[], fields: SummaryFields) {
  const citation = [
    paper.authors.join(', '),
    paper.journal,
    paper.year,
    paper.doi ? 'doi: ' + paper.doi : null,
    paper.pmid ? 'PMID: ' + paper.pmid : null,
  ].filter(Boolean).join(' · ')
  const summary = summaryKeys.flatMap((key) => {
    const field = fields[key]
    // A removed value is kept only so it can be restored. It is not part of the paper's notes.
    if (!field || !field.text || field.status === 'empty' || field.status === 'dismissed') return []
    const details = [
      field.pageNumber ? 'Page ' + field.pageNumber : null,
      field.source === 'abstract' ? 'From the abstract only' : null,
      field.status === 'ai_suggested' ? 'AI suggestion' : null,
    ].filter(Boolean).join(' · ')
    return ['### ' + summaryFieldLabels[key], details ? '*' + details + '*' : '', field.text].filter(Boolean)
  })
  return ['# ' + paper.title, citation, ...(summary.length ? ['## Summary', ...summary] : []),
    '## Notes', ...notes.map((note) => noteMarkdown(note))].filter(Boolean).join('\n\n') + '\n'
}

export function registerLibraryRoutes(app: Hono, db: ReaderDatabase, dataDirectory: string) {
  app.get('/api/papers/matches', (context) => context.json(searchPapers(db, (context.req.query('q') ?? '').slice(0, 1000))))

  app.get('/api/papers', (context) => {
    const { q = '', status = '', tag = '', year = '', projectId = '', pdf = '' } = context.req.query()
    const readStatus = readStatusSchema.safeParse(status)
    const publicationYear = /^\d{4}$/.test(year) ? Number(year) : undefined
    if ((status && !readStatus.success) || (year && !publicationYear) || (pdf && pdf !== 'none')) {
      return context.json({ error: 'Choose a valid status, year, and file.' }, 400)
    }
    if (projectId && !findProject(db, projectId)) return context.notFound()
    return context.json(listPapers(db, {
      withoutPdf: pdf === 'none',
      q: q.slice(0, 1000),
      status: readStatus.data,
      tag: tag.trim(),
      year: publicationYear,
      projectId: projectId || undefined,
    }))
  })

  app.post('/api/papers/import', bodyLimit({ maxSize: maxPdfSize + 1024 * 1024 }), async (context) => {
    const form = await context.req.formData().catch(() => undefined)
    const file = form?.get('file')
    if (!(file instanceof File) || file.size === 0) {
      return context.json({ error: 'Choose a PDF or Word file to import.' }, 400)
    }
    if (file.size > maxPdfSize) {
      return context.json({ error: 'Choose a file smaller than 100 MiB.' }, 413)
    }
    const aiPolicy = aiPolicySchema.optional().safeParse(form?.get('aiPolicy') ?? undefined)
    const paperId = z.ulid().optional().safeParse(form?.get('paperId') ?? undefined)
    if (!aiPolicy.success) return context.json({ error: 'Choose a valid AI setting.' }, 400)
    if (!paperId.success) return context.json({ error: 'Choose a valid library paper.' }, 400)

    const { paper, created, fileAdded } = await importPaperFile(db, dataDirectory, Buffer.from(await file.arrayBuffer()), file.name, {
      paperId: paperId.data, aiPolicy: aiPolicy.data, allowOtherDoi: !!paperId.data && form?.get('allowOtherDoi') === '1',
    })
    // Tells a file that completed a known paper from one that was already here.
    context.header('X-Reader-File-Added', fileAdded ? '1' : '0')
    return context.json(paper, created ? 201 : 200)
  })

  app.get('/api/papers/:id', (context) => {
    const paper = findPaper(db, context.req.param('id'))
    return paper ? context.json(paper) : context.notFound()
  })

  app.patch('/api/papers/:id', bodyLimit({ maxSize: maxNoteSize }), jsonSchema(paperUpdateSchema), (context) => {
    const paper = updatePaper(db, context.req.param('id'), context.req.valid('json'))
    return paper ? context.json(paper) : context.notFound()
  })

  app.post('/api/papers/delete', bodyLimit({ maxSize: 256 * 1024 }), jsonSchema(paperIdsSchema), (context) => (
    context.json({ paperIds: deletePapers(db, context.req.valid('json').paperIds) })
  ))

  app.delete('/api/papers/:id', (context) => (
    deletePaper(db, context.req.param('id')) ? context.body(null, 204) : context.notFound()
  ))

  app.put('/api/papers/:id/position', bodyLimit({ maxSize: 256 }), jsonSchema(readingPositionSchema), (context) => (
    saveReadingPosition(db, context.req.param('id'), context.req.valid('json').position) ? context.body(null, 204) : context.notFound()
  ))

  app.put('/api/papers/:id/opened', (context) => (
    recordOpening(db, context.req.param('id')) ? context.body(null, 204) : context.notFound()
  ))

  app.put('/api/papers/:id/bookmarks', bodyLimit({ maxSize: 128 * 1024 }), jsonSchema(bookmarksUpdateSchema), (context) => {
    const bookmarks = saveBookmarks(db, context.req.param('id'), context.req.valid('json').bookmarks)
    return bookmarks ? context.json(bookmarks) : context.notFound()
  })

  app.get('/api/papers/:id/pdf', async (context) => {
    const paper = findPaper(db, context.req.param('id'))
    if (!paper?.fileSha256) return context.notFound()

    const servePdf = serveStatic({ path: pdfPath(dataDirectory, paper.fileSha256) })
    const response = await servePdf(context, async () => { context.res = await context.notFound() })
    return response ?? context.res
  })

  app.get('/api/papers/:id/pages', (context) => {
    const paper = findPaper(db, context.req.param('id'))
    return paper ? context.json(readPages(db, paper.id)) : context.notFound()
  })

  app.get('/api/papers/:id/highlights', (context) => {
    const paper = findPaper(db, context.req.param('id'))
    return paper ? context.json(listHighlights(db, paper.id)) : context.notFound()
  })

  app.post(
    '/api/papers/:id/highlights',
    bodyLimit({ maxSize: 9_000_000 }),
    jsonSchema(libraryHighlightInputSchema),
    (context) => {
      const paper = findPaper(db, context.req.param('id'))
      if (!paper) return context.notFound()

      const input = context.req.valid('json')
      if (Math.max(input.pageNumber, ...input.rects.map((rect) => rect.pageNumber ?? 0)) > paper.pageCount) {
        return context.json({ error: 'The highlight is outside the pages of this PDF.' }, 400)
      }
      if (input.kind === 'text' && !paper.hasTextLayer) {
        return context.json({ error: 'Use an area highlight for a scanned PDF.' }, 400)
      }
      return context.json(saveHighlight(db, paper.id, input), 201)
    },
  )

  app.patch('/api/papers/:id/highlights/:highlightId', bodyLimit({ maxSize: 256 }), jsonSchema(highlightUpdateSchema), (context) => {
    const { id, highlightId } = context.req.param()
    const highlight = restyleHighlight(db, id, highlightId, context.req.valid('json'))
    return highlight ? context.json(highlight) : context.notFound()
  })

  app.delete('/api/papers/:id/highlights/:highlightId', (context) => {
    const { id, highlightId } = context.req.param()
    const removed = removeHighlight(db, id, highlightId)
    return removed ? context.json(removed) : context.notFound()
  })

  app.post('/api/papers/:id/highlights/:highlightId/restore', bodyLimit({ maxSize: 40_000 }), jsonSchema(removedHighlightSchema), (context) => {
    const { id, highlightId } = context.req.param()
    return restoreHighlight(db, id, highlightId, context.req.valid('json').noteIds) ? context.body(null, 204) : context.notFound()
  })

  app.get('/api/papers/:id/notes', (context) => {
    const paper = findPaper(db, context.req.param('id'))
    return paper ? context.json(listNotes(db, paper.id)) : context.notFound()
  })

  app.post('/api/papers/:id/notes', bodyLimit({ maxSize: maxNoteSize }), jsonSchema(noteInputSchema), (context) => {
    const paper = findPaper(db, context.req.param('id'))
    if (!paper) return context.notFound()

    const note = saveNoteOnce(db, paper.id, context.req.valid('json'))
    if (note === 'taken') return context.json({ error: takenNote }, 409)
    return note ? context.json(note, 201) : context.json({ error: 'The highlight does not belong to this paper.' }, 400)
  })

  app.get('/api/papers/:id/notes.md', (context) => {
    const paper = findPaper(db, context.req.param('id'))
    if (!paper) return context.notFound()

    const slug = paper.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 80).replace(/^-|-$/g, '') || 'paper'
    return context.text(notesMarkdown(paper, listNotes(db, paper.id), readPaperSummary(db, paper.id).fields), 200, {
      'Content-Type': 'text/markdown; charset=UTF-8',
      'Content-Disposition': `attachment; filename="${slug}-notes.md"`,
    })
  })

  app.get('/api/notes.md', (context) =>
    context.text(['# Standalone notes', ...listNotes(db, null).map((note) => noteMarkdown(note))].join('\n\n') + '\n', 200, {
      'Content-Type': 'text/markdown; charset=UTF-8',
      'Content-Disposition': 'attachment; filename="standalone-notes.md"',
    }),
  )

  app.get('/api/notes', (context) => context.json(listNotes(db, null, context.req.query('q')?.slice(0, 1000))))

  app.post('/api/notes', bodyLimit({ maxSize: maxNoteSize }), jsonSchema(noteInputSchema), (context) => {
    const note = saveNoteOnce(db, null, context.req.valid('json'))
    if (note === 'taken') return context.json({ error: takenNote }, 409)
    return note ? context.json(note, 201) : context.json({ error: 'A standalone note cannot be attached to a highlight.' }, 400)
  })

  app.patch('/api/notes/:id', bodyLimit({ maxSize: maxNoteSize }), jsonSchema(noteUpdateSchema), (context) => {
    const { paperId, ...fields } = context.req.valid('json')
    const problem = paperId === undefined ? null : moveNote(db, context.req.param('id'), paperId)
    if (problem) return context.json({ error: problem }, 400)
    const note = updateNote(db, context.req.param('id'), fields)
    return note ? context.json(note) : context.notFound()
  })

  app.post('/api/notes/:id/restore', (context) => {
    const note = restoreNote(db, context.req.param('id'))
    return note ? context.json(note) : context.notFound()
  })

  app.delete('/api/notes/:id', (context) =>
    removeNote(db, context.req.param('id')) ? context.body(null, 204) : context.notFound(),
  )
}
