import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'

import { paperSchema } from '../../src/shared/library'
import { libraryLink, pdfInboxStateSchema } from '../../src/shared/pdf-inbox'
import { createApp } from '../../src/server/app'
import { openDatabase, type ReaderAppDatabase } from '../../src/server/database'
import { acceptedManuscript } from '../../src/server/pdf'
import { papers } from '../../src/server/schema'
import { textPdf } from './text-pdf'

const origin = 'http://127.0.0.1'

async function withInbox(run: (tools: {
  db: ReaderAppDatabase; downloads: string; directory: string
  call: (method: string, path: string, body?: unknown) => Promise<Response>
  reference: (doi: string | null, title: string) => Promise<string>
  check: () => Promise<ReturnType<typeof pdfInboxStateSchema.parse>>
  upload: (lines: string[]) => Promise<ReturnType<typeof paperSchema.parse>>
  sendForm: (form: FormData) => Promise<Response>
}) => Promise<void>, { folder }: { folder?: (root: string) => string } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'reader-m63-'))
  const directory = join(root, 'data')
  const downloads = join(root, 'Downloads')
  await mkdir(directory)
  await mkdir(downloads)
  const { db, close } = openDatabase(directory)
  const app = createApp(db, directory, { downloadsFolder: folder?.(root) ?? downloads })
  const call = async (method: string, path: string, body?: unknown) => app.request(origin + path, {
    method, headers: { 'Content-Type': 'application/json', Origin: origin }, body: body === undefined ? undefined : JSON.stringify(body),
  })
  try {
    await run({
      db, downloads, directory, call,
      reference: async (doi, title) => paperSchema.parse(await (await call('POST', '/api/references', {
        title, authors: ['Ann Zed'], journal: null, year: 2020, doi, pmid: null, pmcid: null, abstract: 'A short abstract.',
      })).json()).id,
      check: async () => pdfInboxStateSchema.parse(await (await call('POST', '/api/pdf-inbox/check')).json()),
      sendForm: async (form) => app.request(origin + '/api/papers/import', { method: 'POST', headers: { Origin: origin }, body: form }),
      upload: async (lines) => {
        const form = new FormData()
        form.append('file', new File([new Uint8Array(textPdf(lines))], 'paper.pdf', { type: 'application/pdf' }))
        return paperSchema.parse(await (await app.request(origin + '/api/papers/import', { method: 'POST', headers: { Origin: origin }, body: form })).json())
      },
    })
  } finally {
    close()
    await rm(root, { recursive: true, force: true })
  }
}

const fileOf = (db: ReaderAppDatabase, id: string) => db.select({ id: papers.id, sha: papers.fileSha256 }).from(papers).all().find((row) => row.id === id)?.sha ?? null

it('attaches a downloaded PDF only when its DOI matches a waiting paper, and asks about any other', () => withInbox(async ({ db, downloads, call, reference, check }) => {
  const alpha = await reference('10.5555/alpha.1', 'Alpha cohort study')
  const beta = await reference('10.5555/beta.2', 'Beta trial of a new drug')
  // A PDF already in Downloads before Get PDFs opened is not looked at.
  await writeFile(join(downloads, 'old.pdf'), textPdf(['Alpha cohort study', 'doi:10.5555/alpha.1', 'An older copy']))
  const past = new Date(Date.now() - 60 * 60 * 1000)
  await utimes(join(downloads, 'old.pdf'), past, past)

  expect((await check()).watching).toBe(false)
  const started = pdfInboxStateSchema.parse(await (await call('POST', '/api/pdf-inbox/start', { paperIds: [alpha, beta] })).json())
  expect(started).toMatchObject({ watching: true, problem: null, attached: [], unsure: [] })
  expect((await check()).attached).toEqual([])

  await writeFile(join(downloads, 'alpha.pdf'), textPdf(['Alpha cohort study', 'doi:10.5555/alpha.1', 'Methods and results.']))
  await writeFile(join(downloads, 'partial.pdf.download'), textPdf(['doi:10.5555/beta.2']))
  await writeFile(join(downloads, 'partial.crdownload'), textPdf(['doi:10.5555/beta.2']))
  // The size is checked twice before a file is read, so a download still being written is never taken.
  await check()
  const matched = await check()
  expect(matched.attached).toEqual([{ paperId: alpha, study: 'Zed 2020', acceptedManuscript: false }])
  expect(fileOf(db, alpha)).not.toBeNull()
  expect(fileOf(db, beta)).toBeNull()

  // The owner opens Beta; a PDF without its DOI, or with another, waits for the owner.
  expect((await call('POST', '/api/pdf-inbox/expect', { paperId: beta })).status).toBe(200)
  await writeFile(join(downloads, 'no-doi.pdf'), textPdf(['Beta trial of a new drug', 'Results were mixed.']))
  await writeFile(join(downloads, 'other.pdf'), textPdf(['Another paper entirely', 'doi:10.5555/other.9']))
  await check()
  const asking = await check()
  expect(asking.unsure.map(({ fileName, expected }) => ({ fileName, expected }))).toEqual([
    { fileName: 'no-doi.pdf', expected: { paperId: beta, study: 'Zed 2020' } },
    { fileName: 'other.pdf', expected: { paperId: beta, study: 'Zed 2020' } },
  ])
  expect(fileOf(db, beta)).toBeNull()
  const before = db.select().from(papers).all().length

  // The owner can leave a file out.
  const other = asking.unsure.find(({ fileName }) => fileName === 'other.pdf')!
  expect(other.doi).toBe('10.5555/other.9')
  expect((await call('POST', '/api/pdf-inbox/ignore', { fileId: other.id })).status).toBe(200)
  const noDoi = asking.unsure.find(({ fileName }) => fileName === 'no-doi.pdf')!
  const attached = pdfInboxStateSchema.parse(await (await call('POST', '/api/pdf-inbox/attach', { fileId: noDoi.id, paperId: beta })).json())
  expect(attached.unsure).toEqual([])
  expect(attached.attached.map(({ paperId }) => paperId)).toEqual([alpha, beta])
  expect(fileOf(db, beta)).not.toBeNull()
  // Nothing was added to the library, and Downloads is as the owner left it.
  expect(db.select().from(papers).all().length).toBe(before)
  expect((await readdir(downloads)).sort()).toEqual(['alpha.pdf', 'no-doi.pdf', 'old.pdf', 'other.pdf', 'partial.crdownload', 'partial.pdf.download'])

  expect((await call('POST', '/api/pdf-inbox/stop', {})).status).toBe(200)
  await writeFile(join(downloads, 'late.pdf'), textPdf(['Beta trial', 'doi:10.5555/beta.2']))
  expect(await check()).toMatchObject({ watching: false, unsure: [] })
}))

it('adds a PDF whose DOI differs when the owner chooses the paper, after warning with both DOIs (M75)', () => withInbox(async ({ db, downloads, call, reference, check, sendForm }) => {
  const beta = await reference('10.5555/beta.2', 'Beta trial of a new drug')
  await call('POST', '/api/pdf-inbox/start', { paperIds: [beta] })
  await writeFile(join(downloads, 'beta-print.pdf'), textPdf(['Beta trial of a new drug', 'doi:10.5555/beta.print.2', 'Results.']))
  await check()
  const file = (await check()).unsure[0]
  expect(file).toMatchObject({ fileName: 'beta-print.pdf', doi: '10.5555/beta.print.2' })
  const after = pdfInboxStateSchema.parse(await (await call('POST', '/api/pdf-inbox/attach', { fileId: file.id, paperId: beta })).json())
  expect(after.attached.map(({ paperId }) => paperId)).toEqual([beta])
  expect(fileOf(db, beta)).not.toBeNull()
  // The paper keeps its own DOI.
  expect(db.select({ id: papers.id, doi: papers.doi }).from(papers).all().find(({ id }) => id === beta)?.doi).toBe('10.5555/beta.2')

  // Add PDF on one paper warns first, then adds it when the owner says so.
  const gamma = await reference('10.5555/gamma.3', 'Gamma registry analysis')
  const send = async (allow: boolean) => {
    const form = new FormData()
    form.append('file', new File([new Uint8Array(textPdf(['Gamma registry analysis', 'doi:10.5555/gamma.print.3']))], 'gamma.pdf', { type: 'application/pdf' }))
    form.append('paperId', gamma)
    if (allow) form.append('allowOtherDoi', '1')
    return sendForm(form)
  }
  const warned = await send(false)
  expect(warned.status).toBe(409)
  expect(await warned.json()).toEqual({
    error: 'This PDF’s DOI is 10.5555/gamma.print.3, but this paper’s is 10.5555/gamma.3. Check that it is the same paper.', code: 'doi_differs',
  })
  expect(fileOf(db, gamma)).toBeNull()
  expect((await send(true)).status).toBe(200)
  expect(fileOf(db, gamma)).not.toBeNull()
}))

it('skips a second copy of a PDF already added, even when the publisher stamped each copy differently (M65)', () => withInbox(async ({ db, downloads, call, reference, check, upload }) => {
  const alpha = await reference('10.5555/alpha.1', 'Alpha cohort study')
  const beta = await reference('10.5555/beta.2', 'Beta trial of a new drug')
  // A paper outside this dialog that already has its PDF.
  const gamma = await upload(['Gamma cohort study', 'doi:10.5555/gamma.3', 'Methods.'])
  expect(gamma.doi).toBe('10.5555/gamma.3')
  await call('POST', '/api/pdf-inbox/start', { paperIds: [alpha, beta] })
  await call('POST', '/api/pdf-inbox/expect', { paperId: alpha })
  await writeFile(join(downloads, 'alpha.pdf'), textPdf(['Alpha cohort study', 'doi:10.5555/alpha.1', 'Downloaded on 16 December at 12:06']))
  await check()
  expect((await check()).attached.map(({ paperId }) => paperId)).toEqual([alpha])
  const kept = fileOf(db, alpha)

  // The browser saved the same article again a moment later: same DOI, other bytes.
  await writeFile(join(downloads, 'alpha (1).pdf'), textPdf(['Alpha cohort study', 'doi:10.5555/alpha.1', 'Downloaded on 16 December at 12:07']))
  await writeFile(join(downloads, 'gamma.pdf'), textPdf(['Gamma cohort study', 'doi:10.5555/gamma.3', 'Another copy.']))
  await check()
  const after = await check()
  expect(after.unsure).toEqual([])
  expect(after.attached.map(({ paperId }) => paperId)).toEqual([alpha])
  expect(fileOf(db, alpha)).toBe(kept)
  expect(fileOf(db, beta)).toBeNull()
}))

it('looks in Downloads by itself while Get PDFs is open, so a window the browser covers still gets its PDFs (M66)', () => withInbox(async ({ db, downloads, call, reference }) => {
  const alpha = await reference('10.5555/alpha.1', 'Alpha cohort study')
  await call('POST', '/api/pdf-inbox/start', { paperIds: [alpha] })
  await writeFile(join(downloads, 'alpha.pdf'), textPdf(['Alpha cohort study', 'doi:10.5555/alpha.1']))
  // No /check from the window: macOS slows the timers of a covered window, so the server must not wait for it.
  await expect.poll(() => fileOf(db, alpha), { timeout: 8_000, interval: 250 }).not.toBeNull()

  // After Stop it looks no more.
  const beta = await reference('10.5555/beta.2', 'Beta trial of a new drug')
  await call('POST', '/api/pdf-inbox/stop', {})
  await writeFile(join(downloads, 'beta.pdf'), textPdf(['Beta trial of a new drug', 'doi:10.5555/beta.2']))
  await new Promise((done) => setTimeout(done, 4_000))
  expect(fileOf(db, beta)).toBeNull()
}), 20_000)

it('says how to allow Reader to read the Downloads folder when it cannot', () => withInbox(async ({ call, reference }) => {
  const alpha = await reference('10.5555/alpha.1', 'Alpha cohort study')
  const state = pdfInboxStateSchema.parse(await (await call('POST', '/api/pdf-inbox/start', { paperIds: [alpha] })).json())
  expect(state.problem).toBe('Reader can’t open your Downloads folder. Allow it in System Settings › Privacy & Security › Files and Folders, then open Get PDFs again.')
}, { folder: (root) => join(root, 'missing') }))

it('marks an accepted manuscript on any import, from the words on its first page', () => withInbox(async ({ upload }) => {
  expect(acceptedManuscript('HHS Public Access\nAuthor manuscript\nJ Example. Author manuscript; available in PMC 2016 May 01.')).toBe(true)
  expect(acceptedManuscript('Europe PMC Funders Group\nAuthor Manuscript')).toBe(true)
  expect(acceptedManuscript('Accepted Manuscript\nA trial of a drug')).toBe(true)
  expect(acceptedManuscript('This is the author’s accepted manuscript of an article.')).toBe(true)
  expect(acceptedManuscript('Original article\nWe enrolled 924 people. The manuscript was accepted on 1 May.')).toBe(false)

  expect((await upload(['HHS Public Access', 'Author manuscript', 'A cohort of 924 people'])).acceptedManuscript).toBe(true)
  expect((await upload(['Original article', 'A trial of 31 people'])).acceptedManuscript).toBe(false)
}))

it('opens a paper through the library only with an https link it builds from the DOI', () => withInbox(async ({ call }) => {
  expect(await (await call('GET', '/api/settings/library-link')).json()).toEqual({ prefix: null })
  expect((await call('PUT', '/api/settings/library-link', { prefix: 'http://proxy.example.edu/login?url=' })).status).toBe(400)
  expect((await call('PUT', '/api/settings/library-link', { prefix: 'javascript:alert(1)' })).status).toBe(400)
  expect((await call('PUT', '/api/settings/library-link', { prefix: 'https://proxy.example.edu/login?url=' })).status).toBe(200)
  expect(await (await call('GET', '/api/settings/library-link')).json()).toEqual({ prefix: 'https://proxy.example.edu/login?url=' })
  expect((await call('PUT', '/api/settings/library-link', { prefix: null })).status).toBe(200)
  expect(await (await call('GET', '/api/settings/library-link')).json()).toEqual({ prefix: null })

  expect(libraryLink('https://proxy.example.edu/login?url=', '10.5555/alpha.1')).toBe('https://proxy.example.edu/login?url=https://doi.org/10.5555/alpha.1')
  expect(libraryLink('https://go.example.edu/{url}?via=reader', '10.5555/alpha.1')).toBe('https://go.example.edu/https%3A%2F%2Fdoi.org%2F10.5555%2Falpha.1?via=reader')
}))

it('builds LibKey links from the bare DOI (M64)', () => withInbox(async ({ call }) => {
  // LibKey answers "Article not found" to a doi.org address, so it gets the DOI itself.
  expect((await call('PUT', '/api/settings/library-link', { prefix: 'https://libkey.io/libraries/123/{doi}' })).status).toBe(200)
  expect(await (await call('GET', '/api/settings/library-link')).json()).toEqual({ prefix: 'https://libkey.io/libraries/123/{doi}' })
  expect((await call('PUT', '/api/settings/library-link', { prefix: 'http://libkey.io/libraries/123/{doi}' })).status).toBe(400)

  expect(libraryLink('https://libkey.io/libraries/123/{doi}', '10.5555/alpha.1')).toBe('https://libkey.io/libraries/123/10.5555/alpha.1')
  // Pasted without the placeholder, a LibKey link still takes the bare DOI.
  expect(libraryLink('https://libkey.io/libraries/123/', '10.5555/alpha.1')).toBe('https://libkey.io/libraries/123/10.5555/alpha.1')
  expect(libraryLink('https://libkey.io/libraries/123', '10.5555/alpha.1')).toBe('https://libkey.io/libraries/123/10.5555/alpha.1')
  // Characters that would end the path are encoded; the DOI's own slashes stay.
  expect(libraryLink('https://libkey.io/libraries/123/{doi}', '10.1002/(SICI)1097-0258;2-E#x?y'))
    .toBe('https://libkey.io/libraries/123/10.1002/(SICI)1097-0258%3B2-E%23x%3Fy')
  expect(libraryLink('https://go.example.edu/find?id={doi}&src=reader', '10.5555/alpha.1')).toBe('https://go.example.edu/find?id=10.5555/alpha.1&src=reader')
}))
