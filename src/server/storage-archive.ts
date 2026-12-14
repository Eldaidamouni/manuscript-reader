import Database from 'better-sqlite3'
import { createHash } from 'node:crypto'
import { createWriteStream, constants } from 'node:fs'
import { chmod, lstat, mkdir, mkdtemp, open, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createGunzip, createGzip } from 'node:zlib'
import { z } from 'zod'

import { maxPdfSize } from './pdf-library'
import { ReaderError } from './reader-error'
import { assertRestoreAvailable, databasePdfHashes, restoreSnapshot, upgradeSnapshot, validateSnapshot } from './storage-sqlite'

export const maxArchiveUpload = 512 * 1024 * 1024
const maxTotalBytes = 2 * 1024 * 1024 * 1024
const maxDatabaseBytes = 1024 * 1024 * 1024
const maxManifestBytes = 4 * 1024 * 1024
const magic = Buffer.from('READER-ARCHIVE\u0001', 'ascii')
const hashSchema = z.string().regex(/^[a-f0-9]{64}$/)
const manifestSchema = z.object({
  version: z.literal(1),
  database: z.object({ sha256: hashSchema, bytes: z.number().int().min(1).max(maxDatabaseBytes) }).strict(),
  pdfs: z.array(z.object({ sha256: hashSchema, bytes: z.number().int().min(1).max(maxPdfSize) }).strict()).max(20_000),
}).strict()
type ManifestEntry = z.infer<typeof manifestSchema>['database']

function validateManifest(value: unknown) {
  const parsed = manifestSchema.safeParse(value)
  if (!parsed.success) throw new ReaderError(422, 'The archive manifest is invalid or exceeds Reader’s limits.')
  const manifest = parsed.data
  const total = manifest.pdfs.reduce((bytes, item) => bytes + item.bytes, manifest.database.bytes)
  if (total > maxTotalBytes || new Set(manifest.pdfs.map(({ sha256 }) => sha256)).size !== manifest.pdfs.length) {
    throw new ReaderError(422, 'The archive manifest has duplicate PDFs or exceeds Reader’s limits.')
  }
  return manifest
}

async function fileDigest(path: string, maxBytes: number, signal?: AbortSignal) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const info = await file.stat()
    if (!info.isFile() || info.size < 1 || info.size > maxBytes) throw new ReaderError(422, 'A library file exceeds the archive limits.')
    const hash = createHash('sha256')
    for await (const chunk of file.createReadStream({ autoClose: false, signal })) hash.update(chunk)
    return { sha256: hash.digest('hex'), bytes: info.size }
  } finally {
    await file.close()
  }
}

async function* archiveChunks(
  header: Buffer,
  manifest: Buffer,
  files: { path: string; digest: ManifestEntry }[],
  signal?: AbortSignal,
) {
  yield header
  yield manifest
  for (const { path, digest } of files) {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
    const hash = createHash('sha256')
    let bytes = 0
    try {
      for await (const chunk of file.createReadStream({ autoClose: false, signal })) {
        bytes += chunk.length
        if (bytes > digest.bytes) throw new ReaderError(422, 'A library file changed during archive creation.')
        hash.update(chunk)
        yield chunk
      }
    } finally {
      await file.close()
    }
    if (bytes !== digest.bytes || hash.digest('hex') !== digest.sha256) {
      throw new ReaderError(422, 'A library file changed during archive creation.')
    }
  }
}

function compressedSizeLimit() {
  let bytes = 0
  return new Transform({
    transform(chunk: Buffer, _, callback) {
      bytes += chunk.byteLength
      callback(bytes > maxArchiveUpload ? new ReaderError(422, 'The compressed library archive is too large.') : null, chunk)
    },
  })
}

export async function createLibraryArchive(sqlite: Database.Database, dataDirectory: string, signal?: AbortSignal) {
  const temp = await mkdtemp(join(dataDirectory, '.reader-archive-'))
  const cleanup = () => rm(temp, { recursive: true, force: true })
  try {
    const snapshot = join(temp, 'snapshot.sqlite')
    await sqlite.backup(snapshot)
    await chmod(snapshot, 0o600)

    const copy = new Database(snapshot, { readonly: true, fileMustExist: true })
    let hashes: string[]
    try { hashes = databasePdfHashes(copy) } finally { copy.close() }
    const pdfDirectory = join(dataDirectory, 'pdfs')
    if (hashes.length && !(await lstat(pdfDirectory)).isDirectory()) {
      throw new ReaderError(422, 'Reader’s PDF directory is unavailable.')
    }
    const paths = hashes.map((hash) => join(pdfDirectory, hash + '.pdf'))
    const pdfs: ManifestEntry[] = []
    for (const [index, path] of paths.entries()) {
      const digest = await fileDigest(path, maxPdfSize, signal)
      if (digest.sha256 !== hashes[index]) throw new ReaderError(422, 'A library PDF does not match its stored hash.')
      pdfs.push(digest)
    }

    const database = await fileDigest(snapshot, maxDatabaseBytes, signal)
    const manifest = Buffer.from(JSON.stringify(validateManifest({ version: 1, database, pdfs })), 'utf8')
    if (manifest.length > maxManifestBytes) throw new ReaderError(422, 'The library archive manifest is too large.')
    const header = Buffer.alloc(magic.length + 4)
    magic.copy(header)
    header.writeUInt32BE(manifest.length, magic.length)

    const path = join(temp, 'reader-library.reader.gz')
    await pipeline(
      Readable.from(archiveChunks(header, manifest, [
        { path: snapshot, digest: database },
        ...paths.map((path, index) => ({ path, digest: pdfs[index] })),
      ], signal)),
      createGzip(),
      compressedSizeLimit(),
      createWriteStream(path, { flags: 'wx', mode: 0o600 }),
      { signal },
    )
    return { path, bytes: (await stat(path)).size, cleanup }
  } catch (error) {
    await cleanup()
    throw error
  }
}

class ArchiveReader {
  private buffered: Buffer = Buffer.alloc(0)

  constructor(private readonly chunks: AsyncIterator<Buffer | Uint8Array>) {}

  async *take(length: number) {
    while (length > 0) {
      if (!this.buffered.length) {
        const chunk = await this.chunks.next()
        if (chunk.done) throw new ReaderError(422, 'The archive ended before all files were read.')
        this.buffered = Buffer.from(chunk.value)
        continue
      }
      const amount = Math.min(length, this.buffered.length)
      yield this.buffered.subarray(0, amount)
      this.buffered = this.buffered.subarray(amount)
      length -= amount
    }
  }

  async read(length: number) {
    const parts: Buffer[] = []
    for await (const part of this.take(length)) parts.push(part)
    return Buffer.concat(parts, length)
  }

  async readFile(path: string, entry: ManifestEntry) {
    const file = await open(path, 'wx', 0o600)
    const hash = createHash('sha256')
    try {
      for await (const part of this.take(entry.bytes)) {
        hash.update(part)
        await file.writeFile(part)
      }
    } finally {
      await file.close()
    }
    if (hash.digest('hex') !== entry.sha256) throw new ReaderError(422, 'An archive file failed its SHA-256 check.')
  }

  async verifyEnd() {
    if (this.buffered.length || !(await this.chunks.next()).done) {
      throw new ReaderError(422, 'There is unexpected data after the archive’s final file.')
    }
  }
}

export async function restoreLibraryArchive(sqlite: Database.Database, dataDirectory: string, file: File) {
  if (!file.size || file.size > maxArchiveUpload) throw new ReaderError(413, 'The compressed archive exceeds Reader’s upload limits.')
  assertRestoreAvailable(sqlite, dataDirectory)
  const temp = await mkdtemp(join(dataDirectory, '.reader-restore-'))
  const source = Readable.from(file.stream() as unknown as AsyncIterable<Uint8Array>)
  const gzip = createGunzip()
  source.on('error', (error) => gzip.destroy(error))
  source.pipe(gzip)
  const reader = new ArchiveReader(gzip[Symbol.asyncIterator]())
  try {
    const header = await reader.read(magic.length + 4)
    if (!header.subarray(0, magic.length).equals(magic)) throw new ReaderError(422, 'This file is not a supported Reader archive.')
    const manifestLength = header.readUInt32BE(magic.length)
    if (!manifestLength || manifestLength > maxManifestBytes) throw new ReaderError(422, 'The archive manifest size is invalid.')
    const manifest = validateManifest(JSON.parse((await reader.read(manifestLength)).toString('utf8')))

    const snapshot = join(temp, 'snapshot.sqlite')
    const stagedPdfs = join(temp, 'pdfs')
    await mkdir(stagedPdfs, { mode: 0o700 })
    await reader.readFile(snapshot, manifest.database)
    for (const entry of manifest.pdfs) {
      await reader.readFile(join(stagedPdfs, entry.sha256 + '.pdf'), entry)
    }
    await reader.verifyEnd()
    upgradeSnapshot(sqlite, snapshot)
    validateSnapshot(sqlite, snapshot, manifest.pdfs.map((entry) => entry.sha256))
    restoreSnapshot(sqlite, snapshot, stagedPdfs, dataDirectory, manifest.pdfs.length)
  } catch (error) {
    if (error instanceof ReaderError) throw error
    throw new ReaderError(422, 'Could not read a valid Reader library archive.')
  } finally {
    source.destroy()
    gzip.destroy()
    await rm(temp, { recursive: true, force: true })
  }
}
