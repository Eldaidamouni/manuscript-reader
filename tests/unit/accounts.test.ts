import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { createThrottle, openAccounts, type Accounts } from '../../src/gateway/accounts'
import { newToken } from '../../src/gateway/secrets'

const day = 24 * 60 * 60 * 1000
async function withAccounts(run: (accounts: Accounts, clock: { now: number }, directory: string) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), 'reader-accounts-'))
  const clock = { now: Date.now() }
  const accounts = openAccounts(directory, () => clock.now)
  try { await run(accounts, clock, directory) } finally { accounts.close(); await rm(directory, { recursive: true, force: true }) }
}
const join_ = async (accounts: Accounts, email: string, password = newToken(), owner = false) =>
  ({ token: await accounts.useLink(accounts.invite(email, owner), { name: 'Person', password }), password })

it('uses an invitation once, even twice at the same moment, and only for a week', () => withAccounts(async (accounts, clock) => {
  const link = accounts.invite('Ann@Example.test')
  expect(accounts.link(link)).toMatchObject({ email: 'ann@example.test', owner: false, personId: null })
  await expect(accounts.useLink(link, { name: 'Ann', password: 'short' })).rejects.toThrow(/12 characters/)
  const both = await Promise.allSettled([1, 2].map(() => accounts.useLink(link, { name: 'Ann', password: newToken() })))
  expect(both.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected'])
  expect(accounts.people()).toHaveLength(1)
  expect(() => accounts.invite('ann@example.test')).toThrow(/already/)
  const late = accounts.invite('bo@example.test')
  const newer = accounts.invite('bo@example.test')
  expect(accounts.link(late)).toBeNull()
  clock.now += 7 * day
  expect(accounts.link(newer)).toBeNull()
  await expect(accounts.useLink(newer, { name: 'Bo', password: newToken() })).rejects.toThrow(/expired/)
}))

it('signs in with the right password only, and ends sessions after time, sign-out, reset, and turning off', () => withAccounts(async (accounts, clock) => {
  const { token, password } = await join_(accounts, 'ann@example.test')
  const id = accounts.session(token)?.id ?? ''
  expect(await accounts.signIn('ann@example.test', newToken())).toBeNull()
  expect(await accounts.signIn('nobody@example.test', password)).toBeNull()
  const second = await accounts.signIn(' ANN@example.test', password) ?? ''
  expect(accounts.session(second)?.id).toBe(id)
  accounts.signOut(second)
  expect(accounts.session(second)).toBeNull()
  expect(accounts.session(newToken())).toBeNull()

  const next = newToken()
  const resetSession = await accounts.useLink(accounts.resetLink(id), { password: next })
  expect(accounts.session(token)).toBeNull()
  expect(await accounts.signIn('ann@example.test', password)).toBeNull()
  const other = await accounts.signIn('ann@example.test', next) ?? ''
  await expect(accounts.changePassword(other, id, password, newToken())).rejects.toThrow(/not right/)
  await accounts.changePassword(other, id, next, password)
  expect([accounts.session(resetSession), accounts.session(other)?.id]).toEqual([null, id])

  clock.now += 14 * day
  expect(accounts.session(other)).toBeNull()
  const last = await accounts.signIn('ann@example.test', password) ?? ''
  const reset = accounts.resetLink(id)
  accounts.setDisabled(id, true)
  expect([accounts.session(last), accounts.link(reset), await accounts.signIn('ann@example.test', password)]).toEqual([null, null, null])
  accounts.setDisabled(id, false)
  expect(await accounts.signIn('ann@example.test', password)).not.toBeNull()
}))

it('stores no password or usable token', () => withAccounts(async (accounts, _clock, directory) => {
  const { token, password } = await join_(accounts, 'ann@example.test')
  const invitation = accounts.invite('bo@example.test')
  const stored = Buffer.concat(await Promise.all(['', '-wal'].map((end) => readFile(join(directory, `accounts.sqlite${end}`)))))
  expect(stored.includes('ann@example.test')).toBe(true)
  for (const secret of [token, password, invitation]) expect(stored.includes(secret)).toBe(false)
}))

it('delays repeated failures for one address', () => {
  const clock = { now: 0 }
  const throttle = createThrottle(() => clock.now)
  for (let count = 0; count < 4; count += 1) throttle.failed('ann')
  expect(throttle.waitSeconds('ann')).toBe(0)
  throttle.failed('ann')
  expect([throttle.waitSeconds('ann'), throttle.waitSeconds('bo')]).toEqual([30, 0])
  for (let count = 0; count < 10; count += 1) throttle.failed('ann')
  expect(throttle.waitSeconds('ann')).toBe(900)
  throttle.succeeded('ann')
  expect(throttle.waitSeconds('ann')).toBe(0)
})
