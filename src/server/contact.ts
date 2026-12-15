import { readFileSync } from 'node:fs'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { validator } from 'hono/validator'
import { ulid } from 'ulid'
import { z } from 'zod'

import {
  contactUpdateSchema, ncbiKeyUpdateSchema, type Contact, type ServiceSettings,
} from '../shared/library'
import { isEmail } from './adapters/literature-http'
import { credentialKey, seal, unseal } from './sealed'

const emailFileSchema = z.object({ email: z.string().refine(isEmail) })
const keyFileSchema = z.union([
  z.object({ apiKey: z.string().min(1) }),
  z.object({ sealed: z.string().min(1) }),
])

/**
 * Contact details and the NCBI key that literature services ask for.
 * Each one saved in Settings replaces the one in .env, and removing it returns to .env.
 * Backups copy the SQLite file and archives hold the database and PDFs, so these files stay out of both.
 */
export function createContact(dataDirectory: string) {
  const contactPath = join(dataDirectory, 'contact.json')
  const crossrefPath = join(dataDirectory, 'crossref-email.json')
  const ncbiKeyPath = join(dataDirectory, 'ncbi-api-key.json')

  function read(path: string): unknown {
    try {
      return JSON.parse(readFileSync(path, 'utf8'))
    } catch {
      return null
    }
  }
  const savedEmail = (path: string) => emailFileSchema.safeParse(read(path)).data?.email ?? null
  function savedKey() {
    const stored = keyFileSchema.safeParse(read(ncbiKeyPath)).data
    if (!stored) return null
    // On a shared server the key is encrypted for one person. On one's own computer the file's permissions protect it.
    const encryption = credentialKey()
    try {
      if ('sealed' in stored) return encryption ? unseal(stored.sealed, encryption) : null
      return encryption ? null : stored.apiKey
    } catch {
      return null
    }
  }

  async function writePrivate(path: string, value: object | null) {
    if (value === null) { await rm(path, { force: true }); return }
    await mkdir(dataDirectory, { recursive: true, mode: 0o700 })
    const temporary = `${path}.${ulid()}`
    try {
      await writeFile(temporary, JSON.stringify(value), { flag: 'wx', mode: 0o600 })
      await rename(temporary, path)
    } finally {
      await rm(temporary, { force: true })
    }
  }

  const source = (saved: unknown, fromFile: string | undefined) => saved ? 'saved' as const : fromFile ? 'environment' as const : null

  return {
    describe(): Contact {
      const email = savedEmail(contactPath)
      if (email) return { email, source: 'saved' }
      const fromFile = process.env.NCBI_EMAIL?.trim()
      return fromFile ? { email: fromFile, source: 'environment' } : { email: null, source: null }
    },
    services(): ServiceSettings {
      const crossref = savedEmail(crossrefPath)
      const crossrefFromFile = process.env.CROSSREF_EMAIL?.trim()
      return {
        ncbiKey: { source: source(savedKey(), process.env.NCBI_API_KEY?.trim()) },
        crossref: { email: crossref ?? (crossrefFromFile || null), source: source(crossref, crossrefFromFile) },
      }
    },
    /** The settings for the literature and reference adapters, with saved values in place of those from .env. */
    environment(): NodeJS.ProcessEnv {
      const email = savedEmail(contactPath)
      const crossref = savedEmail(crossrefPath)
      const apiKey = savedKey()
      return {
        ...process.env,
        ...(email ? { NCBI_EMAIL: email, UNPAYWALL_EMAIL: email } : {}),
        ...(crossref ? { CROSSREF_EMAIL: crossref } : {}),
        ...(apiKey ? { NCBI_API_KEY: apiKey } : {}),
      }
    },
    save: (email: string | null) => writePrivate(contactPath, email === null ? null : { email }),
    saveCrossref: (email: string | null) => writePrivate(crossrefPath, email === null ? null : { email }),
    saveNcbiKey(apiKey: string | null) {
      if (apiKey === null) return writePrivate(ncbiKeyPath, null)
      const encryption = credentialKey()
      return writePrivate(ncbiKeyPath, encryption ? { sealed: seal(apiKey, encryption) } : { apiKey })
    },
  }
}

const jsonBody = <Schema extends z.ZodType>(schema: Schema, message: string) =>
  validator('json', (value, context) => {
    const parsed = schema.safeParse(value)
    return parsed.success ? parsed.data as z.infer<Schema> : context.json({ error: message }, 400)
  })

export function registerContactRoutes(app: Hono, contact: ReturnType<typeof createContact>) {
  app.get('/api/contact', (context) => context.json(contact.describe()))
  app.put('/api/contact', bodyLimit({ maxSize: 2000 }), jsonBody(contactUpdateSchema, 'Enter a valid email address.'), async (context) => {
    await contact.save(context.req.valid('json').email)
    return context.json(contact.describe())
  })

  app.get('/api/contact/services', (context) => context.json(contact.services()))
  app.put('/api/contact/crossref', bodyLimit({ maxSize: 2000 }), jsonBody(contactUpdateSchema, 'Enter a valid email address.'), async (context) => {
    await contact.saveCrossref(context.req.valid('json').email)
    return context.json(contact.services())
  })
  app.put('/api/contact/ncbi-key', bodyLimit({ maxSize: 2000 }),
    jsonBody(ncbiKeyUpdateSchema, 'This doesn’t look like an NCBI API key. Copy the key of 36 letters and digits from your NCBI account settings.'),
    async (context) => {
      await contact.saveNcbiKey(context.req.valid('json').apiKey)
      return context.json(contact.services())
    })
}
