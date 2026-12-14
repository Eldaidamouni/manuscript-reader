import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'

/** The key for stored credentials. Only a Reader started by the gateway has one. */
export function credentialKey(env: NodeJS.ProcessEnv = process.env) {
  const value = env.READER_CREDENTIAL_KEY?.trim()
  if (!value) return null
  const key = Buffer.from(value, 'base64')
  if (key.length !== 32) throw new Error('READER_CREDENTIAL_KEY must be 32 bytes in base64.')
  return key
}

export function seal(text: string, key: Buffer) {
  const nonce = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, nonce)
  const sealed = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()])
  return [nonce, cipher.getAuthTag(), sealed].map((part) => part.toString('base64')).join('.')
}

/** Throws when the text was changed or belongs to another key. */
export function unseal(sealed: string, key: Buffer) {
  const [nonce, tag, text] = sealed.split('.').map((part) => Buffer.from(part, 'base64'))
  const decipher = createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 })
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(text), decipher.final()]).toString('utf8')
}
