import { and, desc, eq, isNull, ne, sql } from 'drizzle-orm'
import { ulid } from 'ulid'

import type { Manuscript, ManuscriptCheckKind, ManuscriptReason } from '../shared/projects'
import type { LlmProvider } from './adapters/llm'
import type { ReaderDatabase } from './database'
import { listNotesForPapers } from './library-store'
import { ownTextAllowed } from './own-text-api'
import { notePassages, readProjectPapers } from './project-store'
import { ReaderError } from './reader-error'
import { manuscriptChecksDismissed, manuscriptVersions, outlineNodes, projects } from './schema'
import { readConfirmedSummary } from './summary-store'
import { manuscriptSentences, sentenceHash, sentenceRole, studySentences, verifyManuscript, type PaperEvidence } from './verify-manuscript'

/** The text a project without an outline starts with. The project name is the title, added at export. */
export const manuscriptTemplate = '## Introduction\n\n## Methods\n\n## Results\n\n## Discussion\n'
const autosaveInterval = 10 * 60_000

function liveProject(db: ReaderDatabase, projectId: string) {
  return db.select({
    markdown: projects.manuscriptMd, version: projects.manuscriptVersion,
  }).from(projects).where(and(eq(projects.id, projectId), isNull(projects.deletedAt))).get()
}

/** A section title as a heading. "@", "[" and "]" would make it a citation or a link, so they are escaped. */
const headingText = (title: string) => title.replace(/\s+/gu, ' ').trim().replace(/[\\@[\]]/gu, '\\$&')
/** A draft line that starts with "#" stays text: in the one manuscript it would otherwise become a heading. */
const escapeDraft = (draft: string) => draft.trim().split('\n').map((line) => line.replace(/^( {0,3})#/u, '$1\\#')).join('\n')

/**
 * The old outline as one text: each section's heading, then the section's own paragraph and its points' paragraphs in
 * outline order, without the points' titles. The copy kept in History also has the points' titles as "### " headings,
 * so nothing the author wrote is only in the old tables.
 */
export function foldedText(nodes: (typeof outlineNodes.$inferSelect)[]) {
  const children = new Map<string | null, typeof nodes>()
  for (const node of nodes) children.set(node.parentId, [...children.get(node.parentId) ?? [], node])
  for (const siblings of children.values()) siblings.sort((left, right) => left.position - right.position || left.id.localeCompare(right.id))

  const manuscript: string[] = []
  const outline: string[] = []
  for (const section of children.get(null) ?? []) {
    manuscript.push('## ' + headingText(section.title))
    outline.push('## ' + headingText(section.title))
    if (section.draftMd.trim()) {
      manuscript.push(escapeDraft(section.draftMd))
      outline.push(escapeDraft(section.draftMd))
    }
    for (const point of children.get(section.id) ?? []) {
      outline.push('### ' + headingText(point.title))
      if (point.draftMd.trim()) {
        manuscript.push(escapeDraft(point.draftMd))
        outline.push(escapeDraft(point.draftMd))
      }
    }
  }
  return { manuscript: manuscript.join('\n\n') + '\n', outline: outline.join('\n\n') + '\n' }
}

/**
 * Fold the old outline into the manuscript, once. Runs inside the caller's transaction. The outline tables and draft
 * versions are only read; the project's own updated time stays as it was, so opening Write does not reorder projects.
 */
function foldIn(db: ReaderDatabase, projectId: string) {
  const project = liveProject(db, projectId)
  if (!project || project.markdown !== null) return
  const nodes = db.select().from(outlineNodes).where(eq(outlineNodes.projectId, projectId)).all()
  const now = new Date()
  if (nodes.length) {
    const { manuscript, outline } = foldedText(nodes)
    db.insert(manuscriptVersions).values({
      id: ulid(), projectId, version: 0, markdown: outline, reason: 'migrated', createdAt: now, updatedAt: now,
    }).run()
    db.update(projects).set({ manuscriptMd: manuscript, manuscriptVersion: 1 }).where(eq(projects.id, projectId)).run()
  } else {
    db.update(projects).set({ manuscriptMd: manuscriptTemplate, manuscriptVersion: 1 }).where(eq(projects.id, projectId)).run()
  }
}

export function foldOutline(db: ReaderDatabase, projectId: string) {
  // Only a project not yet folded takes the write lock.
  if (liveProject(db, projectId)?.markdown !== null) return
  db.transaction((tx) => foldIn(tx, projectId), { behavior: 'immediate' })
}

/** Whether the old outline is now read-only for this project. */
export function isFolded(db: ReaderDatabase, projectId: string) {
  const project = liveProject(db, projectId)
  return !!project && project.markdown !== null
}

/** The manuscript text, folding the old outline first if this is the first time it is read. */
export function readManuscript(db: ReaderDatabase, projectId: string) {
  foldOutline(db, projectId)
  const project = liveProject(db, projectId)
  if (!project || project.markdown === null) return undefined
  return { markdown: project.markdown, version: project.version }
}

/**
 * The text a project cites from, without folding the old outline: the manuscript once there is one, otherwise what
 * the outline would fold into. For counting citations before a cited paper leaves the project or the library.
 */
export function citingText(db: ReaderDatabase, projectId: string) {
  const markdown = db.select({ markdown: projects.manuscriptMd }).from(projects).where(eq(projects.id, projectId)).get()?.markdown
  if (markdown != null) return markdown
  const nodes = db.select().from(outlineNodes).where(eq(outlineNodes.projectId, projectId)).all()
  return nodes.length ? foldedText(nodes).manuscript : ''
}

/** What each project paper offers the checks: its notes, highlighted passages, confirmed summary values and abstract. */
export function projectEvidence(db: ReaderDatabase, projectId: string): PaperEvidence[] {
  const members = readProjectPapers(db, projectId)
  const notes = listNotesForPapers(db, members.map(({ id }) => id))
  const passages = notePassages(db, notes.flatMap(({ highlightId }) => highlightId ?? []))
  return members.flatMap((paper) => {
    if (!paper.citekey) return []
    const own = notes.filter((note) => note.paperId === paper.id)
    const quotes = own.flatMap(({ highlightId }) => {
      const found = highlightId ? passages.get(highlightId) : undefined
      return found?.paperId === paper.id ? [found.quote] : []
    })
    const abstract = paper.abstract?.trim() ? [paper.abstract] : []
    return [{
      citekey: paper.citekey,
      texts: [...own.map(({ bodyMd }) => bodyMd), ...quotes, ...Object.values(readConfirmedSummary(db, paper.id)), ...abstract],
      passages: [...quotes, ...abstract],
    }]
  })
}

function checkRows(db: ReaderDatabase, projectId: string) {
  return db.select({ hash: manuscriptChecksDismissed.checkHash, kind: manuscriptChecksDismissed.kind })
    .from(manuscriptChecksDismissed).where(eq(manuscriptChecksDismissed.projectId, projectId)).all()
}

/**
 * Whether a sentence of the saved page is about the author's own study (rule 14): any sentence of the Abstract,
 * Methods, Results or Conclusion, whatever the author marked it, and elsewhere a sentence the checks read as about the
 * author's study or that the author marked so. Null when the saved page does not hold the sentence; the outline is not
 * folded to find out. A sentence written twice counts as own if either place is.
 */
export function savedSentenceIsOwn(db: ReaderDatabase, projectId: string, sentence: string): boolean | null {
  const markdown = liveProject(db, projectId)?.markdown
  if (markdown == null) return null
  const hash = sentenceHash(sentence)
  const found = manuscriptSentences(markdown).filter(({ text }) => sentenceHash(text) === hash)
  if (!found.length) return null
  const override = checkRows(db, projectId).find((row) => row.hash === hash && row.kind !== 'checked')?.kind as 'own' | 'literature' | undefined
  return found.some((place) => place.kind !== 'literature' || sentenceRole(place, override) !== 'literature')
}

/**
 * The manuscript with its checks, each marked when the author has said "I checked this", and whether Claude may read
 * the owner's own text with the provider in use (the one consent rule; false without a provider).
 */
export function manuscriptView(db: ReaderDatabase, projectId: string, provider: LlmProvider | null = null): Manuscript | undefined {
  const manuscript = readManuscript(db, projectId)
  if (!manuscript) return undefined
  const rows = checkRows(db, projectId)
  const overrides = new Map(rows.flatMap(({ hash, kind }) => kind === 'checked' ? [] : [[hash, kind] as const]))
  const issues = verifyManuscript(manuscript.markdown, {
    papers: projectEvidence(db, projectId),
    dismissed: new Set(rows.flatMap(({ hash, kind }) => kind === 'checked' ? [hash] : [])),
    overrides,
  })
  return { ...manuscript, issues, studySentences: studySentences(manuscript.markdown, overrides), ownTextAi: ownTextAllowed(db, projectId, provider) }
}

function keepCopy(db: ReaderDatabase, projectId: string, current: { markdown: string; version: number }, reason: ManuscriptReason, now: Date) {
  db.insert(manuscriptVersions).values({
    id: ulid(), projectId, version: current.version, markdown: current.markdown, reason, createdAt: now, updatedAt: now,
  }).run()
}

function current(db: ReaderDatabase, projectId: string, expectedVersion: number) {
  foldIn(db, projectId)
  const project = liveProject(db, projectId)
  if (!project || project.markdown === null) return undefined
  if (project.version !== expectedVersion) {
    throw new ReaderError(409, 'The manuscript was changed elsewhere. Reload it before saving.')
  }
  return { markdown: project.markdown, version: project.version }
}

/**
 * The only writer of the manuscript text. A save must name the version it was based on, so a stale page cannot
 * overwrite newer text. A copy is kept before a Keep, Replace or upload, and otherwise once every 10 minutes of edits.
 */
export function saveManuscript(
  db: ReaderDatabase,
  projectId: string,
  input: { markdown: string; expectedVersion: number; snapshot?: ManuscriptReason },
  now = new Date(),
) {
  return db.transaction((tx) => {
    const saved = current(tx, projectId, input.expectedVersion)
    if (!saved) return undefined
    if (saved.markdown === input.markdown) return { version: saved.version }
    if (input.snapshot) {
      keepCopy(tx, projectId, saved, input.snapshot, now)
    } else {
      // The copy from the old outline does not count: the first edit after the fold keeps the folded text.
      const latest = tx.select({ createdAt: manuscriptVersions.createdAt }).from(manuscriptVersions)
        .where(and(eq(manuscriptVersions.projectId, projectId), ne(manuscriptVersions.reason, 'migrated')))
        .orderBy(desc(manuscriptVersions.createdAt)).limit(1).get()
      if (!latest || now.getTime() - latest.createdAt.getTime() >= autosaveInterval) keepCopy(tx, projectId, saved, 'autosave', now)
    }
    const version = saved.version + 1
    tx.update(projects).set({ manuscriptMd: input.markdown, manuscriptVersion: version, updatedAt: now }).where(eq(projects.id, projectId)).run()
    return { version }
  }, { behavior: 'immediate' })
}

const versionFields = {
  id: manuscriptVersions.id, version: manuscriptVersions.version, reason: manuscriptVersions.reason,
  createdAt: manuscriptVersions.createdAt, markdown: manuscriptVersions.markdown,
}

export function listManuscriptVersions(db: ReaderDatabase, projectId: string) {
  return db.select(versionFields).from(manuscriptVersions).where(eq(manuscriptVersions.projectId, projectId))
    // Copies made in the same millisecond keep the order they were made in.
    .orderBy(desc(manuscriptVersions.createdAt), desc(sql`rowid`)).all()
    .map(({ markdown, createdAt, ...version }) => ({ ...version, createdAt: createdAt.toISOString(), characters: markdown.length }))
}

export function findManuscriptVersion(db: ReaderDatabase, projectId: string, versionId: string) {
  const found = db.select(versionFields).from(manuscriptVersions)
    .where(and(eq(manuscriptVersions.projectId, projectId), eq(manuscriptVersions.id, versionId))).get()
  return found && { ...found, createdAt: found.createdAt.toISOString(), characters: found.markdown.length }
}

/** Restore always keeps the current text first, so a restore can itself be undone from History. */
export function restoreManuscriptVersion(db: ReaderDatabase, projectId: string, versionId: string, expectedVersion: number, now = new Date()) {
  return db.transaction((tx) => {
    const saved = current(tx, projectId, expectedVersion)
    if (!saved) return undefined
    const copy = findManuscriptVersion(tx, projectId, versionId)
    if (!copy) throw new ReaderError(404, 'This copy is no longer in History.')
    keepCopy(tx, projectId, saved, 'before-restore', now)
    const version = saved.version + 1
    tx.update(projects).set({ manuscriptMd: copy.markdown, manuscriptVersion: version, updatedAt: now }).where(eq(projects.id, projectId)).run()
    return { version }
  }, { behavior: 'immediate' })
}

/** "I checked this" for one warning, or "about my study / other papers" for one sentence: a hash and its kind, nothing else. */
export function setManuscriptCheck(db: ReaderDatabase, projectId: string, hash: string, kind: ManuscriptCheckKind) {
  const now = new Date()
  db.insert(manuscriptChecksDismissed).values({ id: ulid(), projectId, checkHash: hash, kind, createdAt: now, updatedAt: now })
    .onConflictDoUpdate({ target: [manuscriptChecksDismissed.projectId, manuscriptChecksDismissed.checkHash], set: { kind, updatedAt: now } })
    .run()
}

export function deleteManuscriptCheck(db: ReaderDatabase, projectId: string, hash: string) {
  db.delete(manuscriptChecksDismissed)
    .where(and(eq(manuscriptChecksDismissed.projectId, projectId), eq(manuscriptChecksDismissed.checkHash, hash))).run()
}

/** The author's "about my study / other papers" choices, by sentence hash. */
export function manuscriptOverrides(db: ReaderDatabase, projectId: string) {
  return new Map(checkRows(db, projectId).flatMap(({ hash, kind }) => kind === 'checked' ? [] : [[hash, kind] as const]))
}

const sectionHeading = /^ {0,3}##[ \t]+(.*?)(?:[ \t]+#+)?[ \t\r]*$/u

/**
 * The "## " headings of a project's manuscript, for choosing where Claude's paragraph goes. A project whose page was
 * never opened is not folded here: its old outline's sections, or the template's, are what the page will show.
 */
export function manuscriptSections(db: ReaderDatabase, projectId: string) {
  const project = liveProject(db, projectId)
  if (!project) return undefined
  if (project.markdown !== null) {
    return project.markdown.split('\n').flatMap((line) => sectionHeading.exec(line)?.[1]?.trim() || [])
  }
  const sections = db.select({ title: outlineNodes.title, position: outlineNodes.position, id: outlineNodes.id }).from(outlineNodes)
    .where(and(eq(outlineNodes.projectId, projectId), isNull(outlineNodes.parentId))).all()
    .sort((left, right) => left.position - right.position || left.id.localeCompare(right.id))
    .map(({ title }) => title.replace(/\s+/gu, ' ').trim())
  return sections.length ? sections : manuscriptTemplate.split('\n').flatMap((line) => sectionHeading.exec(line)?.[1] ?? [])
}
