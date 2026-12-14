import { spawn, type ChildProcess } from 'node:child_process'
import { hkdfSync } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { newToken } from './secrets'

export interface RunningReader { port: number; secret: string }
interface Entry { ready: Promise<RunningReader>; child: ChildProcess; stopped: Promise<void>; open: number; usedAt: number }

const root = fileURLToPath(new URL('../../', import.meta.url))
const startTime = 30_000
/** The only settings of the host that a person's Reader may see. */
const inherited = ['PATH', 'LANG', 'TZ', 'TMPDIR', 'SystemRoot', 'READER_CHROME_PATH', 'READER_PANDOC_PATH']

export interface ReadersOptions {
  directory: string
  /** The gateway's secret. Each person's key for stored credentials is derived from it. */
  masterKey: Buffer
  /** Settings for tests, such as offline providers. */
  extraEnvironment?: NodeJS.ProcessEnv
  /** Serve the screens from source. Tests use it, so that they do not need a build. */
  development?: boolean
  idleTime?: number
}

/** One Reader process for each signed-in person, started when it is needed. */
export function createReaders({ directory, masterKey, extraEnvironment = {}, development = false, idleTime = 30 * 60_000 }: ReadersOptions) {
  const entries = new Map<string, Entry>()
  let closing = false

  function start(personId: string): Entry {
    if (!/^[0-9A-Z]{26}$/.test(personId)) throw new Error('Invalid person.')
    const home = join(directory, 'people', personId)
    mkdirSync(home, { recursive: true, mode: 0o700 })
    const secret = newToken()
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/server/index.ts', ...(development ? ['--dev'] : [])], {
      cwd: root,
      // The channel tells the Reader to stop if the gateway dies.
      stdio: ['ignore', 'pipe', 'inherit', 'ipc'],
      env: {
        ...Object.fromEntries(inherited.flatMap((name) => process.env[name] === undefined ? [] : [[name, process.env[name]]])),
        ...extraEnvironment,
        HOME: home,
        READER_DATA_DIR: join(home, 'library'),
        READER_PORT: '0',
        READER_GATEWAY_SECRET: secret,
        READER_CREDENTIAL_KEY: Buffer.from(hkdfSync('sha256', masterKey, personId, 'reader-credentials', 32)).toString('base64'),
      },
    })
    const stopped = new Promise<void>((resolve) => {
      child.once('exit', () => resolve())
      child.once('error', () => resolve())
    })
    const ready = new Promise<RunningReader>((resolve, reject) => {
      const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('Reader did not start in time.')) }, startTime)
      void stopped.then(() => { clearTimeout(timer); reject(new Error('Reader stopped while starting.')) })
      let output = ''
      child.stdout?.setEncoding('utf8').on('data', (text: string) => {
        if (output.length > 10_000) return
        output += text
        const port = /http:\/\/127\.0\.0\.1:(\d+)/.exec(output)?.[1]
        if (!port) return
        output = ' '.repeat(10_001)
        clearTimeout(timer)
        resolve({ port: Number(port), secret })
      })
    })
    ready.catch(() => undefined)
    const entry: Entry = { ready, child, stopped, open: 0, usedAt: Date.now() }
    void stopped.then(() => { if (entries.get(personId) === entry) entries.delete(personId) })
    return entry
  }

  async function stop(personId: string) {
    const entry = entries.get(personId)
    if (!entry) return
    entry.child.kill('SIGTERM')
    const force = setTimeout(() => entry.child.kill('SIGKILL'), 10_000)
    await entry.stopped
    clearTimeout(force)
  }

  /** Stop Readers that nobody uses, unless one is still answering or downloading. */
  async function sweep() {
    for (const [personId, entry] of entries) {
      if (entry.open || Date.now() - entry.usedAt < idleTime) continue
      const busy = await entry.ready.then(async ({ port, secret }) => {
        const response = await fetch(`http://127.0.0.1:${port}/api/health`, { headers: { 'x-reader-gateway': secret } })
        return !!(await response.json() as { busy?: boolean }).busy
      }).catch(() => false)
      if (!busy && !entry.open && Date.now() - entry.usedAt >= idleTime) await stop(personId)
    }
  }
  const timer = setInterval(() => void sweep(), 60_000)
  timer.unref()

  return {
    /** Use a person's Reader. Call `done` when the request has ended. */
    async use(personId: string) {
      if (closing) throw new Error('The gateway is stopping.')
      let entry = entries.get(personId)
      if (entry?.child.killed) {
        // Wait, so two processes never open the same library.
        await entry.stopped
        entry = entries.get(personId)
      }
      if (!entry) {
        entry = start(personId)
        entries.set(personId, entry)
      }
      const used = entry
      used.open += 1
      used.usedAt = Date.now()
      const done = () => { used.open -= 1; used.usedAt = Date.now() }
      try {
        return { ...await used.ready, done }
      } catch (error) {
        done()
        throw error
      }
    },
    stop,
    sweep,
    running: () => [...entries.keys()],
    async close() {
      closing = true
      clearInterval(timer)
      await Promise.all([...entries.keys()].map(stop))
    },
  }
}
export type Readers = ReturnType<typeof createReaders>
