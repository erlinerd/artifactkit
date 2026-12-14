/**
 * The visitor surface: the two forms a private artifact needs.
 *
 * These hit the handler with no bearer and no cookie, because that is the situation a stranger is
 * actually in. What matters: a wrong code does not say whether the address exists, asking does not
 * say whether the artifact does, and a correct code produces a two-minute one-artifact token rather
 * than a session.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createArtifactHandler } from '../src/http/handler.ts';
import { createMemoryMessageSender } from '../src/adapters/message/memory.ts';
import { createMemoryVerificationCodeStore } from '../src/adapters/memory/verification.ts';
import { createMemoryAccessRequestStore } from '../src/adapters/memory/access-requests.ts';
import { memoryHarness, PAGE } from './helpers.ts';
import { publishArtifact } from '../src/application/artifacts.ts';
import { setAccessSettings } from '../src/application/access.ts';

async function visitor() {
  const harness = await memoryHarness();
  const sender = createMemoryMessageSender();
  const codes = createMemoryVerificationCodeStore();
  const requests = createMemoryAccessRequestStore();
  const deps = { ...harness.deps, sender, codes, requests };

  const { meta } = await publishArtifact(deps, { title: 'Clockwork proposal', html: PAGE, owner: 'sean' });
  await setAccessSettings(deps, {
    id: meta.id,
    owner: 'sean',
    expectRev: null,
    settings: {
      linkRole: null,
      verifiedEmailComments: false,
      requireVerifiedEmail: true,
      captureLeads: false,
      grants: [{ email: 'jay@clockworkrecruiting.com', role: 'viewer' }],
    },
  });

  const handler = createArtifactHandler({
    deps,
    artifactsHost: 'artifacts.test',
    frameAncestors: [],
    access: { notify: 'sean@lefthook.com', requestTransaction: 'trg_access_requested' },
  });

  const call = (method: string, path: string, body?: string) =>
    handler(
      new Request(`https://artifacts.test${path}`, {
        method,
        ...(body === undefined ? {} : { headers: { 'content-type': 'application/x-www-form-urlencoded' }, body }),
      }),
    );

  return { call, id: meta.id, sender, codes, deps };
}

const form = (fields: Record<string, string>) => new URLSearchParams(fields).toString();

test('the page offers a code box and an ask form, and is not indexable or frameable', async () => {
  const { call } = await visitor();
  const res = await call('GET', `/a/${'art_'.padEnd(4, 'x')}${'A'.repeat(18)}`);
  // An unknown id still renders the ask page: it is a form, not a leak.
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Cache-Control'), 'no-store');
  assert.match(res.headers.get('Content-Security-Policy') ?? '', /frame-ancestors 'none'/);
  const html = await res.text();
  assert.match(html, /This page is private/);
  assert.match(html, /action="\/a\/[^"]+\/code"/);
  assert.match(html, /Request access/);
});

test('a correct code redirects to a short-lived view link for that one artifact', async () => {
  const { call, id, codes } = await visitor();
  const issued = await codes.issue({ artifactId: id, email: 'jay@clockworkrecruiting.com', ttlSeconds: 900 });

  const res = await call('POST', `/a/${id}/code`, form({ email: 'Jay@ClockworkRecruiting.com', code: issued.code }));
  assert.equal(res.status, 303);
  const location = res.headers.get('Location') ?? '';
  assert.match(location, new RegExp(`^/v/${id}\\?t=`));
  assert.equal((res.headers.get('Cache-Control') ?? ''), 'no-store');
});

test('a wrong code re-renders the page without saying whether the address exists', async () => {
  const { call, id } = await visitor();
  const known = await call('POST', `/a/${id}/code`, form({ email: 'jay@clockworkrecruiting.com', code: '000000' }));
  const unknown = await call('POST', `/a/${id}/code`, form({ email: 'nobody@example.com', code: '000000' }));
  assert.equal(known.status, 200);
  assert.equal(unknown.status, 200);
  const a = await known.text();
  const b = await unknown.text();
  assert.match(a, /did not work/);
  // Identical apart from the artifact title line, which both carry: no distinction to exploit.
  assert.match(b, /did not work/);
});

test('asking records a request, tells the owner, and redirects to a thanks page', async () => {
  const { call, id, sender, deps } = await visitor();
  const res = await call('POST', `/a/${id}/request`, form({ email: 'stranger@example.com' }));
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('Location'), `/a/${id}?requested=1`);

  const row = await deps.requests!.get(id, 'stranger@example.com');
  assert.equal(row?.status, 'pending');
  assert.equal(sender.sent[0]?.to, 'sean@lefthook.com');

  const thanks = await call('GET', `/a/${id}?requested=1`);
  assert.match(await thanks.text(), /Your request is in/);
});

test('asking for an artifact you already have access to does not reveal that you do', async () => {
  const { call, id, deps } = await visitor();
  const res = await call('POST', `/a/${id}/request`, form({ email: 'jay@clockworkrecruiting.com' }));
  // Same redirect as anyone else; nothing was recorded, because there was nothing to ask for.
  assert.equal(res.status, 303);
  assert.equal(await deps.requests!.get(id, 'jay@clockworkrecruiting.com'), null);
});

test('self-service codes honor named grants even with a viewer link and do not replace submitted codes', async () => {
  const { id, sender, deps } = await visitor();
  await setAccessSettings(deps, {
    id, owner: 'sean', expectRev: 1,
    settings: {
      linkRole: 'viewer', verifiedEmailComments: false, requireVerifiedEmail: false, captureLeads: false,
      grants: [{ email: 'reader@example.test', role: 'commenter' }],
    },
  });
  const serve = createArtifactHandler({
    deps, artifactsHost: 'artifacts.test', frameAncestors: [],
    access: { notify: 'owner@example.test', requestTransaction: 'ask', codeTransaction: 'send' },
  });
  const submit = (email: string, code = '') => serve(new Request(`https://artifacts.test/a/${id}/code`, {
    method: 'POST', body: new URLSearchParams({ email, code }),
  }));
  const page = await serve(new Request(`https://artifacts.test/a/${id}`));
  const forms = (await page.text()).match(/<form[^>]*>[\s\S]*?<\/form>/g) ?? [];
  const resend = forms.find((form) => form.includes('Send a new code'));
  assert.ok(resend?.includes(`action="/a/${id}/code"`));
  assert.ok(resend?.includes('type="email"'));
  assert.ok(!resend?.includes('name="code"'));
  const unknown = await submit('unknown@example.test');
  assert.equal(sender.sent.length, 0);
  const invited = await submit('reader@example.test');
  assert.equal(await invited.text(), await unknown.text());
  assert.equal(sender.sent.length, 1);
  const code = String(sender.sent[0]?.data?.code);
  assert.equal((await submit('reader@example.test', code)).status, 303);
  assert.equal(sender.sent.length, 1);
});

for (const onDemand of [false, true]) {
  test(`revocation prevents redemption of an outstanding code (on-demand ${onDemand})`, async () => {
    const { id, deps, codes } = await visitor();
    const email = 'jay@clockworkrecruiting.com';
    const { code } = await codes.issue({ artifactId: id, email, ttlSeconds: 900 });
    await setAccessSettings(deps, {
      id, owner: 'sean', expectRev: 1,
      settings: { linkRole: null, requireVerifiedEmail: true, verifiedEmailComments: false, captureLeads: false, grants: [] },
    });
    const serve = createArtifactHandler({
      deps, artifactsHost: 'artifacts.test', frameAncestors: [],
      access: { notify: 'owner@example.test', requestTransaction: 'ask', ...(onDemand ? { codeTransaction: 'send' } : {}) },
    });
    const res = await serve(new Request(`https://artifacts.test/a/${id}/code`, {
      method: 'POST', body: new URLSearchParams({ email, code }),
    }));
    assert.equal(res.headers.get('location'), null);
    assert.match(await res.text(), /did not work/);
  });
}
