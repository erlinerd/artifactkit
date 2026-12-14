/**
 * Invites, and the two kinds of evidence that follow them (ADR 0009).
 *
 * What is being protected here is attribution: a read must land on the person who was written to, an
 * open must be believed only when the provider proves it, and neither may be invented. So the cases are
 * mostly refusals and collisions — a resend that must not become a second invite, an unsigned delivery,
 * a retry that must not move history later, a view that names nobody.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createMemoryInviteStore } from '../src/adapters/memory/invite.ts';
import { createBrewEngagementSource, createBrewWebhookClient } from '../src/adapters/message/brew-engagement.ts';
import { createApiHandler } from '../src/http/api.ts';
import { bearerAuth } from '../src/mcp/auth.ts';
import { createMemoryMessageSender } from '../src/adapters/message/memory.ts';
import { memoryHarness, PAGE } from './helpers.ts';

const hash = (token: string) => `hash_${token}`;

test('a resend is the same invite, and a read lands on the person who was written to', async () => {
  const store = createMemoryInviteStore();
  const first = await store.record({ artifactId: 'art_1', email: 'jay@example.com', role: 'commenter', tokenHash: hash('t1'), expiresAt: null });
  assert.ok(first);
  // The same digest is the same link; a second row would double-count every read.
  assert.equal(await store.record({ artifactId: 'art_1', email: 'jay@example.com', role: 'commenter', tokenHash: hash('t1'), expiresAt: null }), null);

  await store.recordView({ artifactId: 'art_1', tokenHash: hash('t1'), source: 'link', version: 1, userAgent: 'UA/1' });
  // A read with no credential is still a read; it just names nobody.
  await store.recordView({ artifactId: 'art_1', tokenHash: null, source: 'staff', version: 1, userAgent: 'UA/2' });

  const [row] = await store.list('art_1');
  assert.equal(row?.viewCount, 1);
  assert.ok(row?.lastViewAt);
  assert.equal(store.views.length, 2);
  assert.equal(store.views[1]?.email, null);
});

test('the first open and the first click win, whatever order the retries arrive in', async () => {
  const store = createMemoryInviteStore();
  await store.record({ artifactId: 'art_1', email: 'jay@example.com', role: 'viewer', tokenHash: hash('t1'), expiresAt: null });
  const first = '2026-12-11T09:00:00.000Z';
  const later = '2026-12-11T11:30:00.000Z';

  assert.equal(await store.markEngagement({ email: 'jay@example.com', kind: 'opened', at: first }), true);
  assert.equal(await store.markEngagement({ email: 'jay@example.com', kind: 'opened', at: later }), true);
  assert.equal(await store.markEngagement({ email: 'jay@example.com', kind: 'clicked', at: later }), true);
  // A provider event for a mailbox we never wrote to is a fact, not a failure — and not a row.
  assert.equal(await store.markEngagement({ email: 'stranger@example.com', kind: 'opened', at: later }), false);

  const [row] = await store.list('art_1');
  assert.equal(row?.openedAt, first);
  assert.equal(row?.clickedAt, later);
});

test('listing is newest first and can be narrowed to one address', async () => {
  const store = createMemoryInviteStore();
  await store.record({ artifactId: 'art_1', email: 'a@example.com', role: 'viewer', tokenHash: hash('a'), expiresAt: null, sentAt: '2026-12-01T00:00:00.000Z' });
  await store.record({ artifactId: 'art_1', email: 'b@example.com', role: 'viewer', tokenHash: hash('b'), expiresAt: null, sentAt: '2026-12-02T00:00:00.000Z' });

  assert.deepEqual((await store.list('art_1')).map((row) => row.email), ['b@example.com', 'a@example.com']);
  assert.deepEqual((await store.list('art_1', { email: 'a@example.com' })).map((row) => row.email), ['a@example.com']);
  assert.deepEqual(await store.list('art_other'), []);
});

/* ── the provider's side ────────────────────────────────────────────────── */

const signed = (secret: string, body: string) => `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;

const delivery = (body: unknown, secret?: string) => {
  const rawBody = JSON.stringify(body);
  return {
    url: new URL('https://artifactkit.dev/api/inbound/engagement/brew'),
    headers: new Headers(secret ? { 'x-brew-signature': signed(secret, rawBody) } : {}),
    rawBody,
  };
};

test('a signed open becomes an engagement event; an unsigned one is refused', async () => {
  const source = createBrewEngagementSource({ signingSecret: 'brew_whsec_1' });
  const body = { type: 'email.opened', data: { to: ['Jay@Example.com'] }, created_at: '2026-12-11T15:00:00.000Z' };

  const event = await source.read(delivery(body, 'brew_whsec_1'));
  assert.equal(event?.kind, 'opened');
  assert.equal(event?.email, 'jay@example.com');
  assert.equal(event?.at, '2026-12-11T15:00:00.000Z');
  assert.equal(event?.provider, 'brew');

  await assert.rejects(() => Promise.resolve(source.read(delivery(body, 'brew_wrong'))), /not signed by the provider/);
  // No header at all is the same refusal: a body we cannot verify is a body we do not act on.
  await assert.rejects(() => Promise.resolve(source.read(delivery(body))), /not signed by the provider/);
});

test('a deployment with no verification configured refuses everything rather than trusting callers', async () => {
  const source = createBrewEngagementSource({});
  await assert.rejects(() => Promise.resolve(source.read(delivery({ type: 'email.opened', data: { to: ['a@b.co'] } }))), /has not configured provider verification/);
});

test('the URL key is the fallback, and it is checked against the endpoint', async () => {
  const source = createBrewEngagementSource({ urlKey: 'k_123' });
  const body = { type: 'email.clicked', data: { email: 'jay@example.com' }, created_at: 1765465200 };
  const ok = delivery(body);
  ok.url = new URL('https://artifactkit.dev/api/inbound/engagement/brew?k=k_123');
  const event = await source.read(ok);
  assert.equal(event?.kind, 'clicked');
  // Seconds, not milliseconds: the normaliser has to tell them apart.
  assert.equal(event?.at, new Date(1765465200 * 1000).toISOString());

  const wrong = delivery(body);
  wrong.url = new URL('https://artifactkit.dev/api/inbound/engagement/brew?k=nope');
  await assert.rejects(() => Promise.resolve(source.read(wrong)), /does not carry the endpoint key/);
});

test('other events, and addresses that are not addresses, are ignored instead of throwing', async () => {
  const source = createBrewEngagementSource({ signingSecret: 'brew_whsec_1' });
  assert.equal(await source.read(delivery({ type: 'email.bounced', data: { to: ['a@b.co'] } }, 'brew_whsec_1')), null);
  assert.equal(await source.read(delivery({ type: 'email.opened', data: { to: ['not-an-address'] } }, 'brew_whsec_1')), null);
});

test('the subscription client registers, lists and removes the endpoint', async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  const client = createBrewWebhookClient({
    apiKey: 'brew_key',
    brandId: 'brand_1',
    fetch: (async (url: string, init: RequestInit) => {
      calls.push({ url: String(url), init });
      if (init.method === 'POST') {
        return { ok: true, status: 201, text: async () => JSON.stringify({ id: 'ep_1', endpoint: 'https://x.test/hook', events: ['email.opened'], signing_secret: 'whsec_9' }) } as unknown as Response;
      }
      if (init.method === 'DELETE') return { ok: true, status: 204, text: async () => '' } as unknown as Response;
      return { ok: true, status: 200, json: async () => ({ webhooks: [{ id: 'ep_1', endpoint: 'https://x.test/hook', events: ['email.opened'] }] }) } as unknown as Response;
    }) as unknown as typeof fetch,
  });

  const created = await client.subscribe({ endpoint: 'https://x.test/hook', events: ['email.opened'] });
  assert.equal(created.id, 'ep_1');
  // The secret is shown once, on creation — that is what verification will need.
  assert.equal(created.signingSecret, 'whsec_9');
  assert.equal((calls[0]?.init.headers as Record<string, string>)['X-Brand-Id'], 'brand_1');
  assert.deepEqual(JSON.parse(String(calls[0]?.init.body)), { endpoint: 'https://x.test/hook', events: ['email.opened'] });

  assert.deepEqual((await client.list()).map((row) => row.id), ['ep_1']);
  assert.equal(await client.remove('ep_1'), true);
});

/* ── over HTTP ──────────────────────────────────────────────────────────── */

async function api() {
  const harness = await memoryHarness();
  const sender = createMemoryMessageSender();
  const deps = { ...harness.deps, sender };
  const handler = createApiHandler({
    deps,
    auth: bearerAuth({ 'tok-sean': 'sean' }),
    baseUrl: 'https://artifactkit.dev',
    engagement: { brew: createBrewEngagementSource({ signingSecret: 'brew_whsec_1' }) },
  });
  const call = (method: string, path: string, body?: unknown) =>
    handler(
      new Request(`https://artifactkit.dev${path}`, {
        method,
        headers: { 'content-type': 'application/json', authorization: 'Bearer tok-sean' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  const created = await call('POST', '/api/artifacts', { title: 'Clockwork proposal', html: PAGE });
  const { id } = (await created.json()) as { id: string };
  // An invite only reaches an address the artifact already admits.
  await call('PUT', `/api/artifacts/${id}/access`, {
    settings: { linkRole: 'viewer', verifiedEmailComments: false, requireVerifiedEmail: false, captureLeads: false, grants: [{ email: 'jay@example.com', role: 'viewer' }] },
    expectRev: null,
  });
  /** A provider's POST: no bearer token, whatever headers the delivery carries. */
  const post = (path: string, headers: Record<string, string>, body: string) =>
    handler(new Request(`https://artifactkit.dev${path}`, { method: 'POST', headers, body }));
  return { call, post, id, sender };
}

test('inviting records the invite and sends a link that carries the credential', async () => {
  const { call, id, sender } = await api();

  const response = await call('POST', `/api/artifacts/${id}/invites`, {
    email: 'Jay@Example.com',
    transaction: 'trg_invite',
    message: 'the same proposal I sent in Slack',
    sharerName: 'Sean Matthews',
  });
  assert.equal(response.status, 202);
  const result = (await response.json()) as { delivery: string; inviteId: string | null; expiresAt: string };
  assert.equal(result.delivery, 'sent');
  assert.ok(result.inviteId);
  // Twenty-four hours by default: a mailed link is a bearer token, not a permanent one.
  const ttl = Date.parse(result.expiresAt) - Date.now();
  assert.ok(ttl > 23 * 60 * 60 * 1000 && ttl <= 24 * 60 * 60 * 1000);

  assert.equal(sender.sent.length, 1);
  const mail = sender.sent[0];
  assert.equal(mail?.to, 'jay@example.com');
  assert.equal(mail?.transaction, 'trg_invite');
  assert.equal(mail?.data?.message, 'the same proposal I sent in Slack');
  assert.equal(mail?.data?.sharerName, 'Sean Matthews');
  assert.match(String(mail?.data?.artifactUrl), /^\/v\/[^/]+\?t=/);

  const listed = (await (await call('GET', `/api/artifacts/${id}/invites`)).json()) as { invites: { email: string; openedAt: string | null; viewCount: number }[] };
  assert.equal(listed.invites.length, 1);
  assert.equal(listed.invites[0]?.email, 'jay@example.com');
  assert.equal(listed.invites[0]?.openedAt, null);
});

test('an address the artifact does not admit is refused before any mail is sent', async () => {
  const { call, id, sender } = await api();
  await call('PUT', `/api/artifacts/${id}/access`, {
    settings: { linkRole: null, verifiedEmailComments: false, requireVerifiedEmail: false, captureLeads: false, grants: [] },
    expectRev: 1,
  });

  const response = await call('POST', `/api/artifacts/${id}/invites`, { email: 'stranger@example.com', transaction: 'trg_invite' });
  assert.equal(response.status, 403);
  assert.equal(sender.sent.length, 0);
});

test('a provider callback needs no token but must prove itself, and lands on the invite', async () => {
  const { call, post, id } = await api();
  await call('POST', `/api/artifacts/${id}/invites`, { email: 'jay@example.com', transaction: 'trg_invite' });

  const body = JSON.stringify({ type: 'email.opened', data: { to: ['jay@example.com'] }, created_at: '2026-12-11T15:00:00.000Z' });
  const unsigned = await post('/api/inbound/engagement/brew', { 'content-type': 'application/json' }, body);
  assert.equal(unsigned.status, 403);

  const signedResponse = await post(
    '/api/inbound/engagement/brew',
    { 'content-type': 'application/json', 'x-brew-signature': signed('brew_whsec_1', body) },
    body,
  );
  // No token at all is the point: the caller is the provider, and the signature is the credential.
  assert.equal(signedResponse.status, 200);
  assert.deepEqual(await signedResponse.json(), { ok: true, matched: true });

  const listed = (await (await call('GET', `/api/artifacts/${id}/invites`)).json()) as { invites: { openedAt: string | null }[] };
  assert.equal(listed.invites[0]?.openedAt, '2026-12-11T15:00:00.000Z');
});
