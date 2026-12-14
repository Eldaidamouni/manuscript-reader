import { html } from 'hono/html'
import type { Link, Person } from './accounts'

type Content = ReturnType<typeof html>

export const stylesheet = `
:root { color: #1a1d24; background: #f6f7f8; font: 16px/1.5 Inter, system-ui, sans-serif; }
body { margin: 0; }
main { max-width: 26rem; margin: 12vh auto 4rem; padding: 2rem; border: 1px solid #e2e5ea; border-radius: .75rem; background: #fff; }
main.wide { max-width: 46rem; margin-top: 3rem; }
h1 { margin: 0 0 .5rem; font-size: 1.375rem; } h2 { margin: 2rem 0 .5rem; font-size: 1.0625rem; }
p { margin: .5rem 0; } small, .muted { color: #5c6470; font-size: .875rem; }
label { display: grid; gap: .3rem; margin: 1rem 0; font-size: .875rem; font-weight: 600; }
input { box-sizing: border-box; width: 100%; padding: .6rem .7rem; border: 1px solid #c9ced6; border-radius: .5rem; font: inherit; }
button { padding: .6rem 1rem; border: 0; border-radius: .5rem; background: #0b5fd0; color: #fff; font: inherit; font-weight: 600; cursor: pointer; }
button.plain { padding: .35rem .7rem; border: 1px solid #c9ced6; background: #fff; color: #1a1d24; font-size: .875rem; }
a { color: #0b5fd0; } :focus-visible { outline: 3px solid #8ab8f5; outline-offset: 2px; }
.error { padding: .6rem .8rem; border-radius: .5rem; background: #fdecea; color: #8a1c12; } .notice { padding: .8rem; border-radius: .5rem; background: #e8f0fc; }
ul { margin: 0; padding: 0; list-style: none; } li { display: flex; flex-wrap: wrap; align-items: center; gap: .5rem 1rem; padding: .7rem 0; border-top: 1px solid #e2e5ea; }
li > div:first-child { flex: 1; min-width: 12rem; } li form { margin: 0; } .row { display: flex; gap: .6rem; align-items: end; } .row label { flex: 1; margin: 0; }
`

const page = (title: string, content: Content, wide = false) => html`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title><link rel="stylesheet" href="/gateway.css"></head><body><main class="${wide ? 'wide' : ''}">${content}</main></body></html>`
const problem = (text?: string) => text ? html`<p class="error" role="alert">${text}</p>` : ''
const newPassword = html`<label>Password<input type="password" name="password" autocomplete="new-password" minlength="12" maxlength="200" required></label>
<p class="muted">Use at least 12 characters. A few unrelated words work well.</p>`

export const signInPage = ({ email = '', error, message }: { email?: string; error?: string; message?: string } = {}) => page('Sign in to Reader', html`
<h1>Reader</h1>${problem(error)}${message ? html`<p class="notice" role="status">${message}</p>` : ''}
<form method="post" action="/sign-in">
<label>Email<input type="email" name="email" autocomplete="username" value="${email}" required></label>
<label>Password<input type="password" name="password" autocomplete="current-password" required></label>
<button>Sign in</button></form>
<p class="muted">You need an invitation to join. If you forgot your password, ask the person who invited you for a reset link.</p>`)

export const joinPage = (link: Link, error?: string) => page(link.personId ? 'Choose a new password' : 'Join Reader', html`
<h1>${link.personId ? 'Choose a new password' : 'Join Reader'}</h1>${problem(error)}
<p>${link.personId ? 'For' : 'Your own library of papers and notes, for'} <strong>${link.email}</strong></p>
<form method="post"><input type="email" name="username" value="${link.email}" autocomplete="username" hidden>
${link.personId ? '' : html`<label>Your name<input name="name" autocomplete="name" maxlength="100" required></label>`}${newPassword}
<button>${link.personId ? 'Save password' : 'Create my Reader'}</button></form>
${link.personId ? '' : html`<p class="muted">Other members can’t open your library. The person who runs this server could reach its files, so don’t add patient data or confidential manuscripts unless your institution allows it.</p>`}`)

export const messagePage = (title: string, text: string) => page(title, html`<h1>${title}</h1><p>${text}</p><p><a href="/">Open Reader</a></p>`)

export const accountPage = (person: Person, { error, message }: { error?: string; message?: string } = {}) => page('Your account', html`
<p><a href="/">Back to Reader</a></p><h1>Your account</h1><p>${person.name}<br><small>${person.email}</small></p>
${problem(error)}${message ? html`<p class="notice" role="status">${message}</p>` : ''}
<h2>Change your password</h2><form method="post" action="/account/password">
<input type="email" name="username" value="${person.email}" autocomplete="username" hidden>
<label>Current password<input type="password" name="current" autocomplete="current-password" required></label>${newPassword}
<button>Change password</button></form><p class="muted">Other devices are signed out.</p>`)

const date = (time: number) => new Date(time).toLocaleDateString('en', { dateStyle: 'medium' })
export const peoplePage = (
  owner: Person, people: Person[], invitations: Link[], { error, created }: { error?: string; created?: { email: string; url: string; reset: boolean } } = {},
) => page('People', html`
<p><a href="/">Back to Reader</a></p><h1>People</h1>
<p class="muted">Each person has a separate library. You can’t open theirs here. Because you run the server, you could reach its files or reset a password, so people are trusting you.</p>
${problem(error)}${created ? html`<div class="notice" role="status"><strong>${created.reset ? 'Reset link' : 'Invitation'} for ${created.email}</strong>
<p>Copy this link and send it to them yourself. It works once, for 7 days, and is shown only now.</p><input readonly aria-label="Link to send" value="${created.url}"></div>` : ''}
<h2>Invite someone</h2><form class="row" method="post" action="/people/invite"><label>Email<input type="email" name="email" required></label><button>Create invitation</button></form>
${invitations.length ? html`<h2>Waiting to join</h2><ul>${invitations.map((link) => html`<li><div>${link.email}<br><small>Until ${date(link.expiresAt)}</small></div>
<form method="post" action="/people/invitations/${link.id}/cancel"><button class="plain">Cancel</button></form></li>`)}</ul>` : ''}
<h2>Members</h2><ul>${people.map((person) => html`<li><div>${person.name}${person.owner ? ' (owner)' : ''}${person.disabled ? ' (turned off)' : ''}<br><small>${person.email}${person.seenAt ? `, last signed in ${date(person.seenAt)}` : ''}</small></div>
${person.id === owner.id ? '' : html`${person.disabled ? '' : html`<form method="post" action="/people/${person.id}/reset"><button class="plain">Reset link</button></form>`}
<form method="post" action="/people/${person.id}/${person.disabled ? 'enable' : 'disable'}"><button class="plain">${person.disabled ? 'Turn on' : 'Turn off'}</button></form>`}</li>`)}</ul>
<p class="muted">Turning an account off signs the person out and keeps their library.</p>`, true)
