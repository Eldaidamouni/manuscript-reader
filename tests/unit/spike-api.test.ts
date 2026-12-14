import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { highlightSchema, type HighlightInput } from '../../src/shared/spike'
import { createApp } from '../../src/server/app'
import { openDatabase } from '../../src/server/database'

const origin = 'http://127.0.0.1'
const highlightsUrl = origin + '/api/spike/highlights'
const input: HighlightInput = {
  pageNumber: 1,
  quote: 'Selected fixture text',
  rects: [{ left: 0.1, top: 0.2, right: 0.3, bottom: 0.25 }],
}

function post(body: HighlightInput, requestOrigin = origin) {
  return {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: requestOrigin },
    body: JSON.stringify(body),
  }
}

describe('M0 fixture highlight API', () => {
  it('preserves the selected text and normalized position after reopening SQLite', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'reader-m0-'))
    try {
      const database = openDatabase(tempDir)
      let saved: unknown
      try {
        const app = createApp(database.db)
        expect(await (await app.request(highlightsUrl)).json()).toEqual([])
        const response = await app.request(highlightsUrl, post(input))
        expect(response.status).toBe(201)
        saved = highlightSchema.parse(await response.json())
        expect(saved).toMatchObject(input)
      } finally {
        database.close()
      }

      const reopened = openDatabase(tempDir)
      try {
        const response = await createApp(reopened.db).request(highlightsUrl)
        expect(response.status).toBe(200)
        expect(await response.json()).toEqual([saved])
      } finally {
        reopened.close()
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  })

  it('rejects cross-origin writes and invalid geometry without inserting a row', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'reader-m0-'))
    const database = openDatabase(tempDir)
    try {
      const app = createApp(database.db)
      const crossOrigin = await app.request(highlightsUrl, post(input, 'https://other.invalid'))
      expect(crossOrigin.status).toBe(403)

      const reversedRect = { left: 0.3, top: 0.2, right: 0.1, bottom: 0.25 }
      const invalid = await app.request(highlightsUrl, post({ ...input, rects: [reversedRect] }))
      expect(invalid.status).toBe(400)
      expect(await (await app.request(highlightsUrl)).json()).toEqual([])
    } finally {
      database.close()
      rmSync(tempDir, { recursive: true, force: true })
    }
  })
})
