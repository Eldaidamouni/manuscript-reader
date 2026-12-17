import { createHash, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { getRequestListener } from '@hono/node-server'
import { serveStatic } from '@hono/node-server/serve-static'

import { usePagePrinter, type PagePrinter } from './adapters/word'
import { createApp } from './app'
import { stopAllAnswers } from './ai-jobs'
import { settleAbandonedAnswers } from './ai-store'
import { openDatabase, readerDataDirectory } from './database'
import { lockLibrary } from './library-lock'
import { labelLineNumberedManuscripts } from './pdf-library'
import { createStorageService } from './storage-api'
import { recheckSummaries } from './summary-api'

export type ReaderOptions = {
  port: number
  /** Serves the screens through Vite while they are being changed. */
  development?: boolean
  dataDirectory?: string
  /** The built screens. */
  distDirectory?: string
  /** Set when the gateway started this Reader for one person. Nobody else may use it. */
  gatewaySecret?: string | null
  /** Prints Word documents to PDF. Without one, Reader uses an installed Chrome. */
  printPage?: PagePrinter
}

const host = '127.0.0.1'

/** Start Reader on 127.0.0.1. `npm start` and the Mac app both use this. */
export async function startReader(options: ReaderOptions) {
  const { development = false, gatewaySecret = null } = options
  const dataDirectory = options.dataDirectory ?? readerDataDirectory()
  const distDirectory = options.distDirectory ?? fileURLToPath(new URL('../../dist/', import.meta.url))
  const gatewayDigest = gatewaySecret && createHash('sha256').update(gatewaySecret).digest()
  const fromGateway = (value: unknown) => !gatewayDigest
    || (typeof value === 'string' && timingSafeEqual(createHash('sha256').update(value).digest(), gatewayDigest))
  if (options.printPage) usePagePrinter(options.printPage)

  const lock = lockLibrary(dataDirectory)
  let database: ReturnType<typeof openDatabase>
  try {
    database = openDatabase(dataDirectory)
  } catch (error) {
    lock.release()
    throw error
  }
  settleAbandonedAnswers(database.db)
  recheckSummaries(database.db)
  // Papers imported before Reader recognised line-numbered manuscripts (M69) get their label.
  labelLineNumberedManuscripts(database.db)
  const storage = createStorageService(database.db.$client, database.dataDirectory)
  const app = createApp(database.db, database.dataDirectory, { storage })

  if (!development) {
    const dist = distDirectory
    const index = join(distDirectory, 'index.html')
    app.get('/', serveStatic({ path: index }))
    app.get('/library', serveStatic({ path: index }))
    app.get('/spike', serveStatic({ path: index }))
    app.get('/paper/:id', serveStatic({ path: index }))
    app.get('/evidence', serveStatic({ path: index }))
    app.get('/notes', serveStatic({ path: index }))
    app.get('/usage', serveStatic({ path: index }))
    app.get('/settings', serveStatic({ path: index }))
    app.get('/literature', serveStatic({ path: index }))
    app.get('/references', serveStatic({ path: index }))
    app.get('/projects', serveStatic({ path: index }))
    app.get('/projects/:id', serveStatic({ path: index }))
    app.get('/*', serveStatic({ root: dist }))
  }

  const server = createServer()
  const vite = development
    ? await import('vite').then(({ createServer: createViteServer }) =>
        createViteServer({
          server: { middlewareMode: true, host, ws: { server }, forwardConsole: false },
        }),
      )
    : undefined
  const handleAppRequest = getRequestListener(app.fetch)

  server.on('request', (request, response) => {
    const address = server.address()
    const currentPort = typeof address === 'object' && address ? address.port : options.port
    const hostHeader = currentPort === 80 ? host : `${host}:${currentPort}`
    if (request.headers.host !== hostHeader) {
      response.writeHead(421).end('Open Reader using its 127.0.0.1 address.')
      return
    }

    if (!fromGateway(request.headers['x-reader-gateway'])) {
      response.writeHead(403).end('Open Reader from its sign-in page.')
      return
    }

    const path = request.url?.split('?', 1)[0]
    if (vite && path !== '/api' && !path?.startsWith('/api/')) {
      vite.middlewares(request, response)
      return
    }
    void handleAppRequest(request, response)
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(options.port, host, () => { server.off('error', reject); resolve() })
  }).catch(async (error) => {
    await vite?.close()
    database.close()
    lock.release()
    throw error
  })
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : options.port
  storage.start()

  let stopping: Promise<void> | undefined
  return {
    url: `http://${host}:${port}`,
    port,
    dataDirectory: database.dataDirectory,
    stop() {
      stopping ??= (async () => {
        await vite?.close()
        await stopAllAnswers()
        // Answers that stream to an open window would keep the server from closing.
        const closed = new Promise<void>((resolve) => server.close(() => resolve()))
        server.closeAllConnections()
        await closed
        await storage.stop().catch(() => undefined)
        database.close()
        lock.release()
      })()
      return stopping
    },
  }
}
