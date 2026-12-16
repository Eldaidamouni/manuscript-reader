import { and, desc, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm'
import { ulid } from 'ulid'

import type { Note, Paper } from '../shared/library'
import type { DraftIssue, OutlineNode, Project, ProjectDetails } from '../shared/projects'
import type { ReaderDatabase } from './database'
import { findPaper, listNotesForPapers, listPapers } from './library-store'
import { ReaderError } from './reader-error'
import { draftVersions, highlights, notes, outlineNodes, outlineNotes, papers, projectAnswers, projectPapers, projects } from './schema'
import { readConfirmedSummary } from './summary-store'
import { verifyDraft } from './verify-draft'

const projectFields = {
  id: projects.id, name: projects.name, targetJournal: projects.targetJournal, cslStyle: projects.cslStyle,
}

export function listProjects(db: ReaderDatabase) {
  const paperCount = sql<number>`(SELECT count(*) FROM project_papers JOIN papers ON papers.id = project_papers.paper_id
    WHERE project_papers.project_id = projects.id AND papers.deleted_at IS NULL)`
  return db.select({ ...projectFields, paperCount }).from(projects).where(isNull(projects.deletedAt)).orderBy(desc(projects.updatedAt), projects.name, projects.id).all()
}

export function findProject(db: ReaderDatabase, id: string) {
  return db.select(projectFields).from(projects).where(and(eq(projects.id, id), isNull(projects.deletedAt))).get()
}

export function createProject(db: ReaderDatabase, input: Omit<Project, 'id'>) {
  const now = new Date()
  return db.insert(projects).values({ ...input, id: ulid(), createdAt: now, updatedAt: now }).returning(projectFields).get()
}

export function updateProject(db: ReaderDatabase, id: string, input: Partial<Omit<Project, 'id'>>) {
  return db.update(projects).set({ ...input, updatedAt: new Date() })
    .where(and(eq(projects.id, id), isNull(projects.deletedAt))).returning(projectFields).get()
}

export function deleteProject(db: ReaderDatabase, id: string) {
  return db.update(projects).set({ deletedAt: new Date() })
    .where(and(eq(projects.id, id), isNull(projects.deletedAt))).run().changes > 0
}

export function restoreProject(db: ReaderDatabase, id: string) {
  return db.update(projects).set({ deletedAt: null, updatedAt: new Date() })
    .where(and(eq(projects.id, id), isNotNull(projects.deletedAt))).run().changes > 0
}

export function readProjectPapers(db: ReaderDatabase, id: string) {
  return listPapers(db, { q: '', tag: '', projectId: id })
}

/** The citation keys of the project's papers that are in Recently deleted. They stay linked to the project until purged. */
export function deletedProjectCitekeys(db: ReaderDatabase, id: string) {
  const rows = db.select({ id: papers.id, citekey: papers.citekey }).from(projectPapers)
    .innerJoin(papers, eq(papers.id, projectPapers.paperId))
    .where(and(eq(projectPapers.projectId, id), isNotNull(papers.deletedAt), isNotNull(papers.citekey))).all()
  return new Map(rows.map(({ id: paperId, citekey }) => [citekey as string, paperId]))
}

/** The project's papers in its evidence table: not deleted, and not left out of the table. */
export function tablePapers(db: ReaderDatabase, id: string) {
  const leftOut = new Set(db.select({ id: projectPapers.paperId }).from(projectPapers)
    .where(and(eq(projectPapers.projectId, id), isNotNull(projectPapers.leftOutAt))).all().map((row) => row.id))
  return readProjectPapers(db, id).filter((paper) => !leftOut.has(paper.id))
}

/** Papers left out of the evidence table. They stay in the project. */
export function leftOutPapers(db: ReaderDatabase, id: string) {
  const table = new Set(tablePapers(db, id).map((paper) => paper.id))
  return readProjectPapers(db, id).filter((paper) => !table.has(paper.id))
}

/** Leave a paper out of the project's evidence table, or bring it back. False when the paper is not in the project. */
export function setLeftOut(db: ReaderDatabase, id: string, paperId: string, leftOut: boolean) {
  if (!findProject(db, id)) return false
  return db.update(projectPapers).set({ leftOutAt: leftOut ? new Date() : null, updatedAt: new Date() })
    .where(and(eq(projectPapers.projectId, id), eq(projectPapers.paperId, paperId))).run().changes > 0
}

/** How many projects (not deleted) each paper is in, so removing a value can say where else it shows. */
export function projectCounts(db: ReaderDatabase, paperIds: string[]) {
  if (!paperIds.length) return new Map<string, number>()
  return new Map(db.select({ id: projectPapers.paperId, count: sql<number>`count(*)` }).from(projectPapers)
    .innerJoin(projects, eq(projects.id, projectPapers.projectId))
    .where(and(inArray(projectPapers.paperId, paperIds), isNull(projects.deletedAt)))
    .groupBy(projectPapers.paperId).all().map(({ id, count }) => [id, count]))
}

export function projectPaperIds(db: ReaderDatabase, id: string) {
  return db.select({ id: projectPapers.paperId }).from(projectPapers)
    .where(eq(projectPapers.projectId, id)).all().map((row) => row.id)
}

/** The highlighted passages the notes are attached to: text only, never an area's picture or a removed highlight. */
export function notePassages(db: ReaderDatabase, highlightIds: string[]) {
  if (!highlightIds.length) return new Map<string, { paperId: string; pageNumber: number; quote: string }>()
  const rows = db.select({ id: highlights.id, paperId: highlights.paperId, pageNumber: highlights.pageNumber, quote: highlights.quote })
    .from(highlights).where(and(inArray(highlights.id, highlightIds), eq(highlights.kind, 'text'), isNull(highlights.deletedAt))).all()
  return new Map(rows.flatMap(({ id, paperId, pageNumber, quote }) => quote?.trim() ? [[id, { paperId, pageNumber, quote }] as const] : []))
}

export function draftEvidence(db: ReaderDatabase, members: Paper[], available: Note[], assigned: string[]) {
  const paperById = new Map(members.map((paper) => [paper.id, paper]))
  const noteById = new Map(available.map((note) => [note.id, note]))
  const passages = notePassages(db, assigned.flatMap((id) => noteById.get(id)?.highlightId ?? []))
  const references = new Map<string, Paper>()
  const notes = assigned.flatMap((id) => {
    const note = noteById.get(id)
    const paper = note?.paperId ? paperById.get(note.paperId) : undefined
    if (!note || !paper) return []
    references.set(paper.id, paper)
    // A passage goes out only with its own paper, under that paper's AI setting and citation.
    const found = note.highlightId ? passages.get(note.highlightId) : undefined
    const passage = found?.paperId === paper.id ? { pageNumber: found.pageNumber, quote: found.quote } : undefined
    return [{ noteId: note.id, citekey: paper.citekey, bodyMd: note.bodyMd, ...(passage && { passage }) }]
  })

  const sources = [...references.values()]
  const summaries = sources.map((paper) => ({
    citekey: paper.citekey,
    fields: readConfirmedSummary(db, paper.id),
  }))
  const citekeys = sources.flatMap(({ citekey }) => citekey ?? [])
  const quotes = notes.flatMap(({ passage }) => passage?.quote ?? [])
  // The paper's own words, compared for copied wording and for what the paper cites from elsewhere.
  const quoted = notes.flatMap(({ citekey, passage }) => passage ? [{ citekey, quote: passage.quote }] : [])
  const fields = summaries.flatMap(({ fields }) => Object.values(fields))
  // A page number is where a passage is, not something it says, so it is not evidence for a number.
  const texts = [...notes.map(({ bodyMd }) => bodyMd), ...quotes, ...fields]
  // Whether a note states a finding is for the model to judge, but a few words alone ("Add to intro") cannot.
  const wordsOf = (text: string) => text.match(/[\p{L}\p{N}]+/gu)?.length ?? 0
  const worthAsking = quotes.length > 0 || fields.length > 0 || notes.some(({ bodyMd }) => wordsOf(bodyMd) >= 4)
  return { notes, summaries, sources, citekeys, texts, passages: quoted, worthAsking }
}

function readNodes(db: ReaderDatabase, id: string, members: Paper[], notes: Note[]) {
  const nodeRows = db.select().from(outlineNodes).where(eq(outlineNodes.projectId, id))
    .orderBy(outlineNodes.parentId, outlineNodes.position, outlineNodes.id).all()
  const active = new Set(notes.map((note) => note.id))
  const bindings = db.select({ nodeId: outlineNotes.nodeId, noteId: outlineNotes.noteId }).from(outlineNotes)
    .innerJoin(outlineNodes, eq(outlineNotes.nodeId, outlineNodes.id)).where(eq(outlineNodes.projectId, id))
    .orderBy(outlineNotes.position).all()
  const assignments = new Map<string, string[]>()
  for (const binding of bindings) {
    if (!active.has(binding.noteId)) continue
    const current = assignments.get(binding.nodeId)
    if (current) current.push(binding.noteId)
    else assignments.set(binding.nodeId, [binding.noteId])
  }
  return nodeRows.map(({ id: nodeId, parentId, title, position, draftMd, draftInstructions, version }): OutlineNode => {
    const noteIds = assignments.get(nodeId) ?? []
    const issues = draftMd.trim() ? verifyDraft(draftMd, draftEvidence(db, members, notes, noteIds)) : []
    return { id: nodeId, parentId, title, position, draftMd, draftInstructions, version, noteIds, issues }
  })
}

export function loadProject(db: ReaderDatabase, id: string): ProjectDetails | undefined {
  const project = findProject(db, id)
  if (!project) return
  const papers = readProjectPapers(db, id)
  const notes = listNotesForPapers(db, papers.map((paper) => paper.id))
  return { ...project, papers, notes, nodes: readNodes(db, id, papers, notes) }
}

export function setProjectPapers(db: ReaderDatabase, id: string, selected: string[]) {
  return db.transaction((tx) => {
    if (!findProject(tx, id)) return undefined

    const desired = [...new Set(selected)]
    for (const paperId of desired) {
      if (!findPaper(tx, paperId)) throw new ReaderError(400, 'One of the selected papers is no longer in the library.')
    }
    const current = projectPaperIds(tx, id)
    // A deleted paper keeps its place in the project in case it is restored.
    const removed = current.filter((paperId) => !desired.includes(paperId) && findPaper(tx, paperId))
    if (removed.length) {
      // Once the project has its one page, the old outline is history and is only read, so its note links stay.
      const folded = tx.select({ markdown: projects.manuscriptMd }).from(projects).where(eq(projects.id, id)).get()?.markdown != null
      if (!folded) {
        const nodeIds = tx.select({ id: outlineNodes.id }).from(outlineNodes).where(eq(outlineNodes.projectId, id))
        const removedNoteIds = tx.select({ id: notes.id }).from(notes).where(inArray(notes.paperId, removed))
        tx.delete(outlineNotes).where(and(inArray(outlineNotes.nodeId, nodeIds), inArray(outlineNotes.noteId, removedNoteIds))).run()
      }
      tx.delete(projectPapers).where(and(eq(projectPapers.projectId, id), inArray(projectPapers.paperId, removed))).run()
    }
    const now = new Date()
    for (const paperId of desired.filter((paperId) => !current.includes(paperId))) {
      tx.insert(projectPapers).values({ id: ulid(), projectId: id, paperId, createdAt: now, updatedAt: now }).run()
    }
    tx.update(projects).set({ updatedAt: now }).where(eq(projects.id, id)).run()
    return loadProject(tx, id)
  }, { behavior: 'immediate' })
}

export function findNode(db: ReaderDatabase, projectId: string, nodeId: string) {
  return db.select().from(outlineNodes).where(and(eq(outlineNodes.projectId, projectId), eq(outlineNodes.id, nodeId))).get()
}

function siblingRows(db: ReaderDatabase, projectId: string, parentId: string | null) {
  return db.select({ id: outlineNodes.id, position: outlineNodes.position }).from(outlineNodes)
    .where(and(eq(outlineNodes.projectId, projectId), parentId ? eq(outlineNodes.parentId, parentId) : isNull(outlineNodes.parentId)))
    .orderBy(outlineNodes.position, outlineNodes.id).all()
}

function updatePositions(db: ReaderDatabase, siblings: ReturnType<typeof siblingRows>) {
  const now = new Date()
  siblings.forEach((sibling, position) => {
    if (sibling.position !== position) {
      db.update(outlineNodes).set({ position, updatedAt: now }).where(eq(outlineNodes.id, sibling.id)).run()
    }
  })
}

export function createNode(db: ReaderDatabase, projectId: string, input: { parentId: string | null; title: string }) {
  return db.transaction((tx) => {
    if (!findProject(tx, projectId)) return undefined
    if (input.parentId) {
      const parent = findNode(tx, projectId, input.parentId)
      if (!parent || parent.parentId) throw new ReaderError(400, 'Choose a section in this project as the parent.')
    }

    const id = ulid()
    const now = new Date()
    const position = siblingRows(tx, projectId, input.parentId).length
    tx.insert(outlineNodes).values({ ...input, id, projectId, position, createdAt: now, updatedAt: now }).run()
    return { ...input, id, position, draftMd: '', draftInstructions: null, version: 0, noteIds: [], issues: [] }
  }, { behavior: 'immediate' })
}

/** A draft from Claude keeps the author's instructions that produced it; one saved by hand has none. */
function replaceDraft(db: ReaderDatabase, node: typeof outlineNodes.$inferSelect, draftMd: string, edited: boolean, instructions: string | null) {
  if (node.draftMd === draftMd && node.draftInstructions === instructions) return
  const now = new Date()
  if (node.draftMd.trim()) {
    db.insert(draftVersions).values({
      id: ulid(), nodeId: node.id, draftMd: node.draftMd, instructions: node.draftInstructions, version: node.version,
      createdAt: now, updatedAt: now,
    }).run()
  }
  db.update(outlineNodes).set({ draftMd, draftInstructions: instructions, edited, version: node.version + 1, updatedAt: now })
    .where(eq(outlineNodes.id, node.id)).run()
}

export function updateNode(
  db: ReaderDatabase,
  projectId: string,
  nodeId: string,
  input: { title?: string; position?: number; draftMd?: string },
) {
  return db.transaction((tx) => {
    const node = findNode(tx, projectId, nodeId)
    if (!node) return undefined

    if (input.title !== undefined) {
      tx.update(outlineNodes).set({ title: input.title, updatedAt: new Date() }).where(eq(outlineNodes.id, nodeId)).run()
    }
    if (input.position !== undefined) {
      const siblings = siblingRows(tx, projectId, node.parentId).filter(({ id }) => id !== nodeId)
      siblings.splice(input.position, 0, node)
      updatePositions(tx, siblings)
    }
    if (input.draftMd !== undefined && input.draftMd !== node.draftMd) replaceDraft(tx, node, input.draftMd, true, null)
    return loadProject(tx, projectId)?.nodes.find(({ id }) => id === nodeId)
  }, { behavior: 'immediate' })
}

export function deleteNode(db: ReaderDatabase, projectId: string, nodeId: string) {
  return db.transaction((tx) => {
    const node = findNode(tx, projectId, nodeId)
    if (!node) return false
    if (siblingRows(tx, projectId, nodeId).length) throw new ReaderError(409, 'Move or remove the section’s points first.')

    tx.delete(outlineNodes).where(eq(outlineNodes.id, nodeId)).run()
    updatePositions(tx, siblingRows(tx, projectId, node.parentId))
    return true
  }, { behavior: 'immediate' })
}

export function setNodeNotes(db: ReaderDatabase, projectId: string, nodeId: string, noteIds: string[]) {
  return db.transaction((tx) => {
    if (!findNode(tx, projectId, nodeId)) return undefined
    const project = loadProject(tx, projectId)
    if (!project) return undefined

    const active = new Set(project.notes.map((note) => note.id))
    const chosen = [...new Set(noteIds)]
    if (chosen.some((id) => !active.has(id))) throw new ReaderError(400, 'Assign only notes from papers in this project.')
    // Notes of a deleted paper stay assigned in case the paper is restored.
    tx.delete(outlineNotes).where(and(eq(outlineNotes.nodeId, nodeId), inArray(outlineNotes.noteId, [...active]))).run()
    const now = new Date()
    chosen.forEach((noteId, position) => {
      tx.insert(outlineNotes).values({ id: ulid(), nodeId, noteId, position, createdAt: now, updatedAt: now }).run()
    })
    return loadProject(tx, projectId)?.nodes.find(({ id }) => id === nodeId)
  }, { behavior: 'immediate' })
}

export function saveGeneratedDraft(db: ReaderDatabase, projectId: string, nodeId: string, markdown: string, instructions: string | null = null) {
  const node = findNode(db, projectId, nodeId)
  if (!node) return undefined
  replaceDraft(db, node, markdown, false, instructions)
  return loadProject(db, projectId)?.nodes.find(({ id }) => id === nodeId)
}

export function listDraftVersions(db: ReaderDatabase, nodeId: string) {
  return db.select({ version: draftVersions.version, draftMd: draftVersions.draftMd, instructions: draftVersions.instructions, createdAt: draftVersions.createdAt })
    .from(draftVersions).where(eq(draftVersions.nodeId, nodeId)).orderBy(desc(draftVersions.version)).all()
    .map((version) => ({ ...version, createdAt: version.createdAt.toISOString() }))
}

const answerFields = {
  id: projectAnswers.id, question: projectAnswers.question, text: projectAnswers.text,
  issues: projectAnswers.issues, createdAt: projectAnswers.createdAt,
}

export function listProjectAnswers(db: ReaderDatabase, projectId: string) {
  return db.select(answerFields).from(projectAnswers).where(eq(projectAnswers.projectId, projectId))
    .orderBy(projectAnswers.createdAt, projectAnswers.id).all()
    .map((answer) => ({ ...answer, createdAt: answer.createdAt.toISOString() }))
}

export function saveProjectAnswer(
  db: ReaderDatabase,
  projectId: string,
  input: { question: string; text: string; issues: DraftIssue[]; provider: string; model: string },
) {
  const now = new Date()
  const answer = db.insert(projectAnswers).values({
    ...input, id: ulid(), projectId, createdAt: now, updatedAt: now,
  }).returning(answerFields).get()
  return { ...answer, createdAt: answer.createdAt.toISOString() }
}
