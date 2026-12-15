/**
 * All-in-one Cloudflare Worker deployment of ArtifactKit:
 * artifact serving (`/v/:id?t=`, `/s/:token`), an MCP Streamable HTTP
 * endpoint (`/mcp`) and a blob file store (`/_blob/:id`) backed by the
 * same KV namespace.
 *
 *   wrangler kv namespace create ARTIFACTS     # put the id in wrangler.jsonc
 *   wrangler secret put VIEW_SECRET            # >= 16 characters
 *   wrangler secret put ARTIFACTKIT_TOKENS     # "tok_lei=lei" - MCP bearer tokens
 *   wrangler deploy
 *
 * MCP clients connect with `Authorization: Bearer <token>` to POST /mcp.
 * The serve routes stay public: a share link is itself the capability.
 * Blobs: GET /_blob/<id> is public (pages reference their own assets);
 * PUT/DELETE /_blob/<id> need the bearer token. Files up to 20 MiB;
 * MCP `artifact_blob_put` carries base64 up to ~2 MB, larger files go
 * through the REST PUT.
 */

import { createKvAdapter, type KVNamespaceLike } from '../src/adapters/cloudflare/kv.ts';
import { webCryptoSigner, webIds } from '../src/adapters/runtime/web.ts';
import { createApp } from '../src/http/app.ts';
import { createApiHandler } from '../src/http/api.ts';
import { createArtifactTools, type ArtifactTools, type ToolSpec, type ToolResult } from '../src/mcp/tools.ts';
import { authFromEnv, type AuthContext, type AuthPolicy } from '../src/mcp/auth.ts';
import { createEventService } from '../src/application/events.ts';
import { createWebhookService } from '../src/application/webhooks.ts';
import { createInProcessSender } from '../src/adapters/webhook/in-process.ts';
import { createInterest, memoryInterest } from '../src/interest/index.ts';
import { docStoreOverState } from '../src/adapters/docstore/over-state.ts';
import { createKvEventLog, createKvSubscriptionStore, createKvVerificationStore, createKvInviteStore, createKvAccessRequestStore, createKvAccessSettingsStore } from './erli-kv-services.ts';
import { createResendSender } from './erli-resend-sender.ts';
import { createResendEngagementSource } from './erli-resend-engagement.ts';
import type { Deps } from '../src/application/artifacts.ts';

export interface Env {
  readonly ARTIFACTS: KVNamespaceLike;
  readonly VIEW_SECRET: string;
  readonly ARTIFACTS_HOST?: string;
  readonly ARTIFACTKIT_AUTH?: string;
  readonly ARTIFACTKIT_TOKENS?: string;
  readonly RESEND_API_KEY?: string;
  readonly RESEND_FROM?: string;
  readonly RESEND_WEBHOOK_SECRET?: string;
  readonly BLOBS?: R2BucketLike;
}

const PROTOCOL_VERSION = '2025-06-18';

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: number | string | null;
  method: string;
  params?: Record<string, unknown>;
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers },
  });
}

// ---------------------------------------------------------------------------
// Blob store: KV keys under `blob/<id>`, value = ArrayBuffer, metadata =
// { contentType, size }. The real KVNamespace supports binary values and
// metadata; the fake used by tests only needs the artifact adapter's slice.
// ---------------------------------------------------------------------------

/**
 * Blob storage on an R2 bucket binding (BLOBS). R2 gives native content-type via
 * httpMetadata, no 25 MiB KV ceiling, and its own dashboard for browsing. Object key
 * is the blob id itself; the bucket is dedicated, so no prefix.
 */
interface R2BucketLike {
  get(key: string, options?: { type?: 'arrayBuffer' }): Promise<{
    body: ArrayBuffer;
    httpMetadata?: { contentType?: string };
    size: number;
  } | null>;
  put(key: string, value: ArrayBuffer, options?: { httpMetadata?: { contentType?: string } }): Promise<unknown>;
  delete(key: string): Promise<void>;
  list(options?: { prefix?: string; cursor?: string; include?: string[] }): Promise<{
    objects: { key: string; size: number; httpMetadata?: { contentType?: string } }[];
    truncated: boolean;
    cursor?: string;
  }>;
}

const blobStoreOf = (env: Env): R2BucketLike => {
  if (!env.BLOBS) throw new Error('R2 bucket binding BLOBS is missing: add an r2_buckets entry to wrangler.erli.jsonc');
  return env.BLOBS;
};

const MAX_BLOB_BYTES = 20 * 1024 * 1024;
const MAX_MCP_BLOB_BYTES = 2 * 1024 * 1024;
const blobIdOk = (id: string) => /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(id);

const BLOB_TOOLS: readonly ToolSpec[] = [
  {
    name: 'artifact_blob_put',
    title: 'Upload a file asset',
    description:
      'Store a binary asset (image, PDF, font, ...) served publicly at /_blob/<id>. Pass base64; keep it under 2 MB here - larger files go through PUT /_blob/<id> with the bearer token. Reference assets from artifact pages as <img src="/_blob/<id>">.',
    inputSchema: {
      type: 'object',
      required: ['id', 'dataBase64'],
      properties: {
        id: { type: 'string', pattern: '^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$', description: 'Asset id, e.g. comfy-001.webp' },
        dataBase64: { type: 'string', description: 'Base64-encoded file contents' },
        contentType: { type: 'string', description: 'MIME type, default application/octet-stream' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'artifact_blob_list',
    title: 'List file assets',
    description: 'List stored blob assets with sizes and content types.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'artifact_blob_delete',
    title: 'Delete a file asset',
    description: 'Delete a blob asset. Pages referencing it will show broken images.',
    inputSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } }, additionalProperties: false },
  },
];

function okResult(payload: unknown): ToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] };
}

async function blobToolCall(
  env: Env,
  name: string,
  args: Record<string, unknown>,
  auth: AuthPolicy,
  context: AuthContext,
): Promise<ToolResult> {
  const kv = blobStoreOf(env);
  switch (name) {
    case 'artifact_blob_put': {
      await auth.authenticate(context);
      const id = typeof args.id === 'string' ? args.id : '';
      if (!blobIdOk(id)) throw new Error(`invalid blob id "${id}": use letters, digits, dot, dash, underscore (<=128 chars)`);
      const dataBase64 = typeof args.dataBase64 === 'string' ? args.dataBase64 : '';
      const buf = Uint8Array.from(atob(dataBase64), (c) => c.charCodeAt(0));
      if (buf.byteLength > MAX_MCP_BLOB_BYTES) {
        throw new Error(`asset is ${buf.byteLength} bytes; MCP path caps at ${MAX_MCP_BLOB_BYTES} - use PUT /_blob/${id} with the bearer token`);
      }
      const contentType = typeof args.contentType === 'string' && args.contentType ? args.contentType : 'application/octet-stream';
      await kv.put(id, buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength), { httpMetadata: { contentType } });
      return okResult({ id, url: `/_blob/${id}`, bytes: buf.byteLength, contentType });
    }
    case 'artifact_blob_list': {
      await auth.authenticate(context);
      const page = await kv.list({ include: ['httpMetadata'] });
      const items = page.objects.map((o) => ({
        id: o.key,
        contentType: o.httpMetadata?.contentType ?? 'application/octet-stream',
        bytes: o.size,
      }));
      return okResult({ count: items.length, items });
    }
    case 'artifact_blob_delete': {
      await auth.authenticate(context);
      const id = typeof args.id === 'string' ? args.id : '';
      if (!blobIdOk(id)) throw new Error(`invalid blob id "${id}"`);
      await kv.delete(id);
      return okResult({ deleted: id });
    }
    default:
      throw new Error(`unknown blob tool: ${name}`);
  }
}

async function requireBearer(env: Env, request: Request): Promise<Response | null> {
  try {
    const auth = authFromEnv({ ARTIFACTKIT_AUTH: env.ARTIFACTKIT_AUTH, ARTIFACTKIT_TOKENS: env.ARTIFACTKIT_TOKENS });
    const authorization = request.headers.get('authorization');
    await auth.authenticate(authorization === null ? {} : { authorization });
    return null;
  } catch (error) {
    return json({ error: 'forbidden', message: error instanceof Error ? error.message : 'a bearer token is required' }, 403);
  }
}

/** Security headers every blob read is served under, mirroring src/http/blob.ts. */
const BLOB_SECURITY: Record<string, string> = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'content-security-policy': "default-src 'none'; sandbox",
  'cross-origin-resource-policy': 'cross-origin',
  'access-control-allow-origin': '*',
};

const BLOB_DOCUMENT_DESTINATIONS = new Set(['document', 'iframe', 'frame', 'embed', 'object']);

/** One bare 404 for every failed blob read, so nothing about the store can be probed. */
function blobNotFound(): Response {
  return new Response('Not found\n', {
    status: 404,
    headers: { ...BLOB_SECURITY, 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'private, no-store' },
  });
}

/** `bytes=a-b`, `bytes=a-`, `bytes=-n` against a known size; null when absent, 'bad' when unsatisfiable. */
function parseBlobRange(header: string | null, size: number): { start: number; end: number } | null | 'bad' {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (m[1] === '' && m[2] === '')) return null;
  if (m[1] === '') {
    const n = Number(m[2]);
    return n === 0 ? 'bad' : { start: Math.max(0, size - n), end: size - 1 };
  }
  const start = Number(m[1]);
  const end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  return start >= size || start > end ? 'bad' : { start, end };
}

async function handleBlob(request: Request, env: Env, id: string): Promise<Response> {
  if (!blobIdOk(id)) return blobNotFound();
  const kv = blobStoreOf(env);
  const method = request.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD') {
    const obj = await kv.get(id, { type: 'arrayBuffer' });
    if (!obj) return blobNotFound();
    const bytes = new Uint8Array(obj.body);
    const contentType = obj.httpMetadata?.contentType ?? 'application/octet-stream';

    // SVG is for images only: a navigation-shaped request is refused outright.
    if (contentType === 'image/svg+xml') {
      const dest = request.headers.get('sec-fetch-dest');
      if ((dest && BLOB_DOCUMENT_DESTINATIONS.has(dest)) || request.headers.get('sec-fetch-mode') === 'navigate') return blobNotFound();
    }

    const etag = `"${id}"`;
    const disposition =
      contentType === 'image/svg+xml' || contentType.startsWith('image/') || contentType.startsWith('video/') || contentType.startsWith('font/')
        ? 'inline'
        : 'attachment';
    const headers: Record<string, string> = {
      ...BLOB_SECURITY,
      'content-type': contentType,
      etag,
      'cache-control': 'public, max-age=3600',
      'accept-ranges': 'bytes',
      'content-disposition': disposition,
    };
    if (request.headers.get('if-none-match') === etag) return new Response(null, { status: 304, headers });

    const range = parseBlobRange(request.headers.get('range'), bytes.byteLength);
    if (range === 'bad') {
      return new Response(null, { status: 416, headers: { ...headers, 'content-range': `bytes */${bytes.byteLength}` } });
    }
    if (method === 'HEAD') return new Response(null, { status: 200, headers: { ...headers, 'content-length': String(bytes.byteLength) } });

    if (range) {
      const part = bytes.slice(range.start, range.end + 1);
      return new Response(part, {
        status: 206,
        headers: { ...headers, 'content-range': `bytes ${range.start}-${range.end}/${bytes.byteLength}`, 'content-length': String(part.byteLength) },
      });
    }
    return new Response(bytes, { status: 200, headers: { ...headers, 'content-length': String(bytes.byteLength) } });
  }
  if (request.method === 'PUT') {
    const denied = await requireBearer(env, request);
    if (denied) return denied;
    const buf = await request.arrayBuffer();
    if (buf.byteLength > MAX_BLOB_BYTES) {
      return json({ error: `too large: ${buf.byteLength} bytes, cap is ${MAX_BLOB_BYTES}` }, 413);
    }
    const rawType = request.headers.get('content-type')?.split(';')[0]?.trim();
    const contentType = rawType || request.headers.get('x-content-type') || 'application/octet-stream';
    await kv.put(id, buf, { httpMetadata: { contentType } });
    return json({ ok: true, id, url: `/_blob/${id}`, bytes: buf.byteLength, contentType });
  }
  if (request.method === 'DELETE') {
    const denied = await requireBearer(env, request);
    if (denied) return denied;
    await kv.delete(id);
    return json({ ok: true, deleted: id });
  }
  return json({ error: 'method not allowed' }, 405, { allow: 'GET, PUT, DELETE' });
}

/** GET /_blob (exact): the file index for the browser page. Bearer-protected. */
async function handleBlobList(request: Request, env: Env): Promise<Response> {
  const denied = await requireBearer(env, request);
  if (denied) return denied;
  const kv = blobStoreOf(env);
  const files: { id: string; url: string; contentType: string; bytes: number }[] = [];
  let cursor: string | undefined;
  for (let guard = 0; guard < 100; guard += 1) {
    const page = await kv.list(cursor ? { cursor, include: ['httpMetadata'] } : { include: ['httpMetadata'] });
    for (const obj of page.objects) {
      files.push({ id: obj.key, url: `/_blob/${obj.key}`, contentType: obj.httpMetadata?.contentType ?? 'application/octet-stream', bytes: obj.size });
    }
    if (!page.truncated) break;
    cursor = page.cursor;
  }
  files.sort((a, b) => a.id.localeCompare(b.id));
  return json({ files, count: files.length });
}

/** GET /files?token=<bearer>: a minimal file browser over the blob store. */
export function renderFilesPage(origin: string, token: string): Response {
  const page = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Erli Artifacts · files</title>
<style>
:root{color-scheme:dark}
*{box-sizing:border-box}
body{margin:0;background:#0e0e11;color:#e8e8ed;font:14px/1.5 -apple-system,system-ui,sans-serif;padding:2rem}
header{display:flex;align-items:baseline;gap:.75rem;margin-bottom:1.5rem}
h1{font-size:1.05rem;margin:0;font-weight:600}
header small{color:#6e6e78}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(210px,1fr));gap:14px}
.card{background:#17171b;border:1px solid #26262c;border-radius:12px;overflow:hidden;display:flex;flex-direction:column}
.preview{height:150px;display:grid;place-items:center;background:#101014;position:relative}
.preview img{max-width:100%;max-height:100%;object-fit:contain}
.preview .icon{font-size:2.2rem;opacity:.55}
.meta{padding:10px 12px;display:flex;flex-direction:column;gap:6px}
.name{font-weight:600;font-size:13px;word-break:break-all}
.sub{color:#8a8a94;font-size:11.5px}
.actions{display:flex;gap:8px;margin-top:2px}
button{background:#26262c;color:#e8e8ed;border:0;border-radius:7px;padding:5px 10px;font-size:12px;cursor:pointer}
button:hover{background:#33333a}
button.del:hover{background:#5c2b2b}
.empty{color:#6e6e78;padding:3rem 0;text-align:center}
.empty code{background:#26262c;padding:2px 7px;border-radius:5px;font-size:12px}
#toast{position:fixed;bottom:18px;left:50%;transform:translateX(-50%);background:#26262c;border-radius:8px;padding:8px 16px;opacity:0;transition:opacity .2s;pointer-events:none}
#toast.show{opacity:1}
</style></head><body>
<header><h1>Files</h1><small id="count">loading…</small></header>
<div class="grid" id="grid"></div><div class="empty" id="empty" hidden>No files yet. Upload with <code>PUT /_blob/&lt;name&gt;</code> or the MCP <code>artifact_blob_put</code> tool.</div>
<div id="toast"></div>
<script>
const TOKEN = ${JSON.stringify(token)};
const ORIGIN = ${JSON.stringify(origin)};
const escape = (s) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const bytesLabel = (b) => b < 1024 ? b + ' B' : b < 1048576 ? (b / 1024).toFixed(1) + ' KB' : (b / 1048576).toFixed(1) + ' MB';
const isImage = (t) => t.startsWith('image/');
const isMedia = (t) => t.startsWith('audio/') || t.startsWith('video/') || t === 'application/pdf';
const toast = (msg) => { const t = document.getElementById('toast'); t.textContent = msg; t.classList.add('show'); setTimeout(() => t.classList.remove('show'), 1600); };
async function load() {
  const res = await fetch(ORIGIN + '/_blob', { headers: { authorization: 'Bearer ' + TOKEN } });
  const data = await res.json();
  const grid = document.getElementById('grid');
  const files = data.files || [];
  document.getElementById('count').textContent = files.length + ' file' + (files.length === 1 ? '' : 's');
  document.getElementById('empty').hidden = files.length > 0;
  grid.innerHTML = files.map((f) => {
    const previewHtml = isImage(f.contentType)
      ? '<img loading="lazy" src="' + escape(f.url) + '" alt="">'
      : '<span class="icon">' + (f.contentType.startsWith('audio/') ? '♪' : f.contentType.startsWith('video/') ? '▶' : f.contentType === 'application/pdf' ? 'PDF' : '◈') + '</span>';
    return '<div class="card" data-id="' + escape(f.id) + '">' +
      '<div class="preview">' + previewHtml + '</div>' +
      '<div class="meta"><span class="name">' + escape(f.id) + '</span>' +
      '<span class="sub">' + escape(f.contentType) + ' · ' + bytesLabel(f.bytes) + '</span>' +
      '<div class="actions"><button onclick="copyUrl(this)" data-url="' + escape(ORIGIN + f.url) + '">Copy link</button>' +
      (isImage(f.contentType) || isMedia(f.contentType) ? '<button onclick="window.open(\'' + escape(f.url) + '\',\'_blank\')">Open</button>' : '') +
      '<button class="del" onclick="del(this)" data-id="' + escape(f.id) + '">Delete</button></div></div></div>';
  }).join('');
}
async function copyUrl(btn) { try { await navigator.clipboard.writeText(btn.dataset.url); toast('Link copied'); } catch { toast(btn.dataset.url); } }
async function del(btn) {
  if (!confirm('Delete ' + btn.dataset.id + '?')) return;
  const res = await fetch(ORIGIN + '/_blob/' + encodeURIComponent(btn.dataset.id), { method: 'DELETE', headers: { authorization: 'Bearer ' + TOKEN } });
  if (res.ok) { btn.closest('.card').remove(); toast('Deleted'); const c = document.getElementById('count'); c.textContent = Math.max(0, (parseInt(c.textContent) || 1) - 1) + ' files'; }
  else toast('Delete failed (' + res.status + ')');
}
load();
</script></body></html>`;
  return new Response(page, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
}

// ---------------------------------------------------------------------------
// Worker entry
// ---------------------------------------------------------------------------

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === '/health') {
      return json({
        ok: true,
        service: 'artifactkit',
        routes: ['/v/:id?t=', '/s/:token', '/mcp', '/_blob/:id', '/files?token=', '/api', '/docs', '/openapi.json'],
        host: env.ARTIFACTS_HOST ?? null,
      });
    }

    if (!env.VIEW_SECRET || env.VIEW_SECRET.length < 16) {
      return new Response('VIEW_SECRET is not set (needs 16+ characters): `wrangler secret put VIEW_SECRET`\n', {
        status: 503,
        headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
      });
    }

    if (url.pathname === '/_blob') {
      return handleBlobList(request, env);
    }

    if (url.pathname === '/files') {
      if (request.method !== 'GET') return json({ error: 'method_not_allowed', message: 'GET only' }, 405, { allow: 'GET' });
      const token = url.searchParams.get('token') ?? '';
      if (!token) return json({ error: 'forbidden', message: 'append ?token=<your bearer token>' }, 403);
      const auth = authFromEnv({ ARTIFACTKIT_AUTH: env.ARTIFACTKIT_AUTH, ARTIFACTKIT_TOKENS: env.ARTIFACTKIT_TOKENS });
      try {
        await auth.authenticate({ authorization: `Bearer ${token}` });
      } catch {
        return json({ error: 'forbidden', message: 'bad token' }, 403);
      }
      return renderFilesPage(url.origin, token);
    }

    if (url.pathname.startsWith('/_blob/')) {
      return handleBlob(request, env, url.pathname.slice('/_blob/'.length));
    }

    const kv = createKvAdapter(env.ARTIFACTS);
    const rawKv = { get: (k: string) => env.ARTIFACTS.get(k), put: (k: string, v: string) => env.ARTIFACTS.put(k, v), delete: (k: string) => env.ARTIFACTS.delete(k), list: (o?: { prefix?: string }) => env.ARTIFACTS.list(o) };
    const events = createEventService({
      log: createKvEventLog(rawKv),
      clock: { now: () => new Date() },
    });
    const webhooks = createWebhookService({
      subscriptions: createKvSubscriptionStore(rawKv),
      log: createKvEventLog(rawKv),
      sender: createInProcessSender(),
      runtime: {
        now: () => new Date(),
        ids: webIds,
      },
    });
    const mail = env.RESEND_API_KEY
      ? createResendSender({ apiKey: env.RESEND_API_KEY, from: env.RESEND_FROM ?? 'noreply@help.erlinerd.com', brand: 'Erli Artifacts' })
      : undefined;
    const deps: Deps = {
      store: kv.store,
      bodies: kv.bodies,
      comments: kv.comments,
      state: kv.state,
      events,
      webhooks,
      codes: createKvVerificationStore(rawKv),
      invites: createKvInviteStore(rawKv),
      requests: createKvAccessRequestStore(rawKv),
      access: createKvAccessSettingsStore(rawKv),
      caps: { docs: docStoreOverState(kv.state, { atomicConditionalWrite: false }) },
      ...(mail ? { sender: mail } : {}),
      runtime: {
        now: () => new Date(),
        ids: webIds,
        signer: await webCryptoSigner(env.VIEW_SECRET),
        events,
      },
    };

    if (url.pathname === '/mcp') {
      if (request.method !== 'POST') {
        return json({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'MCP endpoint requires POST' } }, 405, { allow: 'POST' });
      }
      const auth = authFromEnv({ ARTIFACTKIT_AUTH: env.ARTIFACTKIT_AUTH, ARTIFACTKIT_TOKENS: env.ARTIFACTKIT_TOKENS });
      const authorization = request.headers.get('authorization');
      const context: AuthContext = authorization === null ? {} : { authorization };
      const tools = createArtifactTools(deps, { auth, baseUrl: env.ARTIFACTS_HOST ? `https://${env.ARTIFACTS_HOST}` : '' });
      return handleMcpPost(request, env, tools, auth, context);
    }

    const app = createApp({
      deps,
      auth: authFromEnv({ ARTIFACTKIT_AUTH: env.ARTIFACTKIT_AUTH, ARTIFACTKIT_TOKENS: env.ARTIFACTKIT_TOKENS }),
      artifactsHost: env.ARTIFACTS_HOST ?? '',
      frameAncestors: [],
      baseUrl: env.ARTIFACTS_HOST ? `https://${env.ARTIFACTS_HOST}` : '',
      interest: createInterest(memoryInterest()),
      home: { brand: 'Erli Artifacts' },
      access: {
        notify: env.RESEND_FROM ?? 'noreply@help.erlinerd.com',
        requestTransaction: 'access-request',
        codeTransaction: 'access-code',
      },
    });
    // createApp never forwards an `engagement` option to the API handler, so the official
    // /api/inbound/engagement/{provider} route would 404. Answer that prefix with an API
    // handler built here, which carries the engagement sources the same official route does.
    if (env.RESEND_WEBHOOK_SECRET && /^\/api\/inbound\/engagement\//.test(url.pathname)) {
      const engagementApi = createApiHandler({
        deps,
        auth: authFromEnv({ ARTIFACTKIT_AUTH: env.ARTIFACTKIT_AUTH, ARTIFACTKIT_TOKENS: env.ARTIFACTKIT_TOKENS }),
        baseUrl: env.ARTIFACTS_HOST ? `https://${env.ARTIFACTS_HOST}` : '',
        engagement: { resend: createResendEngagementSource({ signingSecret: env.RESEND_WEBHOOK_SECRET }) },
      });
      return engagementApi(request);
    }
    return app(request);
  },
};

async function handleMcpPost(
  request: Request,
  env: Env,
  tools: ArtifactTools,
  auth: AuthPolicy,
  context: AuthContext,
): Promise<Response> {
  let body: JsonRpcRequest;
  try {
    body = await request.json() as JsonRpcRequest;
  } catch {
    return json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400);
  }
  if (body?.jsonrpc !== '2.0' || typeof body.method !== 'string') {
    return json({ jsonrpc: '2.0', id: body?.id ?? null, error: { code: -32600, message: 'Invalid Request' } }, 400);
  }

  const isNotification = body.id === undefined || body.id === null;

  switch (body.method) {
    case 'initialize': {
      const requested = typeof body.params?.protocolVersion === 'string' ? body.params.protocolVersion : PROTOCOL_VERSION;
      const result = {
        protocolVersion: requested,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'artifactkit', title: 'ArtifactKit', version: '1.1.0' },
        instructions:
          'Publish, version, share and review HTML artifacts, and store file assets (images, PDFs) at /_blob/<id>. Pages reference their assets with relative /_blob/<id> paths. A share link is a public capability URL.',
      };
      const sessionId = env.VIEW_SECRET.length.toString(36) + '-' + crypto.randomUUID();
      if (isNotification) return new Response(null, { status: 202 });
      return json({ jsonrpc: '2.0', id: body.id, result }, 200, { 'mcp-session-id': sessionId });
    }
    case 'notifications/initialized':
    case 'notifications/cancelled':
      return new Response(null, { status: 202 });
    case 'tools/list': {
      const result = {
        tools: [...tools.specs, ...BLOB_TOOLS].map((s) => ({
          name: s.name,
          title: s.title,
          description: s.description,
          inputSchema: s.inputSchema,
          ...(s.annotations ? { annotations: s.annotations } : {}),
          ...(s._meta ? { _meta: s._meta } : {}),
        })),
      };
      if (isNotification) return new Response(null, { status: 202 });
      return json({ jsonrpc: '2.0', id: body.id, result });
    }
    case 'tools/call': {
      const name = typeof body.params?.name === 'string' ? body.params.name : '';
      const args = (body.params?.arguments && typeof body.params.arguments === 'object')
        ? body.params.arguments as Record<string, unknown>
        : {};
      let result: ToolResult;
      try {
        if (name.startsWith('artifact_blob_')) {
          result = await blobToolCall(env, name, args, auth, context);
        } else {
          result = await tools.call(name, args, context);
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Tool execution failed';
        if (isNotification) return new Response(null, { status: 202 });
        return json({ jsonrpc: '2.0', id: body.id, error: { code: -32000, message } });
      }
      if (isNotification) return new Response(null, { status: 202 });
      return json({ jsonrpc: '2.0', id: body.id, result });
    }
    default:
      if (isNotification) return new Response(null, { status: 202 });
      return json({ jsonrpc: '2.0', id: body.id, error: { code: -32601, message: `Method not found: ${body.method}` } });
  }
}
