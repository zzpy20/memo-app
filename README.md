Language: **English** | [简体中文](README.zh-CN.md)

# Memo App

A personal memo and note-taking app with file attachments, rich text, clips, and full-text search. Built entirely on Cloudflare — SvelteKit + Workers + D1 (SQLite) + R2 (object storage) + Pages.

Live at: `https://memo.1000600.xyz`

---

## Architecture

| Layer | Technology |
|---|---|
| Frontend | SvelteKit 2 + Svelte 5 (runes), hosted on Cloudflare Pages |
| Backend | Cloudflare Worker, TypeScript + [Hono](https://hono.dev) 4 (`worker.ts`) |
| ORM | [Drizzle ORM](https://orm.drizzle.team) for D1 CRUD; raw SQL only where Drizzle can't help (FTS5 virtual table, `settings` upsert) |
| Database | Cloudflare D1 (SQLite + FTS5) |
| File storage | Cloudflare R2 |
| MCP server | `@modelcontextprotocol/sdk` (stateless Streamable HTTP) at `/mcp`, protected by OAuth 2.1 via `@cloudflare/workers-oauth-provider`; grants and tokens live in Workers KV (`OAUTH_KV`) |

The frontend talks directly to the Worker API (`https://memo-worker.ausz.workers.dev`), authenticated on every request via a `?t=` query token. The MCP endpoint is the exception: it accepts OAuth bearer tokens only (see [MCP connector for Claude](#mcp-connector-for-claude)). The Worker and the frontend are deployed **independently** — see [Deployment](#deployment).

---

## Features

### Home page
- **Grid and list view** toggle, persisted across sessions
- **Tag filter bar** with per-tag counts — tags are case-insensitive (stored lowercase)
- **Full-text search** across titles, descriptions, notes, tags, UID, file names, captions, and clip content (FTS5)
- **Timeline scrubber** on the right edge (grid view) — drag to jump by date
- **Sort**: Newest / Oldest / Recently updated; pinned memos always sort first
- **Duplicate memo** — copies all metadata and files to a new memo
- **Trash bin** — soft delete, restore, permanent delete (purges R2 objects too), empty trash
- **Storage usage indicator** — total R2 usage vs. a display-only 10 GB label (not an enforced limit)
- **⟳ Reindex** — rebuilds the FTS5 search index after a schema change
- **iOS Shortcuts Setup** — a built-in guide with your Worker URL, token, and memo IDs for wiring up the Shortcuts app (see [iOS Shortcuts quick-capture](#ios-shortcuts-quick-capture))

### Memo detail page — Notes
Rich-text note editor (`contenteditable`, `document.execCommand`-driven), autosaves 2s after typing stops or on blur (⌘S also saves explicitly). Toolbar:
- Text style (Heading / Subheading / Body), Bold, Italic, Underline, Strikethrough
- Font size +/−, text colour picker, highlight colour (4 presets + remove)
- **Menlo monospace font** dropdown (11px / 12px / Default) — wraps the current selection in Menlo, useful when pasted terminal/code text arrives without its original formatting
- Bullet/numbered lists, page break, indent/outdent, checkbox tasks, Clear
- Pasted images are inlined as base64 `data:` images directly in the note

### Memo detail page — Clips
A lightweight capture panel, separate from the main note, stored in R2 as its own `_snippets` JSON array. Click **📋 Clip**, paste content, give it a title:
- **Auto-saves** 1200ms after you stop typing/pasting, or immediately on blur or image paste — no need to remember to click Save
- **Save clip** still exists as an explicit "flush and close" action; **Cancel** discards the in-progress draft
- Accepts pasted images (inlined as base64, same as Notes)
- Has its own **Menlo monospace font** toolbar (11px / 12px / Default)
- Renders as a list of collapsible cards with expand/collapse-all, inline rename, delete, and "copy as plain text"
- **Export clips as .md** — downloads every clip as an individual Markdown file in a `.zip`
- Can also be created remotely via the [iOS Shortcuts quick-capture](#ios-shortcuts-quick-capture) endpoint

> **Note on paste fidelity**: neither Notes nor Clips ever sanitize pasted content — whatever HTML the OS clipboard provides is kept as-is. Whether fonts/colours/tables survive a paste depends entirely on the source app (e.g. Warp renders AI output as real HTML and preserves everything; Terminal.app and Claude Code sessions in most terminals only put plain text on the clipboard). The Menlo font tool above is a manual fallback for when a paste arrives unstyled.

### Memo detail page — Files
- Drag-and-drop, click-to-browse, or **upload folder** (bulk `webkitdirectory` upload)
- Virtual folders (key prefixes) — create, rename, remove; drag files between folders
- Grid/list view, sortable by name/type/date/size
- **Lightbox** for images/video/audio/PDF with keyboard navigation
- Per-file **captions and tags** (feed into full-text search)
- Soft-delete per file (trash → restore or permanent delete)
- **Multi-select bulk actions**: tag, move, delete, download (as a zip)
- Upload progress bar with cancel; **100 MB per-file limit**, enforced both client- and server-side (Cloudflare Free plan R2 cap)

### Memo detail page — Memo Info & other tools
- UID, tags (autocomplete from all existing tags), links (label + URL), created date, cover image selector — all autosaved
- **Cover image** auto-set from the first uploaded image if none is set
- **QR label** — printable label with a QR code (via `api.qrserver.com`), memo ID, and UID
- **Export note as standalone HTML** — a self-contained, styled HTML document with title/description/links/clips/files
- **Email note to myself** — sends the note via [Resend](https://resend.com), with the full HTML export attached
- **Add to Google Calendar** — deep-links to `calendar.google.com` with the memo's title/note prefilled; supports separate "Call" and "SMS" calendar IDs, remembered via the `settings` table

### Share page
Public, unauthenticated read-only view at `/share?token={share_token}` (generate/revoke the link from the memo detail page). Shows cover, title/description/tags, the note, clips (read-only, collapsible), and files (with its own lightbox and download links).

### About page
A one-page reminder of what the app is, how it runs and what to do when it doesn't, at `/_about/` (`static/_about/index.html`, copied as-is into the Pages build, so it deploys with the frontend). It asks the Worker's `?check=1` whether it is answering and, with this browser's saved token, whether that still works. Linked from the ⓘ in the home page header and from the home portal. Public, so nothing secret in it.

### Dark mode
Toggled via a floating button, persisted in `localStorage`. Fully CSS-custom-property driven.

### iOS Shortcuts quick-capture
Two auth-gated Worker endpoints let a Shortcuts.app automation push content straight into a memo:
- `POST /quick-capture` — JSON body, `type: "text"` creates a new clip, `type: "image"|"file"` uploads a base64-encoded file
- `POST /quick-capture-file` — raw binary body upload (no base64 overhead), for the iOS Share Sheet

### MCP connector for Claude
The Worker is also a remote [MCP](https://modelcontextprotocol.io) server, so Claude can search your memos and add text to them.

- **Endpoint**: `https://memo-worker.ausz.workers.dev/mcp` (Streamable HTTP, stateless)
- **Tools**:
  - `search_memos` — full-text search (the same FTS5 index as `GET /search`). Input: `query`, optional `limit` (default 10, max 25). Returns `memo_id`, `title`, `tags`, `updated_at` and a short snippet (≤ 200 chars) for each hit.
  - `add_to_memo` — appends a plain-text clip to an existing memo (same code path as `POST /quick-capture` with `type: "text"`). Input: `memo_id` (e.g. `20260101-ABC1234`), `text` (≤ 20,000 chars). Returns `ok`, `memo_id` and the clip title. Unlike quick-capture it also bumps `updated_at` and re-indexes the memo, so the new text is searchable straight away. An unknown or trashed `memo_id` gives a tool error.
- **Auth: OAuth only.** `/mcp` does not accept `?t=`. Claude registers itself (Dynamic Client Registration or a Client ID Metadata Document), then opens a sign-in page at `/authorize`. That page shows which app is asking and where access will be sent, and asks for your `MEMO_AUTH_TOKEN`. Click **Allow** to finish.
  - Access tokens last 1 hour and refresh tokens 30 days.
  - 5 wrong tokens from one IP lock sign-in for that IP for 15 minutes.
  - Changing `MEMO_AUTH_TOKEN` signs out every OAuth client; they must sign in again with the new token.

**Adding it in Claude** (claude.ai or the desktop app):
1. In Claude's settings, find **Connectors** (or **Plugins**, depending on the app) and choose **Add custom connector** at the bottom.
2. Give it a name (e.g. *Memo*) and set the URL to `https://memo-worker.ausz.workers.dev/mcp`. Leave any OAuth client ID / secret fields empty.
3. Click **Connect**. A sign-in page from the Worker opens: paste your `MEMO_AUTH_TOKEN` and click **Allow**.
4. In a chat, enable the connector and ask, e.g. *"search my memos for tax receipts"* or *"add this to memo 20260101-ABC1234"*.

---

## Data Model

### D1 — `memos` table (current runtime shape, `src/db/schema.ts`)

| Column | Type | Notes |
|---|---|---|
| `id` | TEXT PK | UUID |
| `memo_id` | TEXT UNIQUE | `YYYYMMDD-XXXXXXX` format |
| `uid` | TEXT | Optional human identifier e.g. `STOR-001` |
| `title` | TEXT | |
| `description` | TEXT | |
| `cover_file` | TEXT | R2 key relative to memo prefix |
| `tags` | TEXT | JSON array, lowercase |
| `pinned` | INTEGER | 0 or 1 |
| `links` | TEXT | JSON array of `{label, url}` |
| `search_text` | TEXT | Denormalised FTS blob |
| `share_token` | TEXT | Nullable — set when a public share link is generated |
| `deleted_at` | TEXT | Soft delete — NULL when active |
| `created_at` | TEXT | ISO 8601 |
| `updated_at` | TEXT | ISO 8601 |

### D1 — `settings` table

| Column | Type | Notes |
|---|---|---|
| `key` | TEXT PK | e.g. `gcal_call_id`, `gcal_sms_id` |
| `value` | TEXT | |

Plus a `memos_fts` FTS5 virtual table with sync triggers, managed via raw SQL (see `schema.sql` and `POST /search/rebuild`) — Drizzle doesn't support virtual tables, so this part is hand-written and lives outside the `drizzle/` migrations.

`schema.sql` is a complete, from-scratch bootstrap script (drops and recreates everything) kept in sync with `src/db/schema.ts` by hand; `drizzle/` holds the incremental migration history for anyone using `drizzle-kit migrate` instead. Both currently describe the same end state — if you add a column to `schema.ts`, update both.

### R2 — keys per memo (prefix `memo-{uuid}/`)

| Key | Content |
|---|---|
| `filename` or `folder/filename` | Uploaded file |
| `_note` | Rich-text HTML note |
| `_meta` | JSON: `{ files: {key: {caption, tags}}, folders: [], trash: [...] }` |
| `_snippets` | JSON array of clips: `[{id, title, content, created_at}]` |
| `_trash/filename` | Soft-deleted files |

### KV — `OAUTH_KV`

Managed by `@cloudflare/workers-oauth-provider`: registered OAuth clients, grants, and access/refresh tokens (stored as hashes; grant props encrypted). The Worker also stores `authfail:{ip}` counters here for the sign-in lockout (15-minute TTL).

---

## Deployment

This app has **two independently deployed parts** — don't conflate them.

### Frontend (Cloudflare Pages)

Push to `main` — GitHub Actions (`.github/workflows/deploy-pages.yml`) automatically builds and deploys.

- Triggers on changes to `src/**`, `static/**`, `svelte.config.js`, `vite.config.ts`, `package.json`, `package-lock.json`
- Runs `npm ci && npm run build`, then `wrangler pages deploy .svelte-kit/cloudflare --project-name=memo-frontend`

Required GitHub secrets:

| Secret | Value |
|---|---|
| `CLOUDFLARE_API_TOKEN` | API token with Cloudflare Pages edit permission |
| `CLOUDFLARE_ACCOUNT_ID` | Your Cloudflare account ID |

### Worker

There is **no CI workflow for the Worker** — deploy it manually:

```sh
sh deploy.sh
```

This bundles `worker.ts` with esbuild (with `--external:cloudflare:*`, because the OAuth provider imports `cloudflare:workers`, which the Workers runtime supplies), copies the bundle plus `wrangler.toml` into a temp directory, and runs `wrangler deploy` from there. It deploys whatever is in your working tree, whichever branch is checked out — deploy from `main` so production matches it.

`wrangler.toml` holds the D1, R2 and KV bindings and the `global_fetch_strictly_public` compatibility flag (required for OAuth Client ID Metadata Document lookups). It contains no secrets.

> **Never run `wrangler deploy` directly from the repo root.** `wrangler.jsonc` (auto-generated by `@sveltejs/adapter-cloudflare` for the Pages build) has no D1/R2 bindings — if wrangler picks it up instead of `wrangler.toml`, it deploys a broken worker with no database access. `deploy.sh` exists specifically to avoid this.

### Database schema

Apply to D1 once on initial setup:

```sh
wrangler d1 execute memo-db --file=schema.sql
```

This creates both tables (`memos`, `settings`) and the FTS5 index/triggers in one shot.

After deploying a worker with schema changes, click **⟳ Reindex** on the home page to rebuild the FTS5 search index.

### OAuth KV namespace

The MCP connector's OAuth storage needs a KV namespace bound as `OAUTH_KV`. Create it once:

```sh
wrangler kv namespace create OAUTH_KV -c wrangler.toml
```

and put the printed `id` into the `[[kv_namespaces]]` block in `wrangler.toml` (the id is not a secret).

### Secrets

Set these as Worker secrets (**Workers & Pages → memo-worker → Settings → Variables and Secrets**, or `wrangler secret put <NAME> -c wrangler.toml`). Values never go in the repo.

| Secret | Used for |
|---|---|
| `MEMO_AUTH_TOKEN` | The `?t=` token for the web app and Shortcuts, and the token you type on the MCP sign-in page |
| `RESEND_API_KEY` | Sending "Email note to myself" via Resend |
| `RESEND_FROM` | Sender address for those emails |
| `OWNER_EMAIL` | Recipient address for those emails |

For local development, put `MEMO_AUTH_TOKEN=…` in `.dev.vars` (gitignored) and run the Worker with `npx wrangler dev -c wrangler.toml worker.ts`. Pass `-c wrangler.toml` explicitly so wrangler doesn't pick up `wrangler.jsonc`.

---

## Testing

Two independent suites, matching the two independently-deployed halves of the app:

```sh
npm test        # worker — Vitest + @cloudflare/vitest-pool-workers, runs against real D1/R2
                 # bindings inside the actual workerd runtime via Miniflare. Fully local,
                 # never touches production.
npm run test:e2e   # frontend — Playwright, drives a real Chromium browser against a
                    # production build (npm run build && preview). All requests to the
                    # Worker are intercepted and mocked (see test-e2e/helpers.ts), so this
                    # never touches production either.
```

Both are smoke-level coverage (auth, core CRUD, the two editors' autosave behaviour), not exhaustive — there's no coverage of file uploads/lightbox/share pages/email/calendar/iOS quick-capture yet.

The Worker suite also covers the MCP tools and the full OAuth flow (client registration, consent with PKCE, lockout, token rotation).

To try the MCP server by hand, run the Worker locally and point the [MCP Inspector](https://github.com/modelcontextprotocol/inspector) (`npx @modelcontextprotocol/inspector`) at `http://localhost:8787/mcp` with transport **Streamable HTTP**. Use Chrome or Firefox for the sign-in step: Safari doesn't keep the `Secure` consent cookie on plain `http://localhost`, so sign-in fails there with "not started in this browser" (on the deployed `https` Worker, Safari works).

---

## Auth

A single shared passphrase protects all routes except `/share/*` and the OAuth/MCP routes (`/mcp`, `/authorize`, `/oauth/*`, `/.well-known/*`). Set it as a Worker secret in the Cloudflare dashboard:

**Workers & Pages → memo-worker → Settings → Variables and Secrets → `MEMO_AUTH_TOKEN`**

The token is appended as `?t={token}` on every API request and stored in `localStorage` on the frontend. A `401` response anywhere clears the stored token and re-prompts.

Email (`OWNER_EMAIL`, `RESEND_API_KEY`, `RESEND_FROM`) is configured the same way — as Worker secrets, not through any settings UI. There is no dedicated Settings page; the `settings` D1 table is currently only used for the two Google Calendar IDs.

The MCP endpoint uses OAuth instead of `?t=`: `/mcp` needs a bearer token issued after you sign in on `/authorize` with the same `MEMO_AUTH_TOKEN`. `/authorize` is exempt from the `?t=` check because it checks the token itself. See [MCP connector for Claude](#mcp-connector-for-claude).

---

## Cloudflare Resources

| Resource | Name | ID |
|---|---|---|
| Worker | `memo-worker` | — |
| Worker URL | `memo-worker.ausz.workers.dev` | — |
| Pages project | `memo-frontend` | — |
| D1 database | `memo-db` | `2554e206-c3d9-45a9-a5b6-96e06e428e1d` |
| R2 bucket | `memo-files` | — |
| KV namespace | `OAUTH_KV` | `5c5ead175469439b8b842a4e89e9b63d` |

---

## Known gaps

- The 10 GB storage figure shown on the home page is a display label, not an enforced quota.
