/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { SELF, env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test'
import { beforeAll, describe, expect, it } from 'vitest'
import worker from '../worker'

const T = 'test-token'
const auth = (path: string) => path + (path.includes('?') ? '&' : '?') + 't=' + T

describe('auth', () => {
  it('rejects requests with no token', async () => {
    const res = await SELF.fetch('https://x/memos')
    expect(res.status).toBe(401)
  })

  it('rejects a wrong token on the check endpoint', async () => {
    const res = await SELF.fetch('https://x/?check=1&t=wrong')
    expect(res.status).toBe(401)
  })

  it('accepts the right token on the check endpoint', async () => {
    const res = await SELF.fetch('https://x/?check=1&t=' + T)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true })
  })

  it('lets /share/* through without a token', async () => {
    const res = await SELF.fetch('https://x/share/nonexistent-token')
    expect(res.status).toBe(404) // auth passes; falls through to "not found" for a bogus token
  })
})

describe('memo CRUD', () => {
  it('creates, reads, updates, trashes, and permanently deletes a memo', async () => {
    const created = await SELF.fetch(auth('https://x/memos'), { method: 'POST' })
    expect(created.status).toBe(200)
    const { id, memo_id } = await created.json<{ id: string; memo_id: string }>()
    expect(id).toBeTruthy()
    expect(memo_id).toMatch(/^\d{8}-[A-Z0-9]{7}$/)

    const got = await SELF.fetch(auth(`https://x/memos/${id}`))
    expect(got.status).toBe(200)
    const memo = await got.json<any>()
    expect(memo.id).toBe(id)
    expect(memo.title).toBe('')
    expect(memo.deleted_at).toBeNull()

    const updated = await SELF.fetch(auth(`https://x/memos/${id}`), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Test memo', tags: ['Foo', 'bar'] }),
    })
    expect(updated.status).toBe(200)

    const gotAgain = await SELF.fetch(auth(`https://x/memos/${id}`))
    const updatedMemo = await gotAgain.json<any>()
    expect(updatedMemo.title).toBe('Test memo')
    expect(JSON.parse(updatedMemo.tags)).toEqual(['foo', 'bar']) // tags are lowercased

    const list = await SELF.fetch(auth('https://x/memos'))
    const listBody = await list.json<any[]>()
    expect(listBody.some((m: any) => m.id === id)).toBe(true)

    const trashed = await SELF.fetch(auth(`https://x/memos/${id}`), { method: 'DELETE' })
    expect(trashed.status).toBe(200)

    const listAfterTrash = await SELF.fetch(auth('https://x/memos'))
    expect((await listAfterTrash.json<any[]>()).some((m: any) => m.id === id)).toBe(false)

    const trashList = await SELF.fetch(auth('https://x/memos?trash=1'))
    expect((await trashList.json<any[]>()).some((m: any) => m.id === id)).toBe(true)

    const permaDeleted = await SELF.fetch(auth(`https://x/memos/${id}?permanent=1`), { method: 'DELETE' })
    expect(permaDeleted.status).toBe(200)

    const finalGet = await SELF.fetch(auth(`https://x/memos/${id}`))
    const finalBody = await finalGet.json<any>()
    expect(finalBody.error).toBe('not_found')
  })

  it('returns 404 for a memo that does not exist', async () => {
    const res = await SELF.fetch(auth('https://x/memos/does-not-exist'))
    expect(res.status).toBe(404)
  })
})

describe('file upload size limit', () => {
  it('rejects a file over the 100MB cap with 413', async () => {
    const created = await SELF.fetch(auth('https://x/memos'), { method: 'POST' })
    const { id } = await created.json<{ id: string }>()

    // A sparse-ish blob just over the limit — avoid actually allocating 100MB+ of real memory pressure where possible.
    const oversized = new Uint8Array(100 * 1024 * 1024 + 1)
    const form = new FormData()
    form.set('file', new File([oversized], 'big.bin', { type: 'application/octet-stream' }))

    const res = await SELF.fetch(auth(`https://x/memos/${id}/files`), { method: 'POST', body: form })
    expect(res.status).toBe(413)
    expect((await res.json<any>()).error).toBe('file_too_large')

    const files = await SELF.fetch(auth(`https://x/memos/${id}/files`))
    expect(await files.json<any[]>()).toEqual([])
  })

  it('accepts a small file under the cap', async () => {
    const created = await SELF.fetch(auth('https://x/memos'), { method: 'POST' })
    const { id } = await created.json<{ id: string }>()

    const form = new FormData()
    form.set('file', new File(['hello world'], 'small.txt', { type: 'text/plain' }))

    const res = await SELF.fetch(auth(`https://x/memos/${id}/files`), { method: 'POST', body: form })
    expect(res.status).toBe(200)
    expect((await res.json<any>()).key).toBe('small.txt')
  })
})

describe('quick-capture html clips', () => {
  async function capture(content: string) {
    const created = await SELF.fetch(auth('https://x/memos'), { method: 'POST' })
    const { id, memo_id } = await created.json<{ id: string; memo_id: string }>()
    const res = await SELF.fetch(auth('https://x/quick-capture'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ memo_id, type: 'html', content }),
    })
    const snippets = await (await SELF.fetch(auth(`https://x/memos/${id}/snippets`))).json<any[]>()
    return { res, clip: snippets[0] }
  }

  it('keeps basic formatting and strips everything dangerous', async () => {
    const { res, clip } = await capture(
      '<p onclick="x()">Hello <b>bold</b> <em>it</em><script>alert(1)</script></p>' +
      '<img src=x onerror=alert(1)><a href="javascript:alert(1)">bad</a> <a href="https://ok.example" style="color:red">good</a>' +
      '<iframe src="https://evil"></iframe><div class="x">kept text</div><ul><li>one</li></ul>'
    )
    expect(res.status).toBe(200)
    const html: string = clip.content
    expect(html).toContain('<b>bold</b>')
    expect(html).toContain('<em>it</em>')
    expect(html).toContain('<ul><li>one</li></ul>')
    expect(html).toContain('<a href="https://ok.example" rel="noopener noreferrer" target="_blank">good</a>')
    expect(html).toContain('kept text')
    expect(html).toContain('bad') // unsafe link unwrapped, text kept
    for (const bad of ['<script', 'alert(1)', 'onerror', 'onclick', 'javascript:', '<img', '<iframe', '<div', 'style=', 'class=']) {
      expect(html).not.toContain(bad)
    }
    expect(clip.title).toBe('Hello bold it')
  })

  it("converts Apple's class-based bold/italic into tags", async () => {
    const { clip } = await capture(
      '<!DOCTYPE html><html><head><meta charset="UTF-8"><style type="text/css">' +
      'p.p1 {margin: 0.0px; font: 17.0px \'.SF UI\'} span.s1 {font-weight: bold} span.s2 {font: italic 17.0px Helvetica}' +
      '</style></head><body><p class="p1">Plain <span class="s1">Strong</span> and <span class="s2">slanted</span></p>' +
      '<p class="p1"><br></p><p class="p1">Second line</p></body></html>'
    )
    const html: string = clip.content
    expect(html).toContain('<b>Strong</b>')
    expect(html).toContain('<i>slanted</i>')
    expect(html).toContain('Second line')
    expect(html).not.toMatch(/<(style|head|meta|span|html|body)/)
    expect(html).not.toContain('font:')
    expect(clip.title).toBe('Plain Strong and slanted')
  })

  it('keeps line breaks from Notes-style <div> lines', async () => {
    const { clip } = await capture('<div>Line one</div><div><br></div><div>Line <b>two</b></div><div>Line three</div>')
    expect(clip.content).toBe('Line one<br><br>Line <b>two</b><br>Line three')
    expect(clip.title).toBe('Line one')
  })

  it('keeps structure from webpage-style sections and small headings', async () => {
    const { clip } = await capture(
      '<section><h4>One file</h4><div><p>The <strong>Kopia</strong> page.</p></div></section>' +
      '<section><h4>Everything</h4><div>Run recovery.</div></section>'
    )
    expect(clip.content).toBe('<b>One file</b><br><p>The <strong>Kopia</strong> page.</p><b>Everything</b><br>Run recovery.')
  })

  it("keeps Apple's blank-line paragraphs", async () => {
    const { clip } = await capture('<p class="p1">First</p><p class="p2"><br></p><p class="p1">Second</p>')
    expect(clip.content).toBe('<p>First</p><p><br></p><p>Second</p>')
  })

  it('rejects html that sanitizes to nothing', async () => {
    const { res } = await capture('<script>alert(1)</script>')
    expect(res.status).toBe(400)
  })
})

describe('search refactor keeps GET /search unchanged', () => {
  it('returns the same fields as before (no snippet column)', async () => {
    const created = await SELF.fetch(auth('https://x/memos'), { method: 'POST' })
    const { id } = await created.json<{ id: string }>()
    await SELF.fetch(auth(`https://x/memos/${id}`), {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Zebrafish breeding log', tags: ['Fish'] }),
    })
    const rows = await (await SELF.fetch(auth('https://x/search?q=zebrafish'))).json<any[]>()
    expect(rows.length).toBe(1)
    expect(Object.keys(rows[0]).sort()).toEqual(
      ['cover_file', 'created_at', 'description', 'id', 'memo_id', 'pinned', 'tags', 'title', 'uid', 'updated_at'])
    expect(await (await SELF.fetch(auth('https://x/search?q='))).json()).toEqual([])
  })
})

describe('clip routes keep search up to date (updated_at unchanged)', () => {
  async function newMemo() {
    const created = await SELF.fetch(auth('https://x/memos'), { method: 'POST' })
    const { id, memo_id } = await created.json<{ id: string; memo_id: string }>()
    const memo = await (await SELF.fetch(auth(`https://x/memos/${id}`))).json<any>()
    return { id, memo_id, updated_at: memo.updated_at }
  }
  const search = async (q: string) => (await (await SELF.fetch(auth(`https://x/search?q=${q}`))).json<any[]>()).map(r => r.id)
  const updatedAt = async (id: string) => (await (await SELF.fetch(auth(`https://x/memos/${id}`))).json<any>()).updated_at

  it('POST /quick-capture makes a text clip searchable right away', async () => {
    const m = await newMemo()
    const res = await SELF.fetch(auth('https://x/quick-capture'), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ memo_id: m.memo_id, type: 'text', content: 'Axolotl tank temperature' }),
    })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, type: 'clip' })
    expect(await search('axolotl')).toEqual([m.id])
    expect(await updatedAt(m.id)).toBe(m.updated_at)
  })

  it('POST /quick-capture makes an html clip searchable right away', async () => {
    const m = await newMemo()
    await SELF.fetch(auth('https://x/quick-capture'), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ memo_id: m.memo_id, type: 'html', content: '<p><b>Narwhal</b> sightings</p>' }),
    })
    expect(await search('narwhal')).toEqual([m.id])
    expect(await updatedAt(m.id)).toBe(m.updated_at)
  })

  it('PUT /memos/:id/snippets reindexes edits and deletions', async () => {
    const m = await newMemo()
    const put = (clips: unknown) => SELF.fetch(auth(`https://x/memos/${m.id}/snippets`), {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(clips),
    })
    const res = await put([{ id: 'c1', title: 'Pangolin', content: '<p>Pangolin facts</p>', created_at: '2026-01-01T00:00:00Z' }])
    expect(await res.json()).toEqual({ ok: true })
    expect(await search('pangolin')).toEqual([m.id])

    await put([{ id: 'c1', title: 'Quokka', content: '<p>Quokka facts</p>', created_at: '2026-01-01T00:00:00Z' }])
    expect(await search('quokka')).toEqual([m.id])
    expect(await search('pangolin')).toEqual([])

    await put([])
    expect(await search('quokka')).toEqual([])
    expect(await updatedAt(m.id)).toBe(m.updated_at)
  })
})

// ── OAuth helpers: DCR → /authorize (consent + token) → /oauth/token with PKCE ──
const REDIRECT = 'http://localhost:6274/oauth/callback'
const b64url = (buf: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

async function registerClient() {
  const res = await SELF.fetch('https://x/oauth/register', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_name: 'Test client', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' }),
  })
  expect(res.status).toBe(201)
  return (await res.json<{ client_id: string }>()).client_id
}

async function startAuthorize(ip = '203.0.113.1') {
  const clientId = await registerClient()
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)))
  const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)))
  const q = new URLSearchParams({
    response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, state: 'st4te',
    code_challenge: challenge, code_challenge_method: 'S256', scope: 'mcp', resource: 'https://x/mcp',
  })
  const url = `https://x/authorize?${q}`
  const page = await SELF.fetch(url, { headers: { 'CF-Connecting-IP': ip } })
  return { clientId, verifier, url, page, ip }
}

// Submit the consent form shown in `page` (handle + binding cookie) with the given token.
async function submitConsent(url: string, page: Response, token: string, ip: string, decision = 'approve') {
  const html = await page.text()
  const handle = /name="handle" value="([^"]+)"/.exec(html)?.[1] ?? ''
  const cookie = page.headers.getSetCookie().map(c => c.split(';')[0]).join('; ')
  return SELF.fetch(url, {
    method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookie, 'CF-Connecting-IP': ip },
    body: new URLSearchParams({ handle, token, decision }),
  })
}

async function getAccessToken(ip = '203.0.113.1') {
  const { clientId, verifier, url, page } = await startAuthorize(ip)
  const res = await submitConsent(url, page, T, ip)
  expect(res.status).toBe(302)
  const loc = new URL(res.headers.get('Location')!)
  expect(loc.origin + loc.pathname).toBe(REDIRECT)
  expect(loc.searchParams.get('state')).toBe('st4te')
  const tok = await SELF.fetch('https://x/oauth/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code', code: loc.searchParams.get('code')!, redirect_uri: REDIRECT,
      client_id: clientId, code_verifier: verifier, resource: 'https://x/mcp',
    }),
  })
  expect(tok.status).toBe(200)
  return (await tok.json<{ access_token: string; refresh_token?: string }>())
}

let rpcId = 0
function mcpRequest(method: string, params: unknown, headers: Record<string, string> = {}, path = 'https://x/mcp') {
  return new Request(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
  })
}

describe('OAuth for /mcp', () => {
  it('rejects /mcp with no bearer token, with a discovery challenge', async () => {
    const res = await SELF.fetch(mcpRequest('tools/list', {}))
    expect(res.status).toBe(401)
    expect(res.headers.get('WWW-Authenticate')).toContain('resource_metadata=')
  })

  it('does not accept ?t= on /mcp (OAuth-only)', async () => {
    const res = await SELF.fetch(mcpRequest('tools/list', {}, {}, auth('https://x/mcp')))
    expect(res.status).toBe(401)
  })

  it('rejects a made-up bearer token', async () => {
    const res = await SELF.fetch(mcpRequest('tools/list', {}, { Authorization: 'Bearer a:b:c' }))
    expect(res.status).toBe(401)
  })

  it('serves discovery metadata', async () => {
    const as = await (await SELF.fetch('https://x/.well-known/oauth-authorization-server')).json<any>()
    expect(as.authorization_endpoint).toBe('https://x/authorize')
    expect(as.token_endpoint).toBe('https://x/oauth/token')
    expect(as.registration_endpoint).toBe('https://x/oauth/register')
    expect(as.code_challenge_methods_supported).toEqual(['S256'])
  })

  it('/authorize needs no ?t= and shows a non-frameable consent page with a token field', async () => {
    const { page } = await startAuthorize('203.0.113.2')
    expect(page.status).toBe(200)
    expect(page.headers.get('X-Frame-Options')).toBe('DENY')
    const html = await page.clone().text()
    expect(html).toContain('Test client')
    expect(html).toContain('localhost') // redirect host shown, with the local-app warning
    expect(html).toContain('type="password"')
  })

  it('escapes client-supplied names on the consent page', async () => {
    const res = await SELF.fetch('https://x/oauth/register', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_name: '<script>x()</script>', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' }),
    })
    const { client_id } = await res.json<any>()
    const q = new URLSearchParams({ response_type: 'code', client_id, redirect_uri: REDIRECT, state: 's',
      code_challenge: 'a'.repeat(43), code_challenge_method: 'S256' })
    const html = await (await SELF.fetch(`https://x/authorize?${q}`)).text()
    expect(html).not.toContain('<script>x()')
    expect(html).toContain('&#60;script&#62;')
  })

  it('a wrong token gives no code and shows the page again', async () => {
    const { url, page, ip } = await startAuthorize('203.0.113.3')
    const res = await submitConsent(url, page, 'wrong-token', ip)
    expect(res.status).toBe(401)
    expect(res.headers.get('Location')).toBeNull()
    expect(await res.text()).toContain('Wrong token. 4 attempt(s) left.')
  })

  it('locks an IP for 15 minutes after 5 wrong tokens, even for the right token', async () => {
    const ip = '203.0.113.4'
    for (let i = 1; i <= 5; i++) {
      const { url, page } = await startAuthorize(ip)
      const res = await submitConsent(url, page, 'wrong-' + i, ip)
      expect(res.status).toBe(i < 5 ? 401 : 429)
    }
    const { url, page } = await startAuthorize(ip)
    const locked = await submitConsent(url, page, T, ip)
    expect(locked.status).toBe(429)
    expect(locked.headers.get('Retry-After')).toBe('900')
    expect(await env.OAUTH_KV.get('authfail:' + ip)).toBe('5')

    // another IP is unaffected
    await getAccessToken('203.0.113.5')
  })

  it('Deny redirects back to the client with access_denied', async () => {
    const { url, page, ip } = await startAuthorize('203.0.113.6')
    const res = await submitConsent(url, page, '', ip, 'deny')
    expect(res.status).toBe(302)
    expect(new URL(res.headers.get('Location')!).searchParams.get('error')).toBe('access_denied')
  })

  it('a consent handle cannot be replayed', async () => {
    const { url, page, ip } = await startAuthorize('203.0.113.7')
    const html = await page.text()
    const fakePage = new Response(html, { headers: page.headers })
    const first = await submitConsent(url, fakePage.clone(), T, ip)
    expect(first.status).toBe(302)
    const again = await submitConsent(url, new Response(html, { headers: page.headers }), T, ip)
    expect(again.status).toBe(400)
  })

  it('the full flow gives a token that works on /mcp, and it stops working after MEMO_AUTH_TOKEN rotates', async () => {
    const { access_token, refresh_token } = await getAccessToken('203.0.113.8')
    expect(refresh_token).toBeTruthy()
    const bearer = { Authorization: `Bearer ${access_token}` }
    expect((await SELF.fetch(mcpRequest('tools/list', {}, bearer))).status).toBe(200)

    // Calling the worker directly with the same storage: first unchanged (control), then rotated.
    const call = async (token: string) => {
      const ctx = createExecutionContext()
      const res = await worker.fetch(mcpRequest('tools/list', {}, bearer), { ...env, MEMO_AUTH_TOKEN: token } as any, ctx)
      await waitOnExecutionContext(ctx)
      return res
    }
    expect((await call(T)).status).toBe(200)
    const res = await call('rotated')
    expect(res.status).toBe(401)
    expect(res.headers.get('WWW-Authenticate')).toContain('invalid_token')
    expect((await res.json<any>()).error_description).toBe('Grant revoked; sign in again.')
  })
})

describe('?t= routes are unchanged by the OAuth wrapper', () => {
  it('still require ?t= and still work with it', async () => {
    expect((await SELF.fetch('https://x/memos')).status).toBe(401)
    expect((await SELF.fetch(auth('https://x/memos'))).status).toBe(200)
    expect((await SELF.fetch(auth('https://x/search?q=zzz'))).status).toBe(200)
  })
})

describe('MCP /mcp tools', () => {
  let bearer: Record<string, string>
  beforeAll(async () => {
    bearer = { Authorization: `Bearer ${(await getAccessToken('203.0.113.9')).access_token}` }
  })
  const rpc = (method: string, params: unknown) => SELF.fetch(mcpRequest(method, params, bearer))
  async function callTool(name: string, args: unknown) {
    const res = await rpc('tools/call', { name, arguments: args })
    expect(res.status).toBe(200)
    const { result } = await res.json<any>()
    return result as { content: { type: string; text: string }[]; isError?: boolean }
  }

  it('initializes and lists exactly the two tools', async () => {
    const init = await rpc('initialize', {
      protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' },
    })
    expect(init.status).toBe(200)
    expect((await init.json<any>()).result.serverInfo.name).toBe('memo-app')

    const list = await (await rpc('tools/list', {})).json<any>()
    expect(list.result.tools.map((t: any) => t.name).sort()).toEqual(['add_to_memo', 'search_memos'])
  })

  it('add_to_memo adds a clip, bumps updated_at and makes it searchable', async () => {
    const created = await SELF.fetch(auth('https://x/memos'), { method: 'POST' })
    const { id, memo_id } = await created.json<{ id: string; memo_id: string }>()
    const before = (await (await SELF.fetch(auth(`https://x/memos/${id}`))).json<any>()).updated_at
    await new Promise(r => setTimeout(r, 5))

    const added = await callTool('add_to_memo', { memo_id, text: '\n  Platypus notes <b>\nsecond line' })
    expect(added.isError).toBeFalsy()
    expect(JSON.parse(added.content[0].text)).toEqual({ ok: true, memo_id, title: 'Platypus notes <b>' })

    const snippets = await (await SELF.fetch(auth(`https://x/memos/${id}/snippets`))).json<any[]>()
    expect(snippets[0].title).toBe('Platypus notes <b>')
    expect(snippets[0].content).toBe('<p>Platypus notes &lt;b&gt;</p><p>second line</p>')

    const after = (await (await SELF.fetch(auth(`https://x/memos/${id}`))).json<any>()).updated_at
    expect(after > before).toBe(true)

    const found = await callTool('search_memos', { query: 'platypus' })
    const hits = JSON.parse(found.content[0].text)
    expect(hits).toHaveLength(1)
    expect(hits[0]).toMatchObject({ memo_id, tags: [] })
    expect(Object.keys(hits[0]).sort()).toEqual(['memo_id', 'snippet', 'tags', 'title', 'updated_at'])
    expect(hits[0].snippet.toLowerCase()).toContain('platypus')
    expect(hits[0].snippet.length).toBeLessThanOrEqual(200)
  })

  it('add_to_memo returns a tool error for an unknown memo_id', async () => {
    const r = await callTool('add_to_memo', { memo_id: '19990101-NOPE000', text: 'hello' })
    expect(r.isError).toBe(true)
    expect(r.content[0].text).toContain('No memo found')
  })

  it('rejects out-of-range input as a tool error', async () => {
    expect((await callTool('search_memos', { query: 'x', limit: 26 })).isError).toBe(true)
    expect((await callTool('add_to_memo', { memo_id: 'a', text: 'x'.repeat(20001) })).isError).toBe(true)
  })

  it('search_memos with no hits says so', async () => {
    const r = await callTool('search_memos', { query: 'qqqnothingmatchesqqq' })
    expect(r.isError).toBeFalsy()
    expect(r.content[0].text).toContain('No memos matched')
  })
})
