import { readFileSync } from 'node:fs'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { validator } from 'hono/validator'
import { ulid } from 'ulid'
import { z } from 'zod'

import { contactUpdateSchema, type Contact } from '../shared/library'
import { isEmail } from './adapters/literature-http'

const savedSchema = z.object({ email: z.string().refine(isEmail) })

/** The email that PubMed and Unpaywall ask for. One saved in Settings replaces those in .env. */
export function createContact(dataDirectory: string) {
  const path = join(dataDirectory, 'contact.json')
  function saved() {
    try {
      return savedSchema.parse(JSON.parse(readFileSync(path, 'utf8'))).email
    } catch {
      return null
    }
  }
  return {
    describe(): Contact {
      const email = saved()
      if (email) return { email, source: 'saved' }
      const fromFile = process.env.NCBI_EMAIL?.trim()
      return fromFile ? { email: fromFile, source: 'environment' } : { email: null, source: null }
    },
    environment(): NodeJS.ProcessEnv {
      const email = saved()
      return email ? { ...process.env, NCBI_EMAIL: email, UNPAYWALL_EMAIL: email } : process.env
    },
    async save(email: string | null) {
      if (email === null) { await rm(path, { force: true }); return }
      await mkdir(dataDirectory, { recursive: true, mode: 0o700 })
      const temporary = `${path}.${ulid()}`
      try {
        await writeFile(temporary, JSON.stringify({ email }), { flag: 'wx', mode: 0o600 })
        await rename(temporary, path)
      } finally {
        await rm(temporary, { force: true })
      }
    },
  }
}

export function registerContactRoutes(app: Hono, contact: ReturnType<typeof createContact>) {
  app.get('/api/contact', (context) => context.json(contact.describe()))
  app.put('/api/contact', bodyLimit({ maxSize: 2000 }), validator('json', (value, context) => {
    const parsed = contactUpdateSchema.safeParse(value)
    return parsed.success ? parsed.data : context.json({ error: 'Enter a valid email address.' }, 400)
  }), async (context) => {
    await contact.save(context.req.valid('json').email)
    return context.json(contact.describe())
  })
}
