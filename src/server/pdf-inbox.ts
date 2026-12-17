import { readdir, readFile, lstat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { readFileSync, writeFileSync } from 'node:fs'
import type { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { validator } from 'hono/validator'
import { ulid } from 'ulid'
import type { z } from 'zod'

import { studyLabel } from '../shared/passages'
import {
  libraryLinkSettingSchema, pdfInboxAttachSchema, pdfInboxExpectSchema, pdfInboxIgnoreSchema, pdfInboxStartSchema, pdfInboxStopSchema,
  type PdfInboxState,
} from '../shared/pdf-inbox'
import type { ReaderDatabase } from './database'
import { normalizeDoi } from './identifiers'
import { findPaper, findPaperByDoi, findPaperByHash } from './library-store'
import { extractPdf, looksLikePdf, pdfSha256 } from './pdf'
import { importPaperPdf, maxPdfSize } from './pdf-library'
import { ReaderError } from './reader-error'

export type PdfInboxOptions = { downloadsFolder?: string }

/** The folder the browser saves to: READER_DOWNLOADS_DIR, else ~/Downloads. Tests and trial runs use their own. */
export const defaultDownloadsFolder = () => process.env.READER_DOWNLOADS_DIR?.trim() || join(homedir(), 'Downloads')

const deniedFolder = 'Reader can’t open your Downloads folder. Allow it in System Settings › Privacy & Security › Files and Folders, then open Get PDFs again.'
/** A dialog left open but no longer asking is closed after this long, so Reader never keeps looking on its own. */
const idleLimit = 10 * 60 * 1000
/** How often Reader looks in Downloads by itself while Get PDFs is open (M66). */
const lookEvery = 1500

type Look = { size: number; modified: number; done: boolean }
type Unsure = { id: string; fileName: string; title: string | null; doi: string | null; expected: string | null; bytes: Buffer }
type Session = {
  token: string | null; startedAt: number; lastAsked: number; waiting: Set<string>; expected: string | null
  looks: Map<string, Look>; attached: string[]; unsure: Map<string, Unsure>; problem: string | null
  /** The look in progress, so the server's own looks and the window's checks take turns. */
  looking: Promise<void> | null
}

const jsonBody = <Schema extends z.ZodType>(schema: Schema) => validator('json', (value, context) => {
  const parsed = schema.safeParse(value)
  return parsed.success ? parsed.data as z.infer<Schema> : context.json({ error: 'The submitted fields are invalid.' }, 400)
})

export function registerPdfInboxRoutes(app: Hono, db: ReaderDatabase, dataDirectory: string, options: PdfInboxOptions = {}) {
  const folder = options.downloadsFolder ?? defaultDownloadsFolder()
  let session: Session | null = null
  // Reader looks by itself while a session is open (M66): when the browser covers Reader's window, macOS slows the
  // window's timers, so its checks alone could leave a downloaded PDF waiting for minutes.
  let timer: ReturnType<typeof setInterval> | null = null
  const stopLooking = () => {
    if (timer) clearInterval(timer)
    timer = null
  }

  const label = (paperId: string) => {
    const paper = findPaper(db, paperId)
    return paper ? { paperId, study: studyLabel(paper) } : null
  }

  function state(): PdfInboxState {
    if (!session) return { watching: false, problem: null, attached: [], unsure: [] }
    return {
      watching: true,
      problem: session.problem,
      attached: session.attached.flatMap((paperId) => {
        const paper = findPaper(db, paperId)
        return paper ? [{ paperId, study: studyLabel(paper), acceptedManuscript: !!paper.acceptedManuscript }] : []
      }),
      unsure: [...session.unsure.values()].map(({ id, fileName, title, doi, expected }) => ({
        id, fileName, title, doi, expected: expected ? label(expected) : null,
      })),
    }
  }

  /** ownersChoice: the owner picked the paper after seeing the file's title and DOI, so a different DOI does not stop it (M75). */
  function attach(current: Session, paperId: string, bytes: Buffer, fileName: string, ownersChoice = false) {
    return importPaperPdf(db, dataDirectory, bytes, fileName, { paperId, allowOtherDoi: ownersChoice }).then(({ paper }) => {
      current.waiting.delete(paperId)
      if (!current.attached.includes(paper.id)) current.attached.push(paper.id)
    })
  }

  /** Read one settled file: attach it when its DOI is a waiting paper's, else keep it for the owner to decide. */
  async function take(current: Session, fileName: string) {
    const bytes = await readFile(join(folder, fileName))
    if (!looksLikePdf(bytes) || findPaperByHash(db, pdfSha256(bytes))) return
    const meta = await extractPdf(bytes, fileName).catch(() => null)
    if (!meta) return
    const doi = meta.doi ? normalizeDoi(meta.doi) : null
    // Another copy of a paper that already has its PDF, such as the browser saving it twice: publishers stamp each
    // download, so the bytes differ, but the DOI is the same (M65). Skipped like an identical file.
    if (doi && findPaperByDoi(db, doi)?.fileSha256) return
    const match = doi ? [...current.waiting].find((paperId) => {
      const paper = findPaper(db, paperId)
      return !!paper?.doi && !paper.fileSha256 && normalizeDoi(paper.doi) === doi
    }) : undefined
    if (match) {
      try {
        await attach(current, match, bytes, fileName)
        return
      } catch {
        // Shown to the owner instead, who can try again or leave it.
      }
    }
    const id = ulid()
    current.unsure.set(id, { id, fileName, title: meta.title, doi, expected: current.expected, bytes })
  }

  /** Look in the folder once, or join the look already in progress. */
  function look(current: Session) {
    current.looking ??= lookNow(current).finally(() => { current.looking = null })
    return current.looking
  }

  /** A file is read only after two looks find the same size and time, so a download in progress is left alone. */
  async function lookNow(current: Session) {
    let names: string[]
    try {
      names = await readdir(folder)
      current.problem = null
    } catch {
      current.problem = deniedFolder
      return
    }
    for (const fileName of names.sort()) {
      if (!/\.pdf$/i.test(fileName) || fileName.startsWith('.')) continue
      const stats = await lstat(join(folder, fileName)).catch(() => null)
      if (!stats?.isFile() || stats.size > maxPdfSize || stats.mtimeMs < current.startedAt - 2000) continue
      const seen = current.looks.get(fileName)
      if (seen && seen.size === stats.size && seen.modified === stats.mtimeMs) {
        if (seen.done) continue
        seen.done = true
        // A file that cannot be read is skipped; the owner can still use Add PDF.
        await take(current, fileName).catch(() => undefined)
        continue
      }
      current.looks.set(fileName, { size: stats.size, modified: stats.mtimeMs, done: false })
    }
  }

  /** The open session, unless the window stopped asking long ago. */
  function current() {
    if (session && Date.now() - session.lastAsked > idleLimit) session = null
    if (!session) stopLooking()
    return session
  }

  function active() {
    const open = current()
    if (open) open.lastAsked = Date.now()
    return open
  }

  app.post('/api/pdf-inbox/start', bodyLimit({ maxSize: 64 * 1024 }), jsonBody(pdfInboxStartSchema), async (context) => {
    const now = Date.now()
    const { paperIds, token } = context.req.valid('json')
    const waiting = new Set(paperIds.filter((paperId) => {
      const paper = findPaper(db, paperId)
      return !!paper && !paper.fileSha256
    }))
    session = { token: token ?? null, startedAt: now, lastAsked: now, waiting, expected: null, looks: new Map(), attached: [], unsure: new Map(), problem: null, looking: null }
    stopLooking()
    timer = setInterval(() => {
      const open = current()
      if (open) void look(open).catch(() => undefined)
    }, lookEvery)
    // The server process must not stay alive for this alone.
    timer.unref?.()
    await look(session)
    return context.json(state())
  })

  app.post('/api/pdf-inbox/check', async (context) => {
    const current = active()
    if (current) await look(current)
    return context.json(state())
  })

  app.post('/api/pdf-inbox/expect', bodyLimit({ maxSize: 1024 }), jsonBody(pdfInboxExpectSchema), (context) => {
    const current = active()
    if (!current) throw new ReaderError(409, 'Open Get PDFs again.')
    current.expected = context.req.valid('json').paperId
    return context.json(state())
  })

  app.post('/api/pdf-inbox/attach', bodyLimit({ maxSize: 1024 }), jsonBody(pdfInboxAttachSchema), async (context) => {
    const current = active()
    const { fileId, paperId } = context.req.valid('json')
    const file = current?.unsure.get(fileId)
    if (!current || !file) throw new ReaderError(404, 'This PDF is no longer waiting. Open Get PDFs again.')
    await attach(current, paperId, file.bytes, file.fileName, true)
    current.unsure.delete(fileId)
    return context.json(state())
  })

  app.post('/api/pdf-inbox/ignore', bodyLimit({ maxSize: 1024 }), jsonBody(pdfInboxIgnoreSchema), (context) => {
    active()?.unsure.delete(context.req.valid('json').fileId)
    return context.json(state())
  })

  app.post('/api/pdf-inbox/stop', bodyLimit({ maxSize: 1024 }), jsonBody(pdfInboxStopSchema), (context) => {
    const { token } = context.req.valid('json')
    if (!token || session?.token === token) {
      session = null
      stopLooking()
    }
    return context.json(state())
  })

  // The library's proxy link, kept in the library folder. Reader only opens it in the browser and never fetches through it.
  const linkFile = join(dataDirectory, 'library-link.json')
  const savedPrefix = () => {
    try {
      const parsed = libraryLinkSettingSchema.safeParse(JSON.parse(readFileSync(linkFile, 'utf8')))
      return parsed.success ? parsed.data.prefix : null
    } catch {
      return null
    }
  }
  app.get('/api/settings/library-link', (context) => context.json({ prefix: savedPrefix() }))
  app.put('/api/settings/library-link', bodyLimit({ maxSize: 2048 }), validator('json', (value, context) => {
    const parsed = libraryLinkSettingSchema.safeParse(value)
    return parsed.success ? parsed.data : context.json({ error: parsed.error.issues[0]?.message ?? 'Enter your library’s link.' }, 400)
  }), (context) => {
    const { prefix } = context.req.valid('json')
    writeFileSync(linkFile, JSON.stringify({ prefix: prefix || null }))
    return context.json({ prefix: prefix || null })
  })
}
