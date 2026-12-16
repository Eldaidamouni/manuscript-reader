import type { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { validator } from 'hono/validator'
import type { z } from 'zod'

import { manuscriptCheckSchema, manuscriptLimit, manuscriptRestoreSchema, manuscriptSaveSchema } from '../shared/projects'
import { getConfiguredProvider, type LlmProvider } from './adapters/llm'
import type { ReaderDatabase } from './database'
import {
  deleteManuscriptCheck,
  findManuscriptVersion,
  listManuscriptVersions,
  manuscriptView,
  readManuscript,
  restoreManuscriptVersion,
  saveManuscript,
  setManuscriptCheck,
} from './manuscript-store'
import { providerInUse } from './own-text-api'
import { findProject } from './project-store'

const jsonBody = <Schema extends z.ZodType>(schema: Schema) =>
  validator('json', (value, context) => {
    const parsed = schema.safeParse(value)
    return parsed.success ? parsed.data : context.json({ error: 'Check the submitted manuscript fields.' }, 400)
  })

const checkHash = /^[a-f0-9]{64}$/u

/**
 * The one-page manuscript (M53). The text is never logged and never placed in an address. Only PUT and restore
 * write it, and both need the version the page was based on.
 */
export function registerManuscriptRoutes(
  app: Hono, db: ReaderDatabase, { getProvider = getConfiguredProvider }: { getProvider?: () => LlmProvider | null } = {},
) {
  // The page's answer says whether Claude may read the owner's own text with the provider in use now.
  const view = (id: string) => manuscriptView(db, id, providerInUse(getProvider))

  app.get('/api/projects/:id/manuscript', (context) => {
    const manuscript = view(context.req.param('id'))
    return manuscript ? context.json(manuscript) : context.notFound()
  })

  app.put('/api/projects/:id/manuscript', bodyLimit({ maxSize: manuscriptLimit * 4 + 1_000 }), jsonBody(manuscriptSaveSchema), (context) => {
    const id = context.req.param('id')
    if (!saveManuscript(db, id, context.req.valid('json'))) return context.notFound()
    return context.json(view(id))
  })

  app.get('/api/projects/:id/manuscript/versions', (context) => {
    const id = context.req.param('id')
    if (!readManuscript(db, id)) return context.notFound()
    return context.json(listManuscriptVersions(db, id))
  })

  app.get('/api/projects/:id/manuscript/versions/:versionId', (context) => {
    const { id, versionId } = context.req.param()
    const version = findProject(db, id) ? findManuscriptVersion(db, id, versionId) : undefined
    return version ? context.json(version) : context.notFound()
  })

  app.post('/api/projects/:id/manuscript/restore', bodyLimit({ maxSize: 1_000 }), jsonBody(manuscriptRestoreSchema), (context) => {
    const id = context.req.param('id')
    const { versionId, expectedVersion } = context.req.valid('json')
    if (!restoreManuscriptVersion(db, id, versionId, expectedVersion)) return context.notFound()
    return context.json(view(id))
  })

  app.put('/api/projects/:id/manuscript/checks/:hash', bodyLimit({ maxSize: 1_000 }), jsonBody(manuscriptCheckSchema), (context) => {
    const { id, hash } = context.req.param()
    if (!checkHash.test(hash)) return context.json({ error: 'Check the submitted manuscript fields.' }, 400)
    if (!findProject(db, id)) return context.notFound()
    setManuscriptCheck(db, id, hash, context.req.valid('json').kind)
    return context.body(null, 204)
  })

  app.delete('/api/projects/:id/manuscript/checks/:hash', (context) => {
    const { id, hash } = context.req.param()
    if (!checkHash.test(hash)) return context.json({ error: 'Check the submitted manuscript fields.' }, 400)
    if (!findProject(db, id)) return context.notFound()
    deleteManuscriptCheck(db, id, hash)
    return context.body(null, 204)
  })
}
