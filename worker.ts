/// <reference types="@cloudflare/workers-types" />

import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { drizzle } from 'drizzle-orm/d1'
import { and, asc, desc, eq, isNotNull, isNull, like, ne, or, sql } from 'drizzle-orm'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import { CfWorkerJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/cfworker'
import { z } from 'zod'
import { OAuthProvider, AuthorizationError, CimdFetchError } from '@cloudflare/workers-oauth-provider'
import type { AuthRequest, OAuthHelpers } from '@cloudflare/workers-oauth-provider'
import { memos, settings } from './src/db/schema'

// ── Types ─────────────────────────────────────────────────────────────────────

type Bindings = {
  MEMO_D1: D1Database
  MEMO_R2: R2Bucket
  OAUTH_KV: KVNamespace
  OAUTH_PROVIDER: OAuthHelpers // injected by OAuthProvider before the Hono app runs
  MEMO_AUTH_TOKEN: string
  RESEND_API_KEY: string
  RESEND_FROM: string
  OWNER_EMAIL: string
}

// ── Utilities ─────────────────────────────────────────────────────────────────

const MAX_UPLOAD_BYTES = 100 * 1024 * 1024 // matches the client-side limit + Cloudflare Free plan R2 cap

function newId() { return crypto.randomUUID() }

function newMemoId() {
  const date = new Date().toISOString().slice(0, 10).replace(/-/g, '')
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
  const arr = new Uint8Array(7)
  crypto.getRandomValues(arr)
  return date + '-' + Array.from(arr, b => chars[b % 36]).join('')
}

function nowISO() { return new Date().toISOString() }

const IMG_RE = /\.(jpe?g|png|gif|webp|avif|bmp|svg)$/i
function isImageKey(key: string) { return IMG_RE.test(key) }

const MIME_MAP: Record<string, string> = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif',
  webp: 'image/webp', avif: 'image/avif', svg: 'image/svg+xml', bmp: 'image/bmp',
  pdf: 'application/pdf',
  mp4: 'video/mp4', mov: 'video/quicktime', m4v: 'video/mp4', webm: 'video/webm',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', ogg: 'audio/ogg',
  txt: 'text/plain', md: 'text/markdown',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
}
// Reverse map: mime type → preferred extension
const MIME_EXT: Record<string, string> = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif',
  'image/webp': 'webp', 'image/avif': 'avif', 'image/svg+xml': 'svg', 'image/bmp': 'bmp',
  'application/pdf': 'pdf',
  'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/webm': 'webm',
  'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/wav': 'wav', 'audio/ogg': 'ogg',
  'text/plain': 'txt', 'text/markdown': 'md',
  'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
}
// ── Clip HTML sanitizer ───────────────────────────────────────────────────────
// Clips are rendered with {@html} (including on the public share page), so any
// HTML accepted from outside must go through this allowlist first.
const CLIP_ALLOWED = new Set(['b', 'strong', 'i', 'em', 'u', 'br', 'p', 'ul', 'ol', 'li', 'a', 'h1', 'h2', 'h3', 'blockquote', 'code', 'pre'])
// Dropped together with everything inside them
// Block elements that aren't in the allowlist: unwrapped, but end with a line
// break so lines don't run together (Notes and webpages use <div> per line)
const CLIP_BLOCK = new Set(['div', 'section', 'article', 'header', 'footer', 'main', 'aside', 'nav', 'figure', 'figcaption',
  'address', 'details', 'summary', 'table', 'tr', 'dl', 'dt', 'dd', 'hr', 'h4', 'h5', 'h6'])
const CLIP_DROP = 'script,style,head,title,iframe,object,embed,svg,math,template,noscript,form,input,button,textarea,select,img,video,audio,picture,source,link,meta,base,canvas'

type ClipFmt = { b?: boolean; i?: boolean; u?: boolean }

// Apple's "Make HTML from Rich Text" puts bold/italic in a <style> block
// (span.s1 {font-weight: bold}) rather than <b>, so read those class rules.
function parseClipCss(html: string): Map<string, ClipFmt> {
  const map = new Map<string, ClipFmt>()
  for (const block of html.match(/<style[^>]*>[\s\S]*?<\/style>/gi) || []) {
    for (const [, sel, body] of block.matchAll(/([^{}]+)\{([^}]*)\}/g)) {
      const fmt = styleFmt(body)
      if (!fmt.b && !fmt.i && !fmt.u) continue
      for (const s of sel.split(',')) {
        const m = s.trim().match(/\.([\w-]+)$/)
        if (m) map.set(m[1], { ...map.get(m[1]), ...fmt })
      }
    }
  }
  return map
}

function styleFmt(css: string): ClipFmt {
  const fmt: ClipFmt = {}
  const w = css.match(/font-weight\s*:\s*([\w-]+)/i)?.[1]
  if (w && (/^bold/i.test(w) || Number(w) >= 600)) fmt.b = true
  if (/font-style\s*:\s*italic/i.test(css)) fmt.i = true
  if (/text-decoration[\w-]*\s*:[^;]*underline/i.test(css)) fmt.u = true
  // Apple also writes these as shorthand: "font: bold 12px Helvetica"
  const font = css.match(/(?:^|;)\s*font\s*:([^;]*)/i)?.[1] || ''
  if (/\bbold\b|\b[6-9]00\b/i.test(font)) fmt.b = true
  if (/\bitalic\b/i.test(font)) fmt.i = true
  return fmt
}

export async function sanitizeClipHtml(html: string): Promise<string> {
  const classFmt = parseClipCss(html)
  const fmtOf = (el: Element): ClipFmt => {
    const fmt: ClipFmt = { ...styleFmt(el.getAttribute('style') || '') }
    for (const c of (el.getAttribute('class') || '').split(/\s+/)) Object.assign(fmt, classFmt.get(c))
    return fmt
  }
  const rewriter = new HTMLRewriter()
    .on(CLIP_DROP, { element(el) { el.remove() } })
    .on('*', {
      element(el) {
        const tag = el.tagName.toLowerCase()
        if (CLIP_DROP.split(',').includes(tag)) return
        // Turn CSS-based formatting into tags before attributes are stripped
        const fmt = fmtOf(el)
        const open = (fmt.b ? '<b>' : '') + (fmt.i ? '<i>' : '') + (fmt.u ? '<u>' : '')
        const close = (fmt.u ? '</u>' : '') + (fmt.i ? '</i>' : '') + (fmt.b ? '</b>' : '')
        if (open && !el.selfClosing && tag !== 'br') {
          el.prepend(open, { html: true })
          el.append(close, { html: true })
        }
        if (!CLIP_ALLOWED.has(tag)) {
          if (/^h[4-6]$/.test(tag) && !el.selfClosing) { el.prepend('<b>', { html: true }); el.append('</b>', { html: true }) }
          if (CLIP_BLOCK.has(tag)) el.after('<br>', { html: true })
          el.removeAndKeepContent()
          return
        }
        const href = tag === 'a' ? (el.getAttribute('href') || '').trim() : ''
        for (const [name] of [...el.attributes]) el.removeAttribute(name)
        if (tag === 'a') {
          if (/^(https?:|mailto:)/i.test(href)) {
            el.setAttribute('href', href)
            el.setAttribute('rel', 'noopener noreferrer')
            el.setAttribute('target', '_blank')
          } else {
            el.removeAndKeepContent()
          }
        }
      },
      comments(c) { c.remove() },
    })
  const out = await rewriter.transform(new Response(html)).text()
  const BR = '<br\\s*/?>'
  return out
    .replace(/<!doctype[^>]*>/gi, '')
    // a block that already ends a line (</p>, </li>…) doesn't need the extra break
    .replace(new RegExp(`(</(?:p|li|ul|ol|h[1-3]|blockquote|pre)>)(?:\\s*${BR})+`, 'gi'), '$1')
    // trailing break after text inside a block is redundant (but keep <p><br></p>, Apple's blank line)
    .replace(new RegExp(`([^>\\s])\\s*(?:${BR}\\s*)+(</(?:p|li|h[1-3]|blockquote|pre)>)`, 'gi'), '$1$2')
    // at most one blank line in a row
    .replace(new RegExp(`(?:${BR}\\s*){3,}`, 'gi'), '<br><br>')
    .trim()
    .replace(new RegExp(`^(?:${BR}\\s*)+|(?:\\s*${BR})+$`, 'gi'), '')
    .trim()
}

function htmlToPlainText(html: string): string {
  return html
    .replace(/<(br|\/p|\/li|\/h[1-3]|\/blockquote|\/pre)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
}

function mimeFromFilename(filename: string, fallback: string): string {
  const ext = filename.split('.').pop()?.toLowerCase() || ''
  return MIME_MAP[ext] || fallback
}
function resolveFileKey(rawFilename: string, mimeStr: string, ts: string): string {
  // Sanitise and strip leading/trailing dots
  const safe = String(rawFilename || '').replace(/[^a-zA-Z0-9._\-]/g, '_').replace(/^[._]+|[._]+$/g, '')
  const base = safe || `capture-${ts}`
  // Check if the name already has a recognised extension
  const existingExt = base.includes('.') ? base.split('.').pop()!.toLowerCase() : ''
  const knownExt = existingExt && MIME_MAP[existingExt]
  if (knownExt) return base
  // No valid extension — derive from mime type
  const ext = MIME_EXT[mimeStr] || 'bin'
  return `${base}.${ext}`
}

function sanitizeTags(raw: unknown): string {
  const arr = Array.isArray(raw) ? raw : []
  return JSON.stringify(arr.map(t => String(t).trim().toLowerCase()).filter(Boolean))
}

function sanitizeLinks(raw: unknown): string {
  const arr = Array.isArray(raw) ? raw : []
  return JSON.stringify(
    arr.map((l: any) => ({ label: String(l.label || '').slice(0, 200), url: String(l.url || '').slice(0, 500) }))
       .filter((l: any) => l.url)
  )
}

function sanitizeFTS(q: string): string {
  return String(q).replace(/["'()[\]{}^|&:]/g, ' ').trim()
    .split(/\s+/).filter(Boolean).map(w => w + '*').join(' ').slice(0, 200)
}

function stripHtml(html: string): string {
  return (html || '')
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ').trim().slice(0, 30000)
}

const pfx = (id: string) => `memo-${id}/`

// Reusable condition: memo is not soft-deleted
const notDeleted = or(isNull(memos.deleted_at), eq(memos.deleted_at, ''))!

async function syncSearchText(env: Bindings, id: string, noteHtml?: string, meta?: any) {
  try {
    if (noteHtml === undefined) {
      const o = await env.MEMO_R2.get(pfx(id) + '_note')
      noteHtml = o ? await o.text() : ''
    }
    if (meta === undefined) {
      const o = await env.MEMO_R2.get(pfx(id) + '_meta')
      meta = { files: {} }
      if (o) { try { meta = JSON.parse(await o.text()) } catch {} }
    }
    const snippetsObj = await env.MEMO_R2.get(pfx(id) + '_snippets')
    let snippets: any[] = []
    if (snippetsObj) { try { snippets = JSON.parse(await snippetsObj.text()) } catch {} }
    const files = meta?.files || {}
    const parts = [
      stripHtml(noteHtml),
      Object.keys(files).join(' '),
      Object.values(files).flatMap((f: any) => f.tags || []).join(' '),
      Object.values(files).map((f: any) => f.caption || '').filter(Boolean).join(' '),
      snippets.map((s: any) => s.title + ' ' + stripHtml(s.content || '')).join(' '),
    ]
    const searchText = parts.filter(Boolean).join(' ').slice(0, 50000)
    const db = drizzle(env.MEMO_D1)
    await db.update(memos).set({ search_text: searchText }).where(eq(memos.id, id))
  } catch {}
}

// ── App ───────────────────────────────────────────────────────────────────────

const app = new Hono<{ Bindings: Bindings }>()

app.use('*', cors({
  origin: '*',
  allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowHeaders: ['Content-Type'],
  maxAge: 86400,
}))

app.use('*', async (c, next) => {
  if (c.req.path.startsWith('/share/') || c.req.path === '/share') { await next(); return }
  // OAuth sign-in page: it checks MEMO_AUTH_TOKEN itself (typed into its form, with an IP lockout),
  // because the OAuth client's browser redirect cannot carry ?t=.
  if (c.req.path === '/authorize') { await next(); return }
  const token = c.req.query('t') || ''
  const tokenOk = !!c.env.MEMO_AUTH_TOKEN && token === c.env.MEMO_AUTH_TOKEN
  if (c.req.query('check') === '1') {
    return tokenOk ? c.json({ ok: true }) : c.json({ error: 'unauthorized' }, 401)
  }
  if (!tokenOk) return c.json({ error: 'unauthorized' }, 401)
  await next()
})

// ── Public share routes (no auth) ─────────────────────────────────────────────
app.get('/share/:token', async (c) => {
  const db = drizzle(c.env.MEMO_D1)
  const [row] = await db.select({
    id: memos.id, memo_id: memos.memo_id, title: memos.title,
    description: memos.description, tags: memos.tags, uid: memos.uid,
    cover_file: memos.cover_file, created_at: memos.created_at, updated_at: memos.updated_at,
  }).from(memos).where(and(eq(memos.share_token, c.req.param('token')), notDeleted)).limit(1)
  if (!row) return c.json({ error: 'not_found' }, 404)
  return c.json(row)
})

app.get('/share/:token/note', async (c) => {
  const db = drizzle(c.env.MEMO_D1)
  const [row] = await db.select({ id: memos.id }).from(memos)
    .where(and(eq(memos.share_token, c.req.param('token')), notDeleted)).limit(1)
  if (!row) return c.json({ error: 'not_found' }, 404)
  const obj = await c.env.MEMO_R2.get(pfx(row.id) + '_note')
  return new Response(obj?.body ?? '', { headers: { 'Content-Type': 'text/html; charset=utf-8' } })
})

app.get('/share/:token/files', async (c) => {
  const db = drizzle(c.env.MEMO_D1)
  const [row] = await db.select({ id: memos.id }).from(memos)
    .where(and(eq(memos.share_token, c.req.param('token')), notDeleted)).limit(1)
  if (!row) return c.json({ error: 'not_found' }, 404)
  const p = pfx(row.id)
  const listed = await c.env.MEMO_R2.list({ prefix: p, limit: 1000 })
  const files = listed.objects
    .map(o => ({ key: o.key.slice(p.length), size: o.size, uploaded: o.uploaded }))
    .filter(f => f.key && !f.key.startsWith('_'))
  return c.json(files)
})

app.get('/share/:token/files/:filename{.+}', async (c) => {
  const db = drizzle(c.env.MEMO_D1)
  const [row] = await db.select({ id: memos.id }).from(memos)
    .where(and(eq(memos.share_token, c.req.param('token')), notDeleted)).limit(1)
  if (!row) return c.json({ error: 'not_found' }, 404)
  const obj = await c.env.MEMO_R2.get(pfx(row.id) + c.req.param('filename'))
  if (!obj) return c.json({ error: 'not_found' }, 404)
  return new Response(obj.body, {
    headers: {
      'Content-Type': obj.httpMetadata?.contentType || 'application/octet-stream',
      'Cache-Control': 'public, max-age=3600',
    },
  })
})

app.get('/share/:token/snippets', async (c) => {
  const db = drizzle(c.env.MEMO_D1)
  const [row] = await db.select({ id: memos.id }).from(memos)
    .where(and(eq(memos.share_token, c.req.param('token')), notDeleted)).limit(1)
  if (!row) return c.json({ error: 'not_found' }, 404)
  const obj = await c.env.MEMO_R2.get(pfx(row.id) + '_snippets')
  if (!obj) return c.json([])
  try { return c.json(JSON.parse(await obj.text())) } catch { return c.json([]) }
})

// ── Share management (auth required) ──────────────────────────────────────────
app.get('/memos/:id/share', async (c) => {
  const db = drizzle(c.env.MEMO_D1)
  const [row] = await db.select({ share_token: memos.share_token }).from(memos).where(eq(memos.id, c.req.param('id'))).limit(1)
  return c.json({ token: row?.share_token ?? null })
})

app.post('/memos/:id/share', async (c) => {
  const db = drizzle(c.env.MEMO_D1)
  const id = c.req.param('id')
  const token = crypto.randomUUID()
  await db.update(memos).set({ share_token: token }).where(eq(memos.id, id))
  return c.json({ token })
})

app.delete('/memos/:id/share', async (c) => {
  const db = drizzle(c.env.MEMO_D1)
  await db.update(memos).set({ share_token: null }).where(eq(memos.id, c.req.param('id')))
  return c.json({ ok: true })
})

// ── Settings ──────────────────────────────────────────────────────────────────

app.get('/settings', async (c) => {
  const { results } = await c.env.MEMO_D1.prepare('SELECT key, value FROM settings').all()
  const obj: Record<string, string> = {}
  for (const row of results as any[]) obj[row.key] = row.value
  return c.json(obj)
})

app.put('/settings', async (c) => {
  const data = await c.req.json() as Record<string, string>
  const stmt = c.env.MEMO_D1.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)')
  await Promise.all(Object.entries(data).map(([k, v]) => stmt.bind(k, String(v)).run()))
  return c.json({ ok: true })
})

// ── Email ─────────────────────────────────────────────────────────────────────

app.post('/memos/:id/email', async (c) => {
  const db = drizzle(c.env.MEMO_D1)
  const [row] = await db.select({ title: memos.title, memo_id: memos.memo_id }).from(memos).where(eq(memos.id, c.req.param('id'))).limit(1)
  if (!row) return c.json({ error: 'not found' }, 404)

  let exportHtml: string, noteHtml: string, memoUrl: string
  try {
    const body = await c.req.json() as { exportHtml: string, noteHtml: string, memoUrl: string }
    exportHtml = body.exportHtml; noteHtml = body.noteHtml; memoUrl = body.memoUrl
  } catch (e) {
    console.error('email: failed to parse body', e)
    return c.json({ error: 'invalid request body' }, 400)
  }

  const emailBody = `<!DOCTYPE html><html><body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;color:#1c1917;max-width:700px;margin:0 auto;padding:24px 20px">
<p style="margin:0 0 16px"><a href="${memoUrl}" style="color:#6366f1;word-break:break-all">${memoUrl}</a></p>
<hr style="border:none;border-top:1px solid #e7e5e4;margin:0 0 20px">
<div style="font-size:.95rem;line-height:1.75;overflow-x:auto">${noteHtml}</div>
</body></html>`

  const bytes = new TextEncoder().encode(exportHtml)
  let binary = ''; const chunk = 8192
  for (let i = 0; i < bytes.length; i += chunk) binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  const attachment = btoa(binary)
  const filename = (row.memo_id || 'memo') + '.html'

  const ownerEmail = (c.env.OWNER_EMAIL || '').trim()
  const resendFrom = (c.env.RESEND_FROM || '').trim() || 'Memo <onboarding@resend.dev>'
  if (!ownerEmail) return c.json({ error: 'OWNER_EMAIL secret not configured in worker' }, 400)

  const payload = {
    from: resendFrom,
    to: ownerEmail,
    subject: 'Memo: ' + (row.title || 'Untitled'),
    html: emailBody,
    attachments: [{ filename, content: attachment }],
  }
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { 'Authorization': 'Bearer ' + c.env.RESEND_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  if (!r.ok) {
    const errText = await r.text()
    console.error('resend error', r.status, errText)
    return c.json({ error: errText }, 502)
  }
  return c.json({ ok: true })
})

// ── Storage usage ─────────────────────────────────────────────────────────────

app.get('/storage', async (c) => {
  let cursor: string | undefined
  let totalBytes = 0
  let objectCount = 0
  do {
    const listed = await c.env.MEMO_R2.list({ limit: 1000, cursor })
    for (const obj of listed.objects) { totalBytes += obj.size; objectCount++ }
    cursor = listed.truncated ? listed.cursor : undefined
  } while (cursor)
  return c.json({ bytes: totalBytes, objects: objectCount })
})

// ── Search ────────────────────────────────────────────────────────────────────

// Shared by GET /search and the MCP search_memos tool.
// FTS5 requires raw SQL — Drizzle does not support virtual tables.
// withSnippet adds a `snippet` column (FTS5 snippet() from the best-matching column);
// GET /search leaves it off so its response shape is unchanged.
async function searchMemos(
  env: Bindings,
  q: string,
  opts: { limit?: number; withSnippet?: boolean } = {},
): Promise<Record<string, unknown>[]> {
  const query = (q || '').trim()
  if (!query) return []
  const limit = Math.max(1, Math.min(50, Math.floor(opts.limit ?? 50)))
  const snippetCol = opts.withSnippet ? `,snippet(memos_fts,-1,'','','…',32) AS snippet` : ''
  try {
    const { results } = await env.MEMO_D1.prepare(
      `SELECT m.id,m.memo_id,m.uid,m.title,m.description,m.cover_file,m.tags,m.pinned,m.created_at,m.updated_at${snippetCol}
       FROM memos_fts JOIN memos m ON memos_fts.id=m.id
       WHERE memos_fts MATCH ? AND (m.deleted_at IS NULL OR m.deleted_at='') ORDER BY rank LIMIT ${limit}`
    ).bind(sanitizeFTS(query)).all()
    return (results || []) as Record<string, unknown>[]
  } catch {
    return []
  }
}

app.get('/search', async (c) => {
  return c.json(await searchMemos(c.env, c.req.query('q') || ''))
})

// FTS5 rebuild — DDL and triggers must stay as raw SQL
app.post('/search/rebuild', async (c) => {
  try { await c.env.MEMO_D1.prepare("ALTER TABLE memos ADD COLUMN search_text TEXT NOT NULL DEFAULT ''").run() } catch {}
  const stmts = [
    'DROP TRIGGER IF EXISTS memos_ai',
    'DROP TRIGGER IF EXISTS memos_ad',
    'DROP TRIGGER IF EXISTS memos_au',
    'DROP TABLE IF EXISTS memos_fts',
    `CREATE VIRTUAL TABLE memos_fts USING fts5(id UNINDEXED,memo_id,uid,title,description,tags,search_text,content='memos',content_rowid='rowid')`,
    `CREATE TRIGGER memos_ai AFTER INSERT ON memos BEGIN INSERT INTO memos_fts(rowid,id,memo_id,uid,title,description,tags,search_text) VALUES(new.rowid,new.id,new.memo_id,new.uid,new.title,new.description,new.tags,new.search_text); END`,
    `CREATE TRIGGER memos_ad AFTER DELETE ON memos BEGIN INSERT INTO memos_fts(memos_fts,rowid,id,memo_id,uid,title,description,tags,search_text) VALUES('delete',old.rowid,old.id,old.memo_id,old.uid,old.title,old.description,old.tags,old.search_text); END`,
    `CREATE TRIGGER memos_au AFTER UPDATE ON memos BEGIN INSERT INTO memos_fts(memos_fts,rowid,id,memo_id,uid,title,description,tags,search_text) VALUES('delete',old.rowid,old.id,old.memo_id,old.uid,old.title,old.description,old.tags,old.search_text); INSERT INTO memos_fts(rowid,id,memo_id,uid,title,description,tags,search_text) VALUES(new.rowid,new.id,new.memo_id,new.uid,new.title,new.description,new.tags,new.search_text); END`,
  ]
  for (const s of stmts) {
    try { await c.env.MEMO_D1.prepare(s).run() } catch {}
  }
  const db = drizzle(c.env.MEMO_D1)
  const all = await db.select({ id: memos.id }).from(memos)
  await Promise.all(all.map(({ id }) => syncSearchText(c.env, id)))
  await c.env.MEMO_D1.prepare("INSERT INTO memos_fts(memos_fts) VALUES('rebuild')").run()
  return c.json({ ok: true, count: all.length })
})

// ── Tags ──────────────────────────────────────────────────────────────────────

app.get('/tags', async (c) => {
  const db = drizzle(c.env.MEMO_D1)
  const rows = await db.select({ tags: memos.tags }).from(memos)
    .where(and(ne(memos.tags, '[]'), notDeleted))
  const counts: Record<string, number> = {}
  for (const r of rows) {
    try { JSON.parse(r.tags).forEach((t: string) => { counts[t] = (counts[t] || 0) + 1 }) } catch {}
  }
  return c.json(Object.keys(counts).sort().map(t => ({ tag: t, count: counts[t] })))
})

// ── Memos collection ──────────────────────────────────────────────────────────

app.get('/memos', async (c) => {
  const db = drizzle(c.env.MEMO_D1)
  const trash = c.req.query('trash') === '1'
  const tag = c.req.query('tag') || ''
  const sort = c.req.query('sort') || 'newest'

  const orderExpr = sort === 'oldest'
    ? [desc(memos.pinned), asc(memos.created_at)]
    : sort === 'updated'
    ? [desc(memos.pinned), desc(memos.updated_at)]
    : [desc(memos.pinned), desc(memos.created_at)]

  const cols = {
    id: memos.id, memo_id: memos.memo_id, uid: memos.uid,
    title: memos.title, description: memos.description,
    cover_file: memos.cover_file, tags: memos.tags,
    pinned: memos.pinned, created_at: memos.created_at, updated_at: memos.updated_at,
  }

  let results
  if (trash) {
    results = await db.select({ ...cols, deleted_at: memos.deleted_at }).from(memos)
      .where(and(isNotNull(memos.deleted_at), ne(memos.deleted_at, '')))
      .orderBy(desc(memos.deleted_at)).limit(500)
  } else if (tag) {
    results = await db.select(cols).from(memos)
      .where(and(notDeleted, like(memos.tags, `%${tag.replace(/[%_]/g, '')}%`)))
      .orderBy(...orderExpr).limit(500)
  } else {
    results = await db.select(cols).from(memos)
      .where(notDeleted)
      .orderBy(...orderExpr).limit(500)
  }
  return c.json(results)
})

app.post('/memos', async (c) => {
  const db = drizzle(c.env.MEMO_D1)
  const id = newId(), memo_id = newMemoId(), ts = nowISO()
  await db.insert(memos).values({
    id, memo_id, uid: '', title: '', description: '', cover_file: '',
    tags: '[]', pinned: 0, links: '[]', search_text: '', created_at: ts, updated_at: ts,
  })
  return c.json({ ok: true, id, memo_id })
})

// ── Single memo ───────────────────────────────────────────────────────────────

app.get('/memos/:id', async (c) => {
  const db = drizzle(c.env.MEMO_D1)
  const [row] = await db.select().from(memos).where(eq(memos.id, c.req.param('id'))).limit(1)
  if (!row) return c.json({ error: 'not_found' }, 404)
  return c.json(row)
})

app.put('/memos/:id', async (c) => {
  const db = drizzle(c.env.MEMO_D1)
  const id = c.req.param('id')
  const body = await c.req.json()

  const parsedCreatedAt = (() => {
    if (!body.created_at) return null
    const d = new Date(body.created_at + 'T00:00:00+10:00')
    return isNaN(d.getTime()) ? null : d.toISOString()
  })()

  const setValues: Partial<typeof memos.$inferInsert> = {
    title:       String(body.title || '').slice(0, 500),
    description: String(body.description || '').slice(0, 2000),
    uid:         String(body.uid || '').slice(0, 100),
    cover_file:  String(body.cover_file || ''),
    tags:        sanitizeTags(body.tags),
    pinned:      body.pinned ? 1 : 0,
    links:       sanitizeLinks(body.links),
    updated_at:  nowISO(),
  }
  if (parsedCreatedAt) setValues.created_at = parsedCreatedAt

  const updated = await db.update(memos).set(setValues).where(eq(memos.id, id)).returning({ id: memos.id })
  if (!updated.length) return c.json({ error: 'not_found' }, 404)
  return c.json({ ok: true })
})

app.patch('/memos/:id/cover', async (c) => {
  const db = drizzle(c.env.MEMO_D1)
  const { cover_file } = await c.req.json()
  await db.update(memos).set({ cover_file: String(cover_file || '') }).where(eq(memos.id, c.req.param('id')))
  return c.json({ ok: true })
})

app.delete('/memos/:id', async (c) => {
  const db = drizzle(c.env.MEMO_D1)
  const id = c.req.param('id')
  if (c.req.query('permanent') === '1') {
    const p = pfx(id)
    const listed = await c.env.MEMO_R2.list({ prefix: p, limit: 1000 })
    await Promise.all(listed.objects.map(obj => c.env.MEMO_R2.delete(obj.key)))
    await db.delete(memos).where(eq(memos.id, id))
  } else {
    await db.update(memos).set({ deleted_at: nowISO() }).where(eq(memos.id, id))
  }
  return c.json({ ok: true })
})

// ── Memo actions ──────────────────────────────────────────────────────────────

app.post('/memos/:id/untrash', async (c) => {
  const db = drizzle(c.env.MEMO_D1)
  await db.update(memos).set({ deleted_at: null }).where(eq(memos.id, c.req.param('id')))
  return c.json({ ok: true })
})

app.post('/memos/:id/duplicate', async (c) => {
  const db = drizzle(c.env.MEMO_D1)
  const srcId = c.req.param('id')
  const [src] = await db.select().from(memos).where(and(eq(memos.id, srcId), notDeleted)).limit(1)
  if (!src) return c.json({ error: 'not_found' }, 404)

  const newId_ = newId(), newMemoId_ = newMemoId(), ts = nowISO()
  await db.insert(memos).values({
    ...src,
    id: newId_,
    memo_id: newMemoId_,
    title: src.title + ' (copy)',
    pinned: 0,
    created_at: ts,
    updated_at: ts,
  })
  const listed = await c.env.MEMO_R2.list({ prefix: pfx(srcId), limit: 1000 })
  await Promise.all(listed.objects.map(async obj => {
    const relKey = obj.key.slice(pfx(srcId).length)
    const r2obj = await c.env.MEMO_R2.get(obj.key)
    if (r2obj) await c.env.MEMO_R2.put(pfx(newId_) + relKey, r2obj.body, { httpMetadata: r2obj.httpMetadata })
  }))
  return c.json({ id: newId_, memo_id: newMemoId_ })
})

// ── Note ──────────────────────────────────────────────────────────────────────

app.get('/memos/:id/note', async (c) => {
  const obj = await c.env.MEMO_R2.get(pfx(c.req.param('id')) + '_note')
  return c.html(obj ? await obj.text() : '')
})

app.put('/memos/:id/note', async (c) => {
  const id = c.req.param('id')
  const noteHtml = await c.req.text()
  await c.env.MEMO_R2.put(pfx(id) + '_note', noteHtml, { httpMetadata: { contentType: 'text/html' } })
  await syncSearchText(c.env, id, noteHtml, undefined)
  return c.json({ ok: true })
})

// ── Meta ──────────────────────────────────────────────────────────────────────

app.get('/memos/:id/meta', async (c) => {
  const obj = await c.env.MEMO_R2.get(pfx(c.req.param('id')) + '_meta')
  if (!obj) return c.json({ files: {}, folders: [], trash: [] })
  try { return c.json(JSON.parse(await obj.text())) }
  catch { return c.json({ files: {}, folders: [], trash: [] }) }
})

app.put('/memos/:id/meta', async (c) => {
  const id = c.req.param('id')
  const metaBody = await c.req.json()
  await c.env.MEMO_R2.put(pfx(id) + '_meta', JSON.stringify(metaBody), { httpMetadata: { contentType: 'application/json' } })
  await syncSearchText(c.env, id, undefined, metaBody)
  return c.json({ ok: true })
})

// ── Snippets ──────────────────────────────────────────────────────────────────

app.get('/memos/:id/snippets', async (c) => {
  const obj = await c.env.MEMO_R2.get(pfx(c.req.param('id')) + '_snippets')
  if (!obj) return c.json([])
  try { return c.json(JSON.parse(await obj.text())) }
  catch { return c.json([]) }
})

app.put('/memos/:id/snippets', async (c) => {
  const id = c.req.param('id')
  await c.env.MEMO_R2.put(pfx(id) + '_snippets', JSON.stringify(await c.req.json()), { httpMetadata: { contentType: 'application/json' } })
  await syncSearchText(c.env, id)  // keep search in step with edited/deleted clips; updated_at unchanged
  return c.json({ ok: true })
})

// ── Files ─────────────────────────────────────────────────────────────────────

app.get('/memos/:id/files', async (c) => {
  const id = c.req.param('id')
  const p = pfx(id)
  const listed = await c.env.MEMO_R2.list({ prefix: p, limit: 1000 })
  const files = listed.objects
    .map(o => ({ key: o.key.slice(p.length), size: o.size, uploaded: o.uploaded }))
    .filter(f => f.key && !f.key.startsWith('_'))
  return c.json(files)
})

app.post('/memos/:id/files', async (c) => {
  const id = c.req.param('id')
  const ct = c.req.header('Content-Type') || ''
  if (!ct.includes('multipart/form-data')) return c.json({ error: 'multipart required' }, 400)
  const form = await c.req.formData()
  const file = form.get('file')
  const folder = String(form.get('folder') || '').replace(/[^a-zA-Z0-9_\- ]/g, '').trim().slice(0, 50)
  if (!(file instanceof File)) return c.json({ error: 'no_file' }, 400)
  if (file.size > MAX_UPLOAD_BYTES) return c.json({ error: 'file_too_large', maxBytes: MAX_UPLOAD_BYTES }, 413)
  const safeName = file.name.replace(/\//g, '_')
  const relKey = (folder ? folder + '/' : '') + safeName
  await c.env.MEMO_R2.put(pfx(id) + relKey, file.stream(), { httpMetadata: { contentType: file.type || 'application/octet-stream' } })

  if (isImageKey(relKey)) {
    const db = drizzle(c.env.MEMO_D1)
    const [row] = await db.select({ cover_file: memos.cover_file }).from(memos).where(eq(memos.id, id)).limit(1)
    if (row && !row.cover_file) {
      await db.update(memos).set({ cover_file: relKey }).where(eq(memos.id, id))
    }
  }

  return c.json({ ok: true, key: relKey })
})

// File ops: move, trash, restore — must be defined before the files/* wildcard
app.post('/memos/:id/move', async (c) => {
  const id = c.req.param('id')
  const { srcKey, dstFolder } = await c.req.json()
  if (!srcKey) return c.json({ error: 'invalid' }, 400)
  const name = srcKey.split('/').pop()
  const dstKey = dstFolder ? dstFolder + '/' + name : name
  if (srcKey === dstKey) return c.json({ ok: true, key: dstKey })
  const obj = await c.env.MEMO_R2.get(pfx(id) + srcKey)
  if (!obj) return c.json({ error: 'not_found' }, 404)
  await c.env.MEMO_R2.put(pfx(id) + dstKey, obj.body, { httpMetadata: obj.httpMetadata })
  await c.env.MEMO_R2.delete(pfx(id) + srcKey)
  return c.json({ ok: true, key: dstKey })
})

app.post('/memos/:id/trash', async (c) => {
  const id = c.req.param('id')
  const { key } = await c.req.json()
  if (!key || key.startsWith('_')) return c.json({ error: 'invalid' }, 400)
  const trashName = key.replace(/\//g, '__')
  const obj = await c.env.MEMO_R2.get(pfx(id) + key)
  if (!obj) return c.json({ error: 'not_found' }, 404)
  await c.env.MEMO_R2.put(pfx(id) + '_trash/' + trashName, obj.body, { httpMetadata: obj.httpMetadata })
  await c.env.MEMO_R2.delete(pfx(id) + key)

  const db = drizzle(c.env.MEMO_D1)
  const [row] = await db.select({ cover_file: memos.cover_file }).from(memos).where(eq(memos.id, id)).limit(1)
  if (row?.cover_file === key) {
    await db.update(memos).set({ cover_file: '' }).where(eq(memos.id, id))
  }

  return c.json({ ok: true, trashKey: '_trash/' + trashName })
})

app.post('/memos/:id/restore', async (c) => {
  const id = c.req.param('id')
  const { trashKey, origKey } = await c.req.json()
  if (!trashKey || !origKey) return c.json({ error: 'invalid' }, 400)
  const obj = await c.env.MEMO_R2.get(pfx(id) + trashKey)
  if (!obj) return c.json({ error: 'not_found' }, 404)
  await c.env.MEMO_R2.put(pfx(id) + origKey, obj.body, { httpMetadata: obj.httpMetadata })
  await c.env.MEMO_R2.delete(pfx(id) + trashKey)
  return c.json({ ok: true })
})

// Serve / delete a specific file
app.get('/memos/:id/files/:filename{.+}', async (c) => {
  const obj = await c.env.MEMO_R2.get(pfx(c.req.param('id')) + c.req.param('filename'))
  if (!obj) return c.json({ error: 'not_found' }, 404)
  return new Response(obj.body, {
    headers: {
      'Content-Type': obj.httpMetadata?.contentType || 'application/octet-stream',
      'Cache-Control': 'private, max-age=86400',
    },
  })
})

app.delete('/memos/:id/files/:filename{.+}', async (c) => {
  const id = c.req.param('id')
  const filename = c.req.param('filename')
  await c.env.MEMO_R2.delete(pfx(id) + filename)
  const db = drizzle(c.env.MEMO_D1)
  const [row] = await db.select({ cover_file: memos.cover_file }).from(memos).where(eq(memos.id, id)).limit(1)
  if (row?.cover_file === filename) {
    await db.update(memos).set({ cover_file: '' }).where(eq(memos.id, id))
  }
  return c.json({ ok: true })
})

// ── iOS Shortcut quick-capture ────────────────────────────────────────────────
// POST /quick-capture?t=TOKEN  { memo_id, type:"text"|"html"|"image"|"file", content?, data?, filename?, mime? }
// type "html": rich text from Shortcuts' "Make HTML from Rich Text"; sanitized via sanitizeClipHtml

// Shared by POST /quick-capture and the MCP add_to_memo tool.
// Finds a live (not trashed) memo by its human memo_id (e.g. 20260101-ABC1234).
async function findLiveMemo(env: Bindings, memoId: string) {
  const db = drizzle(env.MEMO_D1)
  const [row] = await db.select({ id: memos.id, cover_file: memos.cover_file })
    .from(memos).where(and(eq(memos.memo_id, memoId), notDeleted)).limit(1)
  return row
}

// Prepends a text/html clip to memo-<id>/_snippets. `id` is the memo's internal UUID.
// Returns the clip title (first non-empty line, max 60 chars), or an error for html
// that sanitizes to nothing.
async function addClip(
  env: Bindings,
  id: string,
  type: 'text' | 'html',
  content: string,
): Promise<{ title: string } | { error: 'empty_content' }> {
  let raw: string, htmlContent: string
  if (type === 'html') {
    htmlContent = await sanitizeClipHtml(String(content))
    raw = htmlToPlainText(htmlContent).trim()
    if (!raw) return { error: 'empty_content' }
  } else {
    raw = String(content).trim()
    htmlContent = raw.split('\n').map(l => l.trim() ? `<p>${l.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')}</p>` : '<br>').join('')
  }
  const firstLine = raw.split('\n').map(l => l.trim()).find(Boolean)?.slice(0, 60) || 'Capture'

  const obj = await env.MEMO_R2.get(pfx(id) + '_snippets')
  let snippets: any[] = []
  if (obj) { try { snippets = JSON.parse(await obj.text()) } catch {} }
  snippets.unshift({ id: crypto.randomUUID(), title: firstLine, content: htmlContent, created_at: nowISO() })
  await env.MEMO_R2.put(pfx(id) + '_snippets', JSON.stringify(snippets), { httpMetadata: { contentType: 'application/json' } })
  return { title: firstLine }
}

app.post('/quick-capture', async (c) => {
  const db = drizzle(c.env.MEMO_D1)
  const body = await c.req.json()
  const { memo_id, type, content, data, filename, mime } = body

  const row = await findLiveMemo(c.env, String(memo_id || ''))
  if (!row) return c.json({ error: 'not_found' }, 404)
  const id = row.id

  if ((type === 'text' || type === 'html') && content) {
    const result = await addClip(c.env, id, type, String(content))
    if ('error' in result) return c.json({ error: result.error }, 400)
    await syncSearchText(c.env, id)  // make the clip searchable now; updated_at unchanged
    return c.json({ ok: true, type: 'clip' })
  }

  if ((type === 'image' || type === 'file') && data) {
    const clean = String(data).replace(/\s/g, '')
    const binary = atob(clean)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
    if (bytes.length > MAX_UPLOAD_BYTES) return c.json({ error: 'file_too_large', maxBytes: MAX_UPLOAD_BYTES }, 413)
    const ts = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')
    const mimeStr = String(mime || 'application/octet-stream')
    const key = resolveFileKey(String(filename || ''), mimeStr, ts)
    await c.env.MEMO_R2.put(pfx(id) + key, bytes, { httpMetadata: { contentType: mimeStr } })
    if (!row.cover_file && isImageKey(key)) {
      await db.update(memos).set({ cover_file: key }).where(eq(memos.id, id))
    }
    return c.json({ ok: true, type: 'file', key })
  }

  return c.json({ error: 'missing type or content' }, 400)
})

// Raw binary file upload — avoids base64 entirely, called from Shortcuts Share Sheet
// POST /quick-capture-file?t=TOKEN&memo_id=...&mime=image/jpeg&filename=IMG_4599
app.post('/quick-capture-file', async (c) => {
  const db = drizzle(c.env.MEMO_D1)
  const memo_id = c.req.query('memo_id') || ''
  const fname   = c.req.query('filename') || ''
  // Use ?mime= query param (set explicitly in Shortcuts URL) as the source of truth
  const mime = (c.req.query('mime') || '').replace(/['"]/g, '').trim() || 'application/octet-stream'

  const [row] = await db.select({ id: memos.id, cover_file: memos.cover_file })
    .from(memos).where(and(eq(memos.memo_id, memo_id), notDeleted)).limit(1)
  if (!row) return c.json({ error: 'not_found' }, 404)

  const contentLength = Number(c.req.header('Content-Length') || 0)
  if (contentLength > MAX_UPLOAD_BYTES) return c.json({ error: 'file_too_large', maxBytes: MAX_UPLOAD_BYTES }, 413)

  const id  = row.id
  const ts  = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')
  const key = resolveFileKey(fname, mime, ts)

  const buf = await c.req.arrayBuffer()
  if (buf.byteLength > MAX_UPLOAD_BYTES) return c.json({ error: 'file_too_large', maxBytes: MAX_UPLOAD_BYTES }, 413)
  await c.env.MEMO_R2.put(pfx(id) + key, buf, { httpMetadata: { contentType: mime } })

  if (!row.cover_file && isImageKey(key)) {
    await db.update(memos).set({ cover_file: key }).where(eq(memos.id, id))
  }

  return c.json({ ok: true, key })
})

// ── MCP server (Streamable HTTP, stateless) ───────────────────────────────────
// POST /mcp?t=TOKEN — protected by the auth middleware above like every other route.
// A fresh McpServer + transport per request: no sessions, JSON responses (no SSE).

const MCP_SNIPPET_MAX = 200
const MCP_TEXT_MAX = 20000

function parseTags(raw: unknown): string[] {
  try { const t = JSON.parse(String(raw ?? '[]')); return Array.isArray(t) ? t.map(String) : [] }
  catch { return [] }
}

function toolText(value: unknown, isError = false) {
  return {
    content: [{ type: 'text' as const, text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }],
    ...(isError ? { isError: true } : {}),
  }
}

function buildMcpServer(env: Bindings) {
  const server = new McpServer(
    { name: 'memo-app', version: '1.0.0' },
    { jsonSchemaValidator: new CfWorkerJsonSchemaValidator() },
  )

  server.registerTool('search_memos', {
    title: 'Search memos',
    description:
      "Full-text search across the user's personal memos (titles, descriptions, tags, note text, " +
      'file names and captions, and saved clips). Use this whenever the user asks to find, look up or ' +
      'recall something from their memos, and before add_to_memo when you do not already know the exact ' +
      'memo_id. Matches word prefixes; trashed memos are excluded. Returns up to `limit` hits, best match ' +
      'first, each with memo_id, title, tags, updated_at and a short text snippet around the match.',
    inputSchema: {
      query: z.string().trim().min(1).max(200)
        .describe('Words to search for, e.g. "tax receipts 2025". Punctuation is ignored.'),
      limit: z.number().int().min(1).max(25).optional()
        .describe('Maximum number of results (1–25). Defaults to 10.'),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async ({ query, limit }) => {
    const rows = await searchMemos(env, query, { limit: limit ?? 10, withSnippet: true })
    const hits = rows.map(r => ({
      memo_id: String(r.memo_id),
      title: String(r.title ?? ''),
      tags: parseTags(r.tags),
      updated_at: String(r.updated_at ?? ''),
      snippet: String(r.snippet ?? '').replace(/\s+/g, ' ').trim().slice(0, MCP_SNIPPET_MAX),
    }))
    if (!hits.length) return toolText(`No memos matched "${query}".`)
    return toolText(hits)
  })

  server.registerTool('add_to_memo', {
    title: 'Add text to a memo',
    description:
      "Appends a new plain-text clip to an existing memo in the user's memo app (it appears at the top of " +
      "the memo's Clips list). Use this when the user asks to save, add, append or capture text into a " +
      'specific memo. It does not create memos and does not edit existing text. memo_id must be the exact ' +
      'id returned by search_memos (format YYYYMMDD-XXXXXXX); if you are unsure which memo is meant, ' +
      'call search_memos first and confirm with the user. The clip title is taken from the first ' +
      'non-empty line of the text (max 60 chars).',
    inputSchema: {
      memo_id: z.string().trim().min(1).max(64)
        .describe('The memo_id from search_memos, e.g. "20260101-ABC1234".'),
      text: z.string().max(MCP_TEXT_MAX)
        .describe(`Plain text to add (max ${MCP_TEXT_MAX} characters). Line breaks are kept.`),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, async ({ memo_id, text }) => {
    if (!text.trim()) return toolText('text is empty; nothing was added.', true)
    const row = await findLiveMemo(env, memo_id)
    if (!row) {
      return toolText(
        `No memo found with memo_id "${memo_id}" (it may not exist or may be in the trash). ` +
        'Use search_memos to find the correct memo_id.', true)
    }
    const result = await addClip(env, row.id, 'text', text)
    if ('error' in result) return toolText('text is empty; nothing was added.', true)
    // MCP-only: unlike /quick-capture, make the new text searchable immediately and bump updated_at.
    await drizzle(env.MEMO_D1).update(memos).set({ updated_at: nowISO() }).where(eq(memos.id, row.id))
    await syncSearchText(env, row.id)
    return toolText({ ok: true, memo_id, title: result.title })
  })

  return server
}

// ── OAuth (MCP clients only) ──────────────────────────────────────────────────
// /mcp is OAuth-only: OAuthProvider checks the bearer token before mcpApiHandler runs, and answers
// 401 itself when there is none, so ?t= is not accepted there. Everything else (web app,
// Shortcuts) still goes to the Hono app above and its ?t= middleware.
// Sign-in: GET/POST /authorize asks for MEMO_AUTH_TOKEN. 5 wrong attempts from one IP lock that
// IP for 15 minutes (OAUTH_KV). Each grant stores a hash of MEMO_AUTH_TOKEN; rotating the secret
// makes every existing OAuth token stop working.

const MCP_SCOPE = 'mcp'
const OAUTH_SCOPES = [MCP_SCOPE, 'offline_access']
const AUTH_MAX_FAILS = 5
const AUTH_LOCK_SECONDS = 15 * 60

type GrantProps = { userId: string; tokenHash: string }

async function sha256Hex(s: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))
  return Array.from(new Uint8Array(buf), b => b.toString(16).padStart(2, '0')).join('')
}

// Constant-time comparison: hash both sides to equal length, then timingSafeEqual.
async function tokenMatches(input: string, expected: string): Promise<boolean> {
  if (!expected) return false
  const enc = new TextEncoder()
  const [a, b] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(input)),
    crypto.subtle.digest('SHA-256', enc.encode(expected)),
  ])
  // timingSafeEqual is a Workers extension; the DOM lib's SubtleCrypto type doesn't declare it.
  return (crypto.subtle as SubtleCrypto & { timingSafeEqual(a: ArrayBuffer, b: ArrayBuffer): boolean }).timingSafeEqual(a, b)
}

const escapeHtml = (v: string) => String(v).replace(/[&<>"']/g, ch => `&#${ch.charCodeAt(0)};`)

function authPage(title: string, body: string, status = 200, headers = new Headers()) {
  headers.set('Content-Type', 'text/html; charset=utf-8')
  headers.set('Cache-Control', 'no-store')
  headers.set('Referrer-Policy', 'no-referrer')
  headers.set('X-Content-Type-Options', 'nosniff')
  // No form-action here: Chrome applies it to the redirect after POST, which goes to the client.
  headers.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'")
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title>
<style>body{font:16px/1.5 -apple-system,system-ui,sans-serif;max-width:440px;margin:48px auto;padding:0 20px;color:#1f2937}
h1{font-size:20px}.box{border:1px solid #e5e7eb;border-radius:10px;padding:16px;margin:16px 0}
.warn{background:#fef3c7;border-color:#f59e0b}.err{background:#fee2e2;border-color:#ef4444}
input[type=password]{width:100%;box-sizing:border-box;padding:8px;font-size:16px;border:1px solid #d1d5db;border-radius:6px}
button{font-size:16px;padding:8px 16px;border-radius:6px;border:1px solid #d1d5db;background:#fff;cursor:pointer}
button.primary{background:#4f46e5;border-color:#4f46e5;color:#fff}</style></head><body>${body}</body></html>`
  return new Response(html, { status, headers })
}

async function renderConsent(oauth: OAuthHelpers, authReq: AuthRequest, error = '', status = 200) {
  const d = await oauth.describeConsent(authReq) // first: a failed lookup leaves nothing in KV
  const consent = await oauth.beginConsent(authReq) // headers bind the handle to this browser + forbid framing
  const name = escapeHtml(d.clientName)
  const origin = d.clientDomain
    ? `Published by <strong>${escapeHtml(d.clientDomain)}</strong>.`
    : 'This app registered itself; its name is not verified.'
  const body = `<h1>Allow ${name} to access your memos?</h1>
<div class="box"><p>${origin}</p>
<p>Access will be sent to <strong>${escapeHtml(d.redirectHost)}</strong>.</p>
<p>It will be able to <strong>search your memos</strong> and <strong>add text to them</strong>.</p></div>
${d.redirectIsLoopback ? '<div class="box warn"><strong>This sends access to an app on your computer.</strong> Continue only if you just started signing in from it.</div>' : ''}
${error ? `<div class="box err">${escapeHtml(error)}</div>` : ''}
<form method="post">
<input type="hidden" name="handle" value="${escapeHtml(consent.handle)}">
<p><label for="token">Memo app access token</label><br>
<input type="password" id="token" name="token" autocomplete="current-password"></p>
<p><button class="primary" name="decision" value="approve">Allow</button>
<button name="decision" value="deny">Deny</button></p></form>`
  return authPage(`Authorize ${d.clientName}`, body, status, consent.headers)
}

function authorizeError(err: unknown): Response {
  if (err instanceof AuthorizationError && err.redirectTo) return Response.redirect(err.redirectTo, 302)
  if (err instanceof AuthorizationError || err instanceof CimdFetchError) {
    const msg = err instanceof AuthorizationError
      ? err.description
      : 'This app could not be verified.'
    return authPage('Authorization failed', `<h1>Authorization failed</h1><div class="box err">${escapeHtml(msg)}</div>
<p>Go back to the app and start signing in again.</p>`, 400)
  }
  throw err // a bug or an outage: let it surface as a 500
}

const failKey = (ip: string) => `authfail:${ip}`

app.get('/authorize', async (c) => {
  try {
    const oauth = c.env.OAUTH_PROVIDER
    return await renderConsent(oauth, await oauth.parseAuthRequest(c.req.raw))
  } catch (err) { return authorizeError(err) }
})

// The form posts back to the same URL, so the OAuth query string is still on it.
app.post('/authorize', async (c) => {
  try {
    const oauth = c.env.OAUTH_PROVIDER
    const form = await c.req.formData()
    const handle = String(form.get('handle') || '')

    if (form.get('decision') !== 'approve') {
      const denied = await oauth.denyConsent(c.req.raw, handle) // headers include Location
      return new Response(null, { status: 302, headers: denied.headers })
    }

    const ip = c.req.header('CF-Connecting-IP') || 'local'
    const fails = Number(await c.env.OAUTH_KV.get(failKey(ip))) || 0
    if (fails >= AUTH_MAX_FAILS) {
      return authPage('Too many attempts', `<h1>Too many attempts</h1>
<div class="box err">Sign-in is locked for this network for 15 minutes after ${AUTH_MAX_FAILS} wrong tokens.</div>`, 429,
        new Headers({ 'Retry-After': String(AUTH_LOCK_SECONDS) }))
    }

    const token = String(form.get('token') || '')
    if (!(await tokenMatches(token, c.env.MEMO_AUTH_TOKEN))) {
      // KV is not atomic and is eventually consistent: the count is approximate, which is fine
      // for stopping guessing. Each failure restarts the 15-minute window.
      const now = fails + 1
      await c.env.OAUTH_KV.put(failKey(ip), String(now), { expirationTtl: AUTH_LOCK_SECONDS })
      if (now >= AUTH_MAX_FAILS) {
        return authPage('Too many attempts', `<h1>Too many attempts</h1>
<div class="box err">Sign-in is locked for this network for 15 minutes.</div>`, 429,
          new Headers({ 'Retry-After': String(AUTH_LOCK_SECONDS) }))
      }
      // Re-render with a fresh handle; the unused one expires on its own.
      const authReq = await oauth.parseAuthRequest(new Request(c.req.url, { method: 'GET', headers: c.req.raw.headers }))
      return await renderConsent(oauth, authReq, `Wrong token. ${AUTH_MAX_FAILS - now} attempt(s) left.`, 401)
    }

    if (fails) await c.env.OAUTH_KV.delete(failKey(ip))
    const approved = await oauth.approveConsent(c.req.raw, handle, { scope: [MCP_SCOPE] })
    const props: GrantProps = { userId: 'owner', tokenHash: await sha256Hex(c.env.MEMO_AUTH_TOKEN) }
    const { redirectTo } = await oauth.completeAuthorization({
      request: approved.request, // from storage, not from the form
      userId: 'owner',
      metadata: {},
      scope: approved.request.scope,
      props,
    })
    approved.headers.set('Location', redirectTo)
    return new Response(null, { status: 302, headers: approved.headers })
  } catch (err) { return authorizeError(err) }
})

// Runs only after OAuthProvider has validated the bearer token; ctx.props is the GrantProps above.
const mcpApiHandler = {
  async fetch(request: Request, env: Bindings, ctx: ExecutionContext): Promise<Response> {
    const props = (ctx as ExecutionContext & { props?: GrantProps }).props
    if (!props?.tokenHash || props.tokenHash !== await sha256Hex(env.MEMO_AUTH_TOKEN || '')) {
      // MEMO_AUTH_TOKEN was rotated since this grant was made: make the client sign in again.
      return new Response(JSON.stringify({ error: 'invalid_token', error_description: 'Grant revoked; sign in again.' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json', 'WWW-Authenticate': 'Bearer error="invalid_token"' },
      })
    }
    const server = buildMcpServer(env)
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined, // stateless
      enableJsonResponse: true,
    })
    await server.connect(transport)
    return transport.handleRequest(request)
  },
}

// resourceMetadata.resource must be an absolute URL that matches the origin the client used
// (http://localhost:8787 in dev, the workers.dev / custom domain in production), so one provider
// is built per origin. Cloudflare only routes this Worker's own hostnames to it.
const providers = new Map<string, OAuthProvider<Bindings>>()
function providerFor(origin: string): OAuthProvider<Bindings> {
  let p = providers.get(origin)
  if (!p) {
    p = new OAuthProvider<Bindings>({
      apiRoute: '/mcp',
      apiHandler: mcpApiHandler,
      defaultHandler: app as unknown as ExportedHandler<Bindings>,
      authorizeEndpoint: '/authorize',
      tokenEndpoint: '/oauth/token',
      clientRegistrationEndpoint: '/oauth/register', // DCR
      clientIdMetadataDocumentEnabled: true,           // CIMD (needs global_fetch_strictly_public)
      scopesSupported: OAUTH_SCOPES,
      requiredScopes: [MCP_SCOPE],
      resourceMetadata: { resource: `${origin}/mcp`, resource_name: 'Memo app' },
      accessTokenTTL: 60 * 60,            // 1 hour
      refreshTokenTTL: 30 * 24 * 60 * 60, // 30 days
    })
    providers.set(origin, p)
  }
  return p
}

export default {
  fetch(request: Request, env: Bindings, ctx: ExecutionContext) {
    // Shallow-copy env: the provider caches its helpers on env.OAUTH_PROVIDER only if unset,
    // and they are tied to one origin's provider.
    return providerFor(new URL(request.url).origin).fetch(request, { ...env }, ctx)
  },
}
