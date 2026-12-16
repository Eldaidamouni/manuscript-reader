import { check, index, integer, real, sqliteTable, text, unique, uniqueIndex, type AnySQLiteColumn } from 'drizzle-orm/sqlite-core'
import { sql } from 'drizzle-orm'

import type { AiIssue, AskInput } from '../shared/ai'
import type { LiteratureContext, LiteratureSearch, LiteratureSummary, PubMedRecord } from '../shared/literature'
import type { DraftIssue, ManuscriptCheckKind, ManuscriptReason, Project } from '../shared/projects'
import type { HighlightInput } from '../shared/spike'
import type { StoredSynthesis } from '../shared/synthesis'
import type { AiPolicy, Bookmark, OpenAccess, LibraryHighlightInput, MarkStyle, Note, ReadStatus } from '../shared/library'

export const spikeHighlights = sqliteTable(
  'spike_highlights',
  {
    id: text().primaryKey().notNull(),
    pageNumber: integer('page_number').notNull(),
    quote: text().notNull(),
    rects: text({ mode: 'json' }).$type<HighlightInput['rects']>().notNull(),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull(),
  },
  (table) => [
    check('spike_highlight_positive_page_number', sql`${table.pageNumber} > 0`),
  ],
)

const timestamps = () => ({
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
  updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull(),
})

export const papers = sqliteTable('papers', {
  id: text().primaryKey().notNull(),
  title: text().notNull(),
  authors: text({ mode: 'json' }).$type<string[]>().notNull(),
  journal: text(),
  year: integer(),
  doi: text(),
  pmid: text(),
  pmcid: text(),
  abstract: text(),
  citekey: text().unique(),
  readStatus: text('read_status').$type<ReadStatus>().notNull(),
  aiPolicy: text('ai_policy').$type<AiPolicy>().notNull(),
  fileSha256: text('file_sha256').unique(),
  hasTextLayer: integer('has_text_layer', { mode: 'boolean' }).notNull(),
  pageCount: integer('page_count').notNull(),
  ...timestamps(),
  sourceFormat: text('source_format').$type<'docx'>(),
  sourceSha256: text('source_sha256'),
  readingPosition: real('reading_position'),
  lastReadAt: integer('last_read_at'),
  bookmarks: text({ mode: 'json' }).$type<Bookmark[]>().notNull().default([]),
  openAccess: text('open_access', { mode: 'json' }).$type<OpenAccess>(),
  deletedAt: integer('deleted_at', { mode: 'timestamp_ms' }),
  // M52: details a reference list needs, filled from PubMed or Crossref.
  volume: text(),
  issue: text(),
  pages: text(),
  journalAbbrev: text('journal_abbrev'),
  // M63: the PDF is the author's accepted manuscript, so its page numbers differ from the journal's.
  acceptedManuscript: integer('accepted_manuscript', { mode: 'boolean' }).notNull().default(false),
})

export const pages = sqliteTable('pages', {
  id: text().primaryKey().notNull(),
  paperId: text('paper_id').notNull().references(() => papers.id, { onDelete: 'cascade' }),
  pageNumber: integer('page_number').notNull(),
  text: text().notNull(),
  ...timestamps(),
}, (table) => [unique('pages_paper_number_unique').on(table.paperId, table.pageNumber)])

export const highlights = sqliteTable('highlights', {
  id: text().primaryKey().notNull(),
  paperId: text('paper_id').notNull().references(() => papers.id, { onDelete: 'cascade' }),
  pageNumber: integer('page_number').notNull(),
  kind: text().$type<LibraryHighlightInput['kind']>().notNull(),
  color: text().$type<LibraryHighlightInput['color']>().notNull(),
  style: text().$type<MarkStyle>().notNull().default('highlight'),
  rects: text({ mode: 'json' }).$type<LibraryHighlightInput['rects']>().notNull(),
  quote: text(),
  prefix: text(),
  suffix: text(),
  imageDataUrl: text('image_data_url'),
  ...timestamps(),
  deletedAt: integer('deleted_at', { mode: 'timestamp_ms' }),
}, (table) => [index('highlights_paper_idx').on(table.paperId, table.pageNumber)])

export const notes = sqliteTable('notes', {
  id: text().primaryKey().notNull(),
  paperId: text('paper_id').references(() => papers.id, { onDelete: 'cascade' }),
  highlightId: text('highlight_id').references(() => highlights.id, { onDelete: 'set null' }),
  pageNumber: integer('page_number'),
  bodyMd: text('body_md').notNull(),
  noteType: text('note_type').$type<Note['noteType']>().notNull(),
  sectionHint: text('section_hint').$type<NonNullable<Note['sectionHint']>>(),
  aiWritten: integer('ai_written', { mode: 'boolean' }).notNull().default(false),
  ...timestamps(),
  deletedAt: integer('deleted_at', { mode: 'timestamp_ms' }),
}, (table) => [
  index('notes_paper_idx').on(table.paperId, table.pageNumber),
  index('notes_highlight_idx').on(table.highlightId),
])

export const tags = sqliteTable('tags', {
  id: text().primaryKey().notNull(),
  name: text().notNull(),
  normalized: text().notNull().unique(),
  ...timestamps(),
})

export const paperTags = sqliteTable('paper_tags', {
  id: text().primaryKey().notNull(),
  paperId: text('paper_id').notNull().references(() => papers.id, { onDelete: 'cascade' }),
  tagId: text('tag_id').notNull().references(() => tags.id, { onDelete: 'cascade' }),
  ...timestamps(),
}, (table) => [unique('paper_tags_unique').on(table.paperId, table.tagId)])

export const aiThreads = sqliteTable('ai_threads', {
  id: text().primaryKey().notNull(),
  paperId: text('paper_id').references(() => papers.id, { onDelete: 'cascade' }).unique(),
  ...timestamps(),
})

export const aiMessages = sqliteTable('ai_messages', {
  id: text().primaryKey().notNull(),
  threadId: text('thread_id').notNull().references(() => aiThreads.id, { onDelete: 'cascade' }),
  conversationId: text('conversation_id'),
  questionId: text('question_id').references((): AnySQLiteColumn => aiMessages.id, { onDelete: 'cascade' }),
  role: text().$type<'user' | 'assistant'>().notNull(),
  scope: text().$type<AskInput['scope']>().notNull(),
  state: text().$type<'pending' | 'complete' | 'failed'>().notNull(),
  content: text().notNull(),
  provider: text(),
  model: text(),
  inputTokens: integer('input_tokens').notNull().default(0),
  outputTokens: integer('output_tokens').notNull().default(0),
  estimated: integer({ mode: 'boolean' }).notNull().default(false),
  verification: text({ mode: 'json' }).$type<AiIssue[]>().notNull().default([]),
  savedNoteId: text('saved_note_id').references(() => notes.id, { onDelete: 'set null' }),
  costMicros: integer('cost_micros'),
  ...timestamps(),
}, (table) => [index('ai_messages_thread_idx').on(table.threadId, table.createdAt)])

export const aiSettings = sqliteTable('ai_settings', {
  scope: text().primaryKey().notNull(),
  monthlyCap: integer('monthly_cap'),
  monthlyCostCapMicros: integer('monthly_cost_cap_micros'),
  ...timestamps(),
})

export const aiOperations = sqliteTable('ai_operations', {
  id: text().primaryKey().notNull(),
  task: text().notNull(),
  provider: text().notNull(),
  model: text().notNull(),
  inputTokens: integer('input_tokens').notNull(),
  outputTokens: integer('output_tokens').notNull(),
  estimated: integer({ mode: 'boolean' }).notNull(),
  costMicros: integer('cost_micros'),
  paperId: text('paper_id').references(() => papers.id, { onDelete: 'set null' }),
  ...timestamps(),
}, (table) => [index('ai_operations_created_idx').on(table.createdAt)])

export const searches = sqliteTable('searches', {
  id: text().primaryKey().notNull(),
  source: text().$type<LiteratureSearch['source']>().notNull(),
  query: text().notNull(),
  question: text().notNull(),
  paperId: text('paper_id').references(() => papers.id, { onDelete: 'set null' }),
  highlightId: text('highlight_id').references(() => highlights.id, { onDelete: 'set null' }),
  context: text({ mode: 'json' }).$type<LiteratureContext>(),
  summary: text({ mode: 'json' }).$type<LiteratureSummary>(),
  projectId: text('project_id').references((): AnySQLiteColumn => projects.id, { onDelete: 'cascade' }),
  matched: integer(),
  considered: integer(),
  ...timestamps(),
}, (table) => [
  index('searches_project_idx').on(table.projectId),
  index('searches_paper_idx').on(table.paperId),
  index('searches_highlight_idx').on(table.highlightId),
])

export const searchResults = sqliteTable('search_results', {
  id: text().primaryKey().notNull(),
  searchId: text('search_id').notNull().references(() => searches.id, { onDelete: 'cascade' }),
  pmid: text().notNull(),
  record: text({ mode: 'json' }).$type<PubMedRecord>().notNull(),
  rank: integer().notNull(),
  addedPaperId: text('added_paper_id').references(() => papers.id, { onDelete: 'set null' }),
  reason: text(),
  ...timestamps(),
}, (table) => [unique('search_results_pmid_unique').on(table.searchId, table.pmid)])

export const zoteroItems = sqliteTable('zotero_items', {
  id: text().primaryKey().notNull(),
  itemKey: text('item_key').notNull().unique(),
  paperId: text('paper_id').notNull().references(() => papers.id, { onDelete: 'cascade' }),
  ...timestamps(),
})

export const projects = sqliteTable('projects', {
  id: text().primaryKey().notNull(),
  name: text().notNull(),
  targetJournal: text('target_journal'),
  cslStyle: text('csl_style').$type<Project['cslStyle']>().notNull(),
  ...timestamps(),
  deletedAt: integer('deleted_at', { mode: 'timestamp_ms' }),
  // M53: the one-page manuscript as Pandoc Markdown. Null until the old outline is folded into it.
  manuscriptMd: text('manuscript_md'),
  manuscriptVersion: integer('manuscript_version').notNull().default(0),
  // Whether Claude may read the author's own Methods and Results, when, and for which provider. Off until allowed.
  ownTextAi: integer('own_text_ai', { mode: 'boolean' }).notNull().default(false),
  ownTextAiAt: integer('own_text_ai_at', { mode: 'timestamp_ms' }),
  ownTextAiProvider: text('own_text_ai_provider'),
})

export const projectPapers = sqliteTable('project_papers', {
  id: text().primaryKey().notNull(),
  projectId: text('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  paperId: text('paper_id').notNull().references(() => papers.id, { onDelete: 'cascade' }),
  ...timestamps(),
  // Left out of the project's evidence table only. The paper stays in the project, its notes and its writing.
  leftOutAt: integer('left_out_at', { mode: 'timestamp_ms' }),
}, (table) => [unique('project_papers_unique').on(table.projectId, table.paperId)])

export const outlineNodes = sqliteTable('outline_nodes', {
  id: text().primaryKey().notNull(),
  projectId: text('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  parentId: text('parent_id').references((): AnySQLiteColumn => outlineNodes.id, { onDelete: 'cascade' }),
  title: text().notNull(),
  position: integer().notNull(),
  draftMd: text('draft_md').notNull().default(''),
  // The author's instructions that produced the current draft. A draft saved by hand has none.
  draftInstructions: text('draft_instructions'),
  edited: integer({ mode: 'boolean' }).notNull().default(false),
  version: integer().notNull().default(0),
  ...timestamps(),
}, (table) => [index('outline_project_order_idx').on(table.projectId, table.parentId, table.position)])

export const outlineNotes = sqliteTable('outline_notes', {
  id: text().primaryKey().notNull(),
  nodeId: text('node_id').notNull().references(() => outlineNodes.id, { onDelete: 'cascade' }),
  noteId: text('note_id').notNull().references(() => notes.id, { onDelete: 'cascade' }),
  position: integer().notNull(),
  ...timestamps(),
}, (table) => [unique('outline_notes_unique').on(table.nodeId, table.noteId)])

export const draftVersions = sqliteTable('draft_versions', {
  id: text().primaryKey().notNull(),
  nodeId: text('node_id').notNull().references(() => outlineNodes.id, { onDelete: 'cascade' }),
  version: integer().notNull(),
  draftMd: text('draft_md').notNull(),
  instructions: text(),
  ...timestamps(),
}, (table) => [unique('draft_versions_unique').on(table.nodeId, table.version)])

/** Whole-manuscript copies kept before changes, for History. */
export const manuscriptVersions = sqliteTable('manuscript_versions', {
  id: text().primaryKey().notNull(),
  projectId: text('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  version: integer().notNull(),
  markdown: text().notNull(),
  reason: text().$type<ManuscriptReason>().notNull(),
  ...timestamps(),
}, (table) => [index('manuscript_versions_project_idx').on(table.projectId, table.createdAt)])

/** "I checked this" and "about my study / other papers", stored as SHA-256 hashes only, never as sentence text. */
export const manuscriptChecksDismissed = sqliteTable('manuscript_checks_dismissed', {
  id: text().primaryKey().notNull(),
  projectId: text('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  checkHash: text('check_hash').notNull(),
  kind: text().$type<ManuscriptCheckKind>().notNull(),
  ...timestamps(),
}, (table) => [uniqueIndex('manuscript_checks_dismissed_unique').on(table.projectId, table.checkHash)])

/** A plan for one section of a project's manuscript (M59): Claude's paragraphs in order, checked before they are stored. */
export const manuscriptPlans = sqliteTable('manuscript_plans', {
  id: text().primaryKey().notNull(),
  projectId: text('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  section: text().notNull(),
  items: text().notNull(),
  ...timestamps(),
}, (table) => [uniqueIndex('manuscript_plans_section_unique').on(table.projectId, table.section)])

export const projectAnswers = sqliteTable('project_answers', {
  id: text().primaryKey().notNull(),
  projectId: text('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  question: text().notNull(),
  text: text().notNull(),
  issues: text({ mode: 'json' }).$type<DraftIssue[]>().notNull(),
  provider: text().notNull(),
  model: text().notNull(),
  ...timestamps(),
}, (table) => [index('project_answers_project_idx').on(table.projectId, table.createdAt)])

/** The latest comparison across a project's papers. One per project; a new comparison replaces it. */
export const projectSyntheses = sqliteTable('project_syntheses', {
  id: text().primaryKey().notNull(),
  projectId: text('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  // The hash of the table's values when the comparison was made, so the page can say when the table has changed.
  inputHash: text('input_hash').notNull(),
  paperIds: text('paper_ids', { mode: 'json' }).$type<string[]>().notNull(),
  content: text({ mode: 'json' }).$type<StoredSynthesis>().notNull(),
  // Statements the reader removed.
  removed: text({ mode: 'json' }).$type<string[]>().notNull().default([]),
  provider: text().notNull(),
  model: text().notNull(),
  ...timestamps(),
}, (table) => [unique('project_syntheses_project_unique').on(table.projectId)])

export { paperSummaries } from './summary-schema'

export const noteTags = sqliteTable('note_tags', {
  id: text().primaryKey().notNull(),
  noteId: text('note_id').notNull().references(() => notes.id, { onDelete: 'cascade' }),
  tagId: text('tag_id').notNull().references(() => tags.id, { onDelete: 'cascade' }),
  ...timestamps(),
}, (table) => [unique('note_tags_unique').on(table.noteId, table.tagId)])
