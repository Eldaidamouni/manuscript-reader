import { Agent, createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http'
import { getRequestListener } from '@hono/node-server'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'

import type { Account } from '../shared/account'
import { AccountError, createThrottle, type Accounts, type Person } from './accounts'
import { accountPage, joinPage, messagePage, peoplePage, signInPage, stylesheet } from './pages'
import type { Readers } from './readers'

type Context = { Variables: { person: Person; token: string } }

const own = /^\/(?:gateway\.css|sign-in|sign-out|account|people|join|api\/account)(?:\/|$)/
/** Headers that describe one connection, or that only the gateway may set. */
const dropped = /^(?:host|origin|cookie|set-cookie|connection|keep-alive|proxy-.*|te|trailer|transfer-encoding|upgrade|forwarded|x-forwarded-.*|x-real-ip|x-reader-.*)$/
const shield = { 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'referrer-policy': 'same-origin', 'cross-origin-resource-policy': 'same-origin' }

export function createGateway({ accounts, readers, origin }: { accounts: Accounts; readers: Readers; origin: () => string }) {
  const throttle = createThrottle()
  const secure = () => origin().startsWith('https:')
  const cookieName = () => secure() ? '__Host-reader-session' : 'reader-session'
  const agent = new Agent({ keepAlive: true })

  const app = new Hono<Context>()
  app.onError((error, context) => {
    if (!(error instanceof AccountError)) console.error(`The gateway could not handle a request (${error.name}).`)
    return context.html(messagePage('Something went wrong', error instanceof AccountError ? error.message : 'Try again.'), error instanceof AccountError ? 400 : 500)
  })
  app.use(async (context, next) => {
    await next()
    for (const [name, value] of Object.entries(shield)) context.header(name, value)
    context.header('content-security-policy', "default-src 'none'; style-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'")
    if (!context.req.path.endsWith('.css')) context.header('cache-control', 'no-store')
  })
  app.use(bodyLimit({ maxSize: 16 * 1024 }))
  const fields = async (context: { req: { parseBody(): Promise<Record<string, unknown>> } }) => {
    const body = await context.req.parseBody()
    return (name: string) => typeof body[name] === 'string' ? body[name] : ''
  }
  const begin = (context: Parameters<typeof setCookie>[0], token: string) =>
    setCookie(context, cookieName(), token, { httpOnly: true, sameSite: 'Lax', path: '/', secure: secure(), maxAge: 30 * 24 * 60 * 60 })

  app.get('/gateway.css', (context) => context.body(stylesheet, 200, { 'content-type': 'text/css; charset=utf-8' }))
  app.get('/sign-in', (context) => accounts.session(getCookie(context, cookieName())) ? context.redirect('/') : context.html(signInPage()))
  app.post('/sign-in', async (context) => {
    const field = await fields(context)
    const email = field('email').trim().toLowerCase()
    const wait = throttle.waitSeconds(email)
    if (wait) return context.html(signInPage({ email, error: `Too many attempts. Try again in ${wait > 90 ? `${Math.ceil(wait / 60)} minutes` : `${wait} seconds`}.` }), 429)
    const token = await accounts.signIn(email, field('password'))
    if (!token) {
      throttle.failed(email)
      return context.html(signInPage({ email, error: 'The email or password is not right.' }), 401)
    }
    throttle.succeeded(email)
    begin(context, token)
    return context.redirect('/', 303)
  })
  app.post('/sign-out', (context) => {
    const token = getCookie(context, cookieName())
    if (token) accounts.signOut(token)
    deleteCookie(context, cookieName(), { path: '/', secure: secure() })
    return context.body(null, 204)
  })
  const usedLink = messagePage('This link no longer works', 'It has expired or was already used. Ask for a new one.')
  app.get('/join/:token', (context) => {
    const link = accounts.link(context.req.param('token'))
    return link ? context.html(joinPage(link)) : context.html(usedLink, 410)
  })
  app.post('/join/:token', async (context) => {
    const token = context.req.param('token')
    const link = accounts.link(token)
    if (!link) return context.html(usedLink, 410)
    const field = await fields(context)
    try {
      begin(context, await accounts.useLink(token, { name: field('name'), password: field('password') }))
    } catch (error) {
      if (error instanceof AccountError) return context.html(joinPage(link, error.message), 400)
      throw error
    }
    throttle.succeeded(link.email)
    return context.redirect('/', 303)
  })

  app.use(async (context, next) => {
    const token = getCookie(context, cookieName())
    const person = accounts.session(token)
    if (!person || !token) return context.req.path.startsWith('/api/') ? context.json({ error: 'Sign in again.' }, 401) : context.redirect('/sign-in')
    context.set('person', person)
    context.set('token', token)
    await next()
  })
  app.get('/api/account', (context) => {
    const { id, name, email, owner } = context.get('person')
    return context.json({ hosted: true, id, name, email, owner } satisfies Account)
  })
  app.get('/account', (context) => context.html(accountPage(context.get('person'))))
  app.post('/account/password', async (context) => {
    const person = context.get('person')
    const field = await fields(context)
    if (throttle.waitSeconds(person.id)) return context.html(accountPage(person, { error: 'Too many attempts. Try again later.' }), 429)
    try {
      await accounts.changePassword(context.get('token'), person.id, field('current'), field('password'))
    } catch (error) {
      if (!(error instanceof AccountError)) throw error
      throttle.failed(person.id)
      return context.html(accountPage(person, { error: error.message }), 400)
    }
    throttle.succeeded(person.id)
    return context.html(accountPage(person, { message: 'Your password was changed.' }))
  })

  app.use(async (context, next) => {
    if (!context.get('person').owner) return context.html(messagePage('Not available', 'Only the owner can manage people.'), 403)
    await next()
  })
  const people = (context: { get(name: 'person'): Person }, extra?: Parameters<typeof peoplePage>[3]) =>
    peoplePage(context.get('person'), accounts.people(), accounts.invitations(), extra)
  app.get('/people', (context) => context.html(people(context)))
  app.post('/people/invite', async (context) => {
    const email = (await fields(context))('email').trim().toLowerCase()
    try {
      const url = `${origin()}/join/${accounts.invite(email)}`
      return context.html(people(context, { created: { email, url, reset: false } }))
    } catch (error) {
      if (error instanceof AccountError) return context.html(people(context, { error: error.message }), 400)
      throw error
    }
  })
  app.post('/people/invitations/:id/cancel', (context) => {
    accounts.cancelInvitation(context.req.param('id'))
    return context.redirect('/people', 303)
  })
  const member = (context: { get(name: 'person'): Person }, id: string) => {
    const person = accounts.people().find((known) => known.id === id)
    if (!person || person.id === context.get('person').id) throw new AccountError('Choose another person.')
    return person
  }
  app.post('/people/:id/reset', (context) => {
    const { id, email } = member(context, context.req.param('id'))
    return context.html(people(context, { created: { email, url: `${origin()}/join/${accounts.resetLink(id)}`, reset: true } }))
  })
  app.post('/people/:id/:change{enable|disable}', async (context) => {
    const { id } = member(context, context.req.param('id'))
    const disabled = context.req.param('change') === 'disable'
    accounts.setDisabled(id, disabled)
    if (disabled) await readers.stop(id)
    return context.redirect('/people', 303)
  })
  app.notFound((context) => context.html(messagePage('Page not found', 'This page does not exist.'), 404))
  const handleOwn = getRequestListener(app.fetch)

  function refuse(response: ServerResponse, status: number, error: string) {
    if (response.headersSent) { response.destroy(); return }
    response.writeHead(status, { ...shield, 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify({ error }))
  }

  /** Pass a request to the Reader of the person whose session it carries. Nothing else in the request can choose the person. */
  async function forward(request: IncomingMessage, response: ServerResponse, url: URL) {
    const cookies = new Map((request.headers.cookie ?? '').split(';').map((part) => {
      const at = part.indexOf('=')
      return [part.slice(0, at).trim(), part.slice(at + 1).trim()] as const
    }))
    const person = accounts.session(cookies.get(cookieName()))
    if (!person) {
      request.resume()
      if (url.pathname.startsWith('/api/')) refuse(response, 401, 'Sign in again.')
      else response.writeHead(302, { ...shield, location: '/sign-in', 'cache-control': 'no-store' }).end()
      return
    }
    let reader: Awaited<ReturnType<Readers['use']>>
    try {
      reader = await readers.use(person.id)
    } catch {
      console.error('A person’s Reader did not start.')
      refuse(response, 503, 'Your Reader is starting. Try again in a moment.')
      return
    }
    response.once('close', reader.done)
    if (response.destroyed) { reader.done(); return }
    const target = `http://127.0.0.1:${reader.port}`
    const upstream = httpRequest(target + url.pathname + url.search, {
      agent, method: request.method,
      headers: {
        ...Object.fromEntries(Object.entries(request.headers).filter(([name]) => !dropped.test(name))),
        host: `127.0.0.1:${reader.port}`, 'x-reader-gateway': reader.secret,
        ...(request.headers.origin ? { origin: target } : {}),
        ...(request.headers['transfer-encoding'] ? { 'transfer-encoding': 'chunked' } : {}),
      },
    }, (answer) => {
      const headers = Object.fromEntries(Object.entries(answer.headers).filter(([name]) => !dropped.test(name) || name === 'x-reader-file-added'))
      // A shared browser must not show one person's pages to the next from its cache.
      const asset = url.pathname.startsWith('/assets/')
      response.writeHead(answer.statusCode ?? 502, { ...headers, ...shield, 'content-security-policy': "frame-ancestors 'none'", ...(asset ? {} : { 'cache-control': 'no-store' }) })
      answer.pipe(response)
      answer.once('error', () => response.destroy())
    })
    upstream.once('error', () => refuse(response, 502, 'Your Reader stopped. Try again.'))
    response.once('close', () => { if (!response.writableFinished) upstream.destroy() })
    request.pipe(upstream)
  }

  return createServer((request, response) => {
    const address = new URL(origin())
    if (request.headers.host !== address.host) {
      refuse(response, 421, 'Use the address you were given for Reader.')
      return
    }
    if (!request.url?.startsWith('/')) { refuse(response, 400, 'Reader could not read this request.'); return }
    let url: URL
    try {
      url = new URL(address.origin + request.url)
    } catch {
      refuse(response, 400, 'Reader could not read this request.')
      return
    }
    // A cookie is sent along with a forged form too, so a change must also name its origin.
    if (!['GET', 'HEAD'].includes(request.method ?? '') && request.headers.origin !== address.origin) {
      refuse(response, 403, 'The request must come from Reader.')
      return
    }
    if (own.test(url.pathname)) void handleOwn(request, response)
    else void forward(request, response, url).catch(() => refuse(response, 500, 'Reader could not handle the request.'))
  })
}
