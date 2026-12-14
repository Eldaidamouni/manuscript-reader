import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { openAccounts } from './accounts'
import { createReaders } from './readers'
import { createGateway } from './server'

const directory = process.env.READER_PEOPLE_DIR?.trim() || join(homedir(), 'ReaderPeople')
const port = Number(process.env.READER_GATEWAY_PORT ?? 4180)
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('READER_GATEWAY_PORT must be an integer from 0 to 65535.')

let origin = `http://127.0.0.1:${port}`
const publicOrigin = process.env.READER_PUBLIC_ORIGIN?.trim()
if (publicOrigin) {
  const url = new URL(publicOrigin)
  if (url.protocol !== 'https:' || url.origin !== publicOrigin.replace(/\/$/, '')) throw new Error('READER_PUBLIC_ORIGIN must be an https address without a path.')
  origin = url.origin
}

mkdirSync(directory, { recursive: true, mode: 0o700 })
const accounts = openAccounts(directory)

const [command, email] = process.argv.slice(2)
if (command === 'invite-owner') {
  if (!email) throw new Error('Add the email address of the owner.')
  console.log(`Open this link once, within 7 days:\n${origin}/join/${accounts.invite(email, true)}`)
  accounts.close()
} else {
  const keyPath = join(directory, 'secret.key')
  function masterKey() {
    const configured = process.env.READER_SECRET_KEY?.trim()
    if (configured) {
      const key = Buffer.from(configured, 'base64')
      if (key.length !== 32) throw new Error('READER_SECRET_KEY must be 32 bytes in base64.')
      return key
    }
    try {
      writeFileSync(keyPath, randomBytes(32).toString('base64'), { flag: 'wx', mode: 0o600 })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    return Buffer.from(readFileSync(keyPath, 'utf8'), 'base64')
  }
  const testing = process.env.READER_TEST_PROVIDERS === 'fake'
  const extraEnvironment = testing
    ? { LLM_PROVIDER: 'fake', LITERATURE_PROVIDER: 'fake', REFERENCES_PROVIDER: 'fake' } : {}
  const readers = createReaders({ directory, masterKey: masterKey(), extraEnvironment, development: testing })
  const server = createGateway({ accounts, readers, origin: () => origin })
  server.listen(port, '127.0.0.1', () => {
    const address = server.address()
    if (!publicOrigin && typeof address === 'object' && address) origin = `http://127.0.0.1:${address.port}`
    console.log(`Shared Reader is available at ${origin}`)
    if (!accounts.people().length) console.log('Nobody has an account yet. Run: npm run gateway -- invite-owner you@example.org')
  })
  const shutdown = async () => {
    server.close()
    await readers.close()
    server.closeAllConnections()
    accounts.close()
    process.exit(0)
  }
  process.once('SIGINT', () => void shutdown())
  process.once('SIGTERM', () => void shutdown())
}
