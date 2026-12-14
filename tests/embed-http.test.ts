import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type RequestListener } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { createMemoryAdapter } from '../src/adapters/memory/index.ts';
import { nodeRuntime } from '../src/adapters/runtime/node.ts';
import type { EmbedGrantSummary } from '../src/application/embeds.ts';
import { createApp } from '../src/http/app.ts';
import { bearerAuth } from '../src/mcp/auth.ts';

const ORIGIN = 'https://artifactkit.example';
const PARTNER = 'https://partner.example';
const SPACE = 'Bearer owner-fixture';
const OTHER_SPACE = 'Bearer other-fixture';

const htmlDocument = (text: string, script = '') =>
  `<!doctype html><html lang="en"><title>Embed fixture</title><h1>${text}</h1>${script}</html>`;

function fixture({ gated = false, enabled = true, adapter = createMemoryAdapter() } = {}) {
  const runtime = nodeRuntime({ secret: 'embed-test-fixture-not-a-real-credential' });
  let now = Date.parse('2026-10-10T00:00:00.000Z');
  const app = createApp({
    deps: {
      store: adapter.store,
      bodies: adapter.bodies,
      comments: adapter.comments,
      analytics: adapter.analytics,
      ...(enabled ? { embedGrants: adapter.embeds } : {}),
      runtime: { ...runtime, now: () => new Date(now) },
    },
    auth: bearerAuth({ 'owner-fixture': 'owner', 'other-fixture': 'other' }),
    artifactsHost: '',
    baseUrl: ORIGIN,
    frameAncestors: [PARTNER],
    comments: true,
    ...(gated ? { gate: { enabled: true, leads: adapter.leads } } : {}),
  });
  const call = (method: string, path: string, body?: unknown, authorization?: string) =>
    app(new Request(`${ORIGIN}${path}`, {
      method,
      headers: {
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(authorization ? { Authorization: authorization } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }));
  return {
    adapter,
    app,
    call,
    advance(milliseconds: number) { now += milliseconds; },
    async publish(html: string) {
      const response = await call('POST', '/api/artifacts', { title: 'An embed fixture', html }, SPACE);
      assert.equal(response.status, 201);
      const { id } = await response.json() as { id: string };
      return id;
    },
  };
}

type EmbedResponse = { grant: EmbedGrantSummary; path: string };

async function embed(
  call: ReturnType<typeof fixture>['call'],
  artifactId: string,
  input: { origins: string[]; version?: number; ttlSeconds?: number },
) {
  const response = await call('POST', `/api/artifacts/${artifactId}/embeds`, input, SPACE);
  assert.equal(response.status, 201);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  return await response.json() as EmbedResponse;
}

test('embed URLs render only their selected version and lose access on revocation or expiry', async () => {
  const { call, publish, advance } = fixture();
  const id = await publish(htmlDocument('v1'));
  const management = `/api/artifacts/${id}/embeds`;
  const input = { origins: [PARTNER] };
  assert.equal((await call('POST', management, input)).status, 401);
  assert.equal((await call('POST', management, input, OTHER_SPACE)).status, 404);
  assert.equal((await call('POST', management, { origins: ['https://*.example'] }, SPACE)).status, 400);

  const pinned = await embed(call, id, { ...input, version: 1 });
  const live = await embed(call, id, { ...input, ttlSeconds: 5 });
  assert.equal(pinned.grant.version, 1);
  assert.equal(live.grant.version, null);
  assert.match(live.path, /^\/e\/art_[a-z0-9]{16}\/[A-Za-z0-9_-]{43}\/[A-Za-z0-9_-]{43}$/);
  assert.notEqual(live.path, pinned.path);
  assert.equal((await call('GET', management, undefined, OTHER_SPACE)).status, 404);
  assert.equal((await call('DELETE', `${management}/${pinned.grant.id}`, undefined, OTHER_SPACE)).status, 404);

  const listed = await call('GET', management, undefined, SPACE);
  assert.equal(listed.status, 200);
  const listing = await listed.text();
  assert.doesNotMatch(listing, /tokenDigest|"path"/);
  assert.ok(!listing.includes(live.path.split('/').at(-1)!));
  assert.deepEqual((JSON.parse(listing) as { grants: EmbedGrantSummary[] }).grants.map(grant => grant.id).sort(),
    [pinned.grant.id, live.grant.id].sort());

  assert.equal((await call('PATCH', `/api/artifacts/${id}`, { expectedVersion: 1, html: htmlDocument('v2') }, SPACE)).status, 200);
  const page = await call('GET', `${live.path}?v=1`);
  assert.equal(page.status, 200);
  assert.equal(await page.text(), htmlDocument('v2'));
  assert.equal(page.headers.get('cache-control'), 'private, no-store');
  assert.equal(page.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(page.headers.get('set-cookie'), null);
  assert.equal(page.headers.get('x-frame-options'), null);
  const csp = page.headers.get('content-security-policy') ?? '';
  assert.ok(csp.includes(`frame-ancestors ${PARTNER};`));
  assert.match(csp, /; sandbox allow-scripts$/);
  assert.match(csp, /connect-src 'none'; form-action 'none';/);
  assert.equal(await (await call('GET', `${pinned.path}?v=2`)).text(), htmlDocument('v1'));

  const head = await call('HEAD', live.path);
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-security-policy'), csp);
  assert.equal(await head.text(), '');
  const attemptedWrite = await call('PATCH', live.path, {});
  assert.equal(attemptedWrite.status, 405);
  assert.equal(attemptedWrite.headers.get('allow'), 'GET, HEAD');
  assert.equal((await call('GET', `/api/artifacts/${id}`, undefined, `Bearer ${live.path.split('/').at(-1)}`)).status, 401);

  const nonexistent = await call('GET', `${live.path.slice(0, -43)}${'A'.repeat(43)}`);
  assert.equal(nonexistent.status, 404);
  assert.equal((await call('DELETE', `${management}/${pinned.grant.id}`, undefined, SPACE)).status, 200);
  const revoked = await call('GET', pinned.path);
  assert.equal(revoked.status, 404);
  assert.equal(await revoked.text(), await nonexistent.text());
  advance(5000);
  assert.equal((await call('GET', live.path)).status, 404);
  const expired = await call('HEAD', live.path);
  assert.equal(expired.status, 404);
  assert.equal(await expired.text(), '');
});

test('unconfigured and gated hosts omit embed routes and refuse previously issued paths', async () => {
  const before = fixture();
  const id = await before.publish(htmlDocument('An ordinary artifact'));
  const { path } = await embed(before.call, id, { origins: [PARTNER] });
  assert.equal((await before.call('GET', path)).status, 200);
  for (const options of [{ enabled: false }, { gated: true }]) {
    const { app, call } = fixture({ adapter: before.adapter, ...options });
    assert.equal((await call('GET', path)).status, 404);
    assert.equal((await call('POST', `/api/artifacts/${id}/embeds`, { origins: [PARTNER] }, SPACE)).status, 404);
    const doc = await (await app(new Request(`${ORIGIN}/openapi.json`))).json() as { paths: Record<string, unknown> };
    assert.ok(!('/api/artifacts/{id}/embeds' in doc.paths));
    assert.ok(!('/e/{id}/{grantId}/{token}' in doc.paths));
  }
  const doc = await (await before.app(new Request(`${ORIGIN}/openapi.json`))).json() as { paths: Record<string, unknown> };
  assert.ok('/api/artifacts/{id}/embeds' in doc.paths);
  assert.ok('/e/{id}/{grantId}/{token}' in doc.paths);
});

// Set ARTIFACTKIT_CHROME to a local Chromium or Chrome binary to run the real framing check.
const chrome = process.env.ARTIFACTKIT_CHROME;
test('Chromium only displays the embed under permitted ancestors and keeps its origin opaque',
  { skip: !chrome, timeout: 45_000 }, async (t) => {
    const { app, call, publish } = fixture();
    const script = `<script>
      let opaqueStorage = false;
      try { localStorage.length; } catch { opaqueStorage = true; }
      parent.postMessage({fixture: 'rendered', opaqueStorage}, '*');
    </script>`;
    const id = await publish(htmlDocument('Framed example', script));
    const shared = await call('POST', `/api/artifacts/${id}/share`, {}, SPACE);
    assert.equal(shared.status, 200);
    const { shareUrl } = await shared.json() as { shareUrl: string };

    const render = await localOrigin(t, async (request, response) => {
      const result = await app(new Request(new URL(request.url ?? '/', ORIGIN), { method: request.method ?? 'GET' }));
      response.writeHead(result.status, Object.fromEntries(result.headers));
      response.end(await result.text());
    });
    const absoluteShare = render + new URL(shareUrl).pathname;
    let absoluteEmbed = '';
    const partner = await localOrigin(t, (_request, response) => {
      response.setHeader('Content-Type', 'text/html; charset=utf-8');
      response.end(frameHarness(absoluteEmbed, absoluteShare));
    });
    const { path } = await embed(call, id, { origins: [partner] });
    absoluteEmbed = render + path;
    const refused = await localOrigin(t, (_request, response) => {
      response.setHeader('Content-Type', 'text/html; charset=utf-8');
      response.end(frameHarness(absoluteEmbed, absoluteShare, partner));
    });

    const allowedDom = await dumpChrome(t, chrome!, partner);
    assert.match(allowedDom, /data-embed="null:true"/);
    assert.doesNotMatch(allowedDom, /data-share="/);
    const refusedDom = await dumpChrome(t, chrome!, refused);
    assert.doesNotMatch(refusedDom, /data-(embed|share|nested)="/);
  });

function frameHarness(embedUrl: string, shareUrl: string, nestedUrl?: string) {
  return htmlDocument('Partner frame test', `<script>
    addEventListener('message', event => {
      if (event.data.fixture !== 'rendered') return;
      const frame = [...document.querySelectorAll('iframe')].find(frame => frame.contentWindow === event.source);
      if (!frame) return;
      document.body.setAttribute('data-' + frame.id, event.origin + ':' + event.data.opaqueStorage);
      if (window.parent !== window) parent.postMessage(event.data, '*');
    });
    </script>
    <iframe id="embed" src="${embedUrl}"></iframe>
    <iframe id="share" src="${shareUrl}"></iframe>
    ${nestedUrl ? `<iframe id="nested" src="${nestedUrl}"></iframe>` : ''}`);
}

async function localOrigin(t: TestContext, fn: RequestListener): Promise<string> {
  const server = createServer(fn);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return `http://127.0.0.1:${address.port}`;
}

async function dumpChrome(t: TestContext, executable: string, url: string) {
  const profile = await mkdtemp(join(tmpdir(), 'artifactkit-embed-chrome-'));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const { stdout } = await promisify(execFile)(executable, [
    '--headless', '--disable-background-networking', '--no-first-run', '--no-default-browser-check',
    '--virtual-time-budget=2000', `--user-data-dir=${profile}`, '--dump-dom', url,
  ], { timeout: 20_000 });
  return stdout;
}

test('a share passphrase pauses old embeds and prevents issuing new ones', async () => {
  const { call, publish } = fixture();
  const id = await publish(htmlDocument('private report'));
  const path = `/api/artifacts/${id}`;
  const input = { origins: [PARTNER] };
  const live = await embed(call, id, input);
  assert.equal((await call('POST', path + '/share', { password: 'example share passphrase' }, SPACE)).status, 200);
  assert.equal((await call('GET', live.path)).status, 404);
  assert.equal((await call('POST', path + '/embeds', input, SPACE)).status, 403);
  assert.equal((await call('POST', path + '/share', { password: '' }, SPACE)).status, 200);
  assert.equal((await call('GET', live.path)).status, 200);
});
