import { createHash, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { getRequestListener } from '@hono/node-server'
import { serveStatic } from '@hono/node-server/serve-static'

import { createApp } from './app'
import { stopAllAnswers } from './ai-jobs'
import { settleAbandonedAnswers } from './ai-store'
import { openDatabase } from './database'
import { createStorageService } from './storage-api'
import { recheckSummaries } from './summary-api'

const host = '127.0.0.1'
const port = Number(process.env.READER_PORT ?? 4173)
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  throw new Error('READER_PORT must be an integer from 0 to 65535.')
}

/** Set when the gateway started this Reader for one person. Nobody else may use it. */
const gatewaySecret = process.env.READER_GATEWAY_SECRET || null
const gatewayDigest = gatewaySecret && createHash('sha256').update(gatewaySecret).digest()
const fromGateway = (value: unknown) => !gatewayDigest
  || (typeof value === 'string' && timingSafeEqual(createHash('sha256').update(value).digest(), gatewayDigest))

const development = process.argv.includes('--dev')
const database = openDatabase()
settleAbandonedAnswers(database.db)
recheckSummaries(database.db)
const storage = createStorageService(database.db.$client, database.dataDirectory)
const app = createApp(database.db, database.dataDirectory, { storage })

if (!development) {
  const dist = fileURLToPath(new URL('../../dist/', import.meta.url))
  const index = fileURLToPath(new URL('../../dist/index.html', import.meta.url))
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
  const currentPort = typeof address === 'object' && address ? address.port : port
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

server.listen(port, host, () => {
  const address = server.address()
  const currentPort = typeof address === 'object' && address ? address.port : port
  storage.start()
  console.log(`Reader is available at http://${host}:${currentPort}`)
})

let stopping = false
async function shutdown() {
  if (stopping) return
  stopping = true
  await vite?.close()
  await stopAllAnswers()
  server.close(() => {
    void storage.stop().finally(() => {
      database.close()
      // An open channel to the gateway would keep this process alive.
      if (process.connected) process.disconnect()
    })
  })
}

process.once('SIGINT', () => void shutdown())
process.once('SIGTERM', () => void shutdown())
// The gateway is gone, so nobody can reach this Reader any more.
if (gatewaySecret) process.once('disconnect', () => void shutdown())
