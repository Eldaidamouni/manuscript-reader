import { LibraryInUseError } from './library-lock'
import { startReader } from './start'

const port = Number(process.env.READER_PORT ?? 4173)
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  throw new Error('READER_PORT must be an integer from 0 to 65535.')
}

/** Set when the gateway started this Reader for one person. Nobody else may use it. */
const gatewaySecret = process.env.READER_GATEWAY_SECRET || null

let reader: Awaited<ReturnType<typeof startReader>>
try {
  reader = await startReader({ port, development: process.argv.includes('--dev'), gatewaySecret })
} catch (error) {
  if (!(error instanceof LibraryInUseError)) throw error
  console.error(error.message)
  process.exit(1)
}
console.log(`Reader is available at ${reader.url}`)

function shutdown() {
  void reader.stop().finally(() => {
    // An open channel to the gateway would keep this process alive.
    if (process.connected) process.disconnect()
  })
}

process.once('SIGINT', shutdown)
process.once('SIGTERM', shutdown)
// The gateway is gone, so nobody can reach this Reader any more.
if (gatewaySecret) process.once('disconnect', shutdown)
