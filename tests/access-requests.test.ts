/**
 * Requesting access, and answering it.
 *
 * The behaviour worth pinning: a request never becomes a grant on its own, an approval writes through
 * the same settings document the API reads, and a re-ask replaces the row rather than queuing a second
 * one for an owner to reconcile.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApiHandler } from '../src/http/api.ts';
import { bearerAuth } from '../src/mcp/auth.ts';
import { createMemoryMessageSender } from '../src/adapters/message/memory.ts';
import { createMemoryAccessRequestStore } from '../src/adapters/memory/access-requests.ts';
import { createMemoryVerificationCodeStore } from '../src/adapters/memory/verification.ts';
import { shareArtifact, unshareArtifact } from '../src/application/artifacts.ts';
import { createArtifactHandler } from '../src/http/handler.ts';
import { requestAccess } from '../src/application/access-requests.ts';
import { memoryHarness, PAGE } from './helpers.ts';

async function api() {
  const harness = await memoryHarness();
  const sender = createMemoryMessageSender();
  const requests = createMemoryAccessRequestStore();
  const deps = { ...harness.deps, sender, requests, codes: createMemoryVerificationCodeStore() };
  const handler = createApiHandler({
    deps,
    auth: bearerAuth({ 'tok-sean': 'sean', 'tok-priya': 'priya' }),
    baseUrl: 'https://artifactkit.dev',
  });
  const call = (method: string, path: string, body?: unknown, token = 'tok-sean') =>
    handler(
      new Request(`https://artifactkit.dev${path}`, {
        method,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  const { id } = (await (await call('POST', '/api/artifacts', { title: 'Clockwork proposal', html: PAGE })).json()) as { id: string };
  return { call, id, sender, requests, deps };
}

const closedLink = {
  linkRole: null,
  verifiedEmailComments: false,
  requireVerifiedEmail: true,
  captureLeads: false,
  grants: [] as { email: string; role: string }[],
};

test('a request is recorded and the owner is told, but nothing is granted', async () => {
  const { call, id, sender, requests, deps } = await api();
  await call('PUT', `/api/artifacts/${id}/access`, { expectRev: null, settings: closedLink });

  const result = await requestAccess(
    deps,
    {
      id,
      email: 'Jay@ClockworkRecruiting.com',
      name: 'Jay Greene',
      notify: 'sean@lefthook.com',
      transaction: 'trg_access_requested',
      artifactTitle: 'Clockwork proposal',
    },
    sender,
  );
  assert.deepEqual(result, { status: 'pending', notified: 'sent' });

  const row = await requests.get(id, 'jay@clockworkrecruiting.com');
  assert.equal(row?.status, 'pending');
  assert.equal(row?.name, 'Jay Greene');

  // The owner was told; the requester was not, and no grant exists.
  assert.equal(sender.sent.length, 1);
  assert.equal(sender.sent[0]?.to, 'sean@lefthook.com');
  assert.equal(sender.sent[0]?.data?.requesterEmail, 'jay@clockworkrecruiting.com');
  const settings = await deps.access!.get(id as never);
  assert.deepEqual(settings?.settings.grants, []);
});

test('asking twice replaces the pending row instead of queueing a second', async () => {
  const { id, requests, deps } = await api();
  await requestAccess(deps, { id, email: 'jay@clockworkrecruiting.com', notify: 'sean@lefthook.com', transaction: 't' });
  await requestAccess(deps, { id, email: 'jay@clockworkrecruiting.com', notify: 'sean@lefthook.com', transaction: 't', note: 'again' });
  const rows = await requests.list(id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.note, 'again');
});

test('an address that already has a grant cannot request access', async () => {
  const { call, id, deps } = await api();
  await call('PUT', `/api/artifacts/${id}/access`, {
    expectRev: null,
    settings: { ...closedLink, grants: [{ email: 'jay@clockworkrecruiting.com', role: 'viewer' }] },
  });
  await assert.rejects(
    () => requestAccess(deps, { id, email: 'jay@clockworkrecruiting.com', notify: 'sean@lefthook.com', transaction: 't' }),
    /already has access/,
  );
});

test('approving writes the grant through settings and tells the requester', async () => {
  const { call, id, sender, deps } = await api();
  await call('PUT', `/api/artifacts/${id}/access`, { expectRev: null, settings: closedLink });
  await requestAccess(deps, { id, email: 'jay@clockworkrecruiting.com', notify: 'sean@lefthook.com', transaction: 't' }, sender);

  const res = await call('POST', `/api/artifacts/${id}/access/requests/approve`, {
    email: 'jay@clockworkrecruiting.com',
    role: 'commenter',
    transaction: 'trg_access_granted',
  });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { approved: true, role: 'commenter', notified: 'sent' });

  const stored = await deps.access!.get(id as never);
  assert.deepEqual(stored?.settings.grants, [{ email: 'jay@clockworkrecruiting.com', role: 'commenter' }]);
  const row = await deps.requests!.get(id, 'jay@clockworkrecruiting.com');
  assert.equal(row?.status, 'approved');
  assert.equal(sender.sent[1]?.transaction, 'trg_access_granted');
  assert.equal(sender.sent[1]?.to, 'jay@clockworkrecruiting.com');
});

test('denying records the decision and grants nothing', async () => {
  const { call, id, deps } = await api();
  await call('PUT', `/api/artifacts/${id}/access`, { expectRev: null, settings: closedLink });
  await requestAccess(deps, { id, email: 'stranger@example.com', notify: 'sean@lefthook.com', transaction: 't' });

  const res = await call('POST', `/api/artifacts/${id}/access/requests/deny`, { email: 'stranger@example.com' });
  assert.equal(res.status, 200);
  assert.equal((await deps.requests!.get(id, 'stranger@example.com'))?.status, 'denied');
  assert.deepEqual((await deps.access!.get(id as never))?.settings.grants, []);
});

test('the request list is owner-scoped', async () => {
  const { call, id, deps } = await api();
  await requestAccess(deps, { id, email: 'jay@clockworkrecruiting.com', notify: 'sean@lefthook.com', transaction: 't' });

  const mine = await call('GET', `/api/artifacts/${id}/access/requests?status=pending`);
  assert.equal(mine.status, 200);
  assert.equal(((await mine.json()) as { requests: unknown[] }).requests.length, 1);

  const theirs = await call('GET', `/api/artifacts/${id}/access/requests`, undefined, 'tok-priya');
  assert.equal(theirs.status, 403);
});

for (const mode of ['share first', 'invite first', 'explicit restriction'] as const) {
  test(`password toggles preserve grants and link policy: ${mode}`, async () => {
    const { call, id, deps } = await api();
    const email = 'reader@example.test';
    const share = (password: string) => shareArtifact(deps, { id, by: 'sean', password });
    const initial = mode === 'share first' ? await share('first password') : null;
    if (mode === 'explicit restriction') {
      const saved = await call('PUT', `/api/artifacts/${id}/access`, { expectRev: null, settings: closedLink });
      assert.equal(saved.status, 200);
    }
    await requestAccess(deps, { id, email, notify: 'owner@example.test', transaction: 't' });
    const approved = await call('POST', `/api/artifacts/${id}/access/requests/approve`, { email, role: 'commenter' });
    assert.equal(approved.status, 200);
    const stored = await deps.access!.get(id as never);
    assert.deepEqual(stored?.settings.grants, [{ email, role: 'commenter' }]);
    assert.equal((await deps.store.get(id as never))?.shareToken, initial?.token ?? null);

    const serve = createArtifactHandler({ deps, artifactsHost: 'artifacts.test', frameAncestors: [] });
    let token = initial?.token;
    for (const password of ['first password', '', 'second password']) {
      const link = await share(password);
      token ??= link.token;
      assert.equal(link.token, token);
      const url = new URL(`https://artifacts.test/s/${token}`);
      let page = await serve(new Request(url));
      if (password) {
        assert.match(await page.text(), /name="password"/);
        const unlock = await serve(new Request(url, { method: 'POST', body: new URLSearchParams({ password }) }));
        assert.equal(unlock.status, 303);
        page = await serve(new Request(new URL(unlock.headers.get('Location')!, url)));
      }
      if (mode === 'explicit restriction') {
        assert.equal(page.status, 403);
      } else {
        assert.equal(page.status, 200);
        assert.match(await page.text(), /Hello/);
      }
      assert.deepEqual(await deps.access!.get(id as never), stored);
    }
  });
}

test('a future viewer role cannot issue credentials to unrelated addresses', async () => {
  const { call, id, deps, sender } = await api();
  const email = 'reader@example.test';
  await requestAccess(deps, { id, email, notify: 'owner@example.test', transaction: 't' });
  assert.equal((await call('POST', `/api/artifacts/${id}/access/requests/approve`, { email, role: 'viewer' })).status, 200);
  const check = async (expected: number) => {
    for (const route of ['access/codes', 'invites']) {
      const res = await call('POST', `/api/artifacts/${id}/${route}`, { email: 'other@example.test', transaction: 'send' });
      assert.equal(res.status, expected, route);
    }
  };
  await check(403);
  await shareArtifact(deps, { id, by: 'sean', password: 'private link' });
  await check(403);
  assert.equal(sender.sent.length, 0);
  await shareArtifact(deps, { id, by: 'sean', password: '' });
  await check(202);
  await unshareArtifact(deps, { id, by: 'sean' });
  await check(403);
  assert.equal(sender.sent.length, 2);
});
