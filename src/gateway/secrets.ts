import { createHash, randomBytes, scrypt, timingSafeEqual, type ScryptOptions } from 'node:crypto'

const cost = { N: 2 ** 17, r: 8, p: 1 }
const keyLength = 32

export const newToken = () => randomBytes(32).toString('base64url')
/** Tokens are random, so a fast hash is enough. A copy of the database does not reveal them. */
export const tokenHash = (token: string) => createHash('sha256').update(token).digest('hex')

export function sameSecret(left: string, right: string) {
  return timingSafeEqual(Buffer.from(tokenHash(left)), Buffer.from(tokenHash(right)))
}

// Each hash needs 128 MB for a moment. Two at a time keeps a burst of sign-ins from exhausting memory.
let free = 2
const waiting: (() => void)[] = []
async function derive(password: string, salt: Buffer, options: ScryptOptions) {
  if (free > 0) free -= 1
  else await new Promise<void>((resolve) => waiting.push(resolve))
  try {
    return await new Promise<Buffer>((resolve, reject) => {
      scrypt(password.normalize('NFKC'), salt, keyLength, { ...options, maxmem: 256 * 1024 * 1024 },
        (error, key) => { if (error) reject(error); else resolve(key) })
    })
  } finally {
    const next = waiting.shift()
    if (next) next()
    else free += 1
  }
}

export async function hashPassword(password: string) {
  const salt = randomBytes(16)
  const key = await derive(password, salt, cost)
  return ['scrypt', cost.N, cost.r, cost.p, salt.toString('base64'), key.toString('base64')].join('$')
}

const absent = hashPassword(newToken())

/** Takes as long for an unknown person as for a wrong password. */
export async function checkPassword(password: string, stored: string | null) {
  const [, N, r, p, salt, key] = (stored ?? await absent).split('$')
  const expected = Buffer.from(key, 'base64')
  const actual = await derive(password, Buffer.from(salt, 'base64'), { N: Number(N), r: Number(r), p: Number(p) })
  return timingSafeEqual(expected, actual) && stored !== null
}
