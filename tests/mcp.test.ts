import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createArtifactTools, registerArtifactTools } from '../src/mcp/tools.ts';
import { anonymousAuth, bearerAuth, delegatedAuth, tokensFromEnv, authFromEnv } from '../src/mcp/auth.ts';
import { openThread } from '../src/application/comments.ts';
import { snapshotDocument } from '../src/mcp/review-snapshot.ts';
import { ARTIFACT_REVIEW_URI } from '../src/mcp/review-uri.ts';
import { JSDOM } from 'jsdom';
import { memoryHarness, PAGE } from './helpers.ts';

const tools = async (auth = anonymousAuth('sean')) => {
  const harness = await memoryHarness();
  return { ...harness, tools: createArtifactTools(harness.deps, { auth, baseUrl: 'https://artifactkit.dev' }) };
};

const payload = (result: { content: { text: string }[] }) => JSON.parse(result.content[0]!.text);

test('artifact_publish returns an id, a version and a view url', async () => {
  const { tools: t } = await tools();
  const result = await t.call('artifact_publish', { title: 'Q1 plan', html: PAGE });
  assert.equal(result.isError, undefined);
  const body = payload(result);
  assert.match(body.id, /^art_[a-z0-9]{16}$/);
  assert.equal(body.version, 1);
  assert.equal(body.url, `https://artifactkit.dev/v/${body.id}`);
  assert.equal(body.shareUrl, null);
});

test('the tool surface is exactly the documented set', async () => {
  const { tools: t } = await tools();
  assert.deepEqual(t.specs.map((s) => s.name).sort(), [
    'artifact_comment_reply',
    'artifact_comments',
    'artifact_data',
    'artifact_delete',
    'artifact_events',
    'artifact_get',
    'artifact_list',
    'artifact_publish',
    'artifact_review',
    'artifact_search',
    'artifact_share',
    'artifact_state_get',
    'artifact_state_list',
    'artifact_state_set',
    'artifact_unshare',
    'artifact_update',
    'artifact_upload_url',
    'webhook_delete',
    'webhook_list',
    'webhook_subscribe',
  ]);
  for (const spec of t.specs) {
    assert.equal((spec.inputSchema as { type: string }).type, 'object');
    assert.ok(spec.description.length > 20);
  }
});

test('ownership comes from the principal, and one owner cannot read another’s artifact', async () => {
  const harness = await memoryHarness();
  const auth = bearerAuth({ 'tok-sean': 'sean', 'tok-priya': 'priya' });
  const t = createArtifactTools(harness.deps, { auth });

  const created = payload(await t.call('artifact_publish', { title: 'Sean', html: PAGE }, { authorization: 'Bearer tok-sean' }));
  const denied = await t.call('artifact_get', { id: created.id }, { authorization: 'Bearer tok-priya' });
  assert.equal(denied.isError, true);
  assert.equal(payload(denied).error, 'forbidden');

  const listed = payload(await t.call('artifact_list', {}, { authorization: 'Bearer tok-priya' }));
  assert.deepEqual(listed.artifacts, []);

  const mine = payload(await t.call('artifact_list', {}, { authorization: 'Bearer tok-sean' }));
  assert.equal(mine.artifacts.length, 1);
});

test('a missing or wrong bearer token is refused', async () => {
  const { tools: t } = await tools(bearerAuth({ 'tok-a': 'sean' }));
  const none = await t.call('artifact_list', {});
  assert.equal(none.isError, true);
  assert.equal(payload(none).error, 'forbidden');
  const wrong = await t.call('artifact_list', {}, { authorization: 'Bearer nope' });
  assert.equal(payload(wrong).error, 'forbidden');
});

test('updates go through the version guard and report the conflict', async () => {
  const { tools: t } = await tools();
  const created = payload(await t.call('artifact_publish', { title: 'T', html: PAGE }));
  const ok = payload(await t.call('artifact_update', {
    id: created.id,
    expectedVersion: 1,
    edits: [{ oldStr: '<h1>Hello</h1>', newStr: '<h1>Hi</h1>' }],
  }));
  assert.equal(ok.version, 2);

  const stale = await t.call('artifact_update', { id: created.id, expectedVersion: 1, html: PAGE });
  assert.equal(stale.isError, true);
  assert.equal(payload(stale).error, 'conflict');
  assert.equal(payload(stale).currentVersion, 2);
});

test('sharing returns a link and unsharing kills it', async () => {
  const { tools: t } = await tools();
  const created = payload(await t.call('artifact_publish', { title: 'T', html: PAGE }));
  const shared = payload(await t.call('artifact_share', { id: created.id }));
  assert.match(shared.shareUrl, /^https:\/\/artifactkit\.dev\/s\/[A-Za-z0-9_-]{43}$/);

  const again = payload(await t.call('artifact_share', { id: created.id }));
  assert.equal(again.shareUrl, shared.shareUrl, 'sharing twice keeps the link');

  const unshared = payload(await t.call('artifact_unshare', { id: created.id }));
  assert.equal(unshared.shareUrl, null);
});

test('unknown tools and malformed arguments are errors, not throws', async () => {
  const { tools: t } = await tools();
  const unknown = await t.call('artifact_nope', {});
  assert.equal(unknown.isError, true);
  assert.equal(payload(unknown).error, 'invalid');

  const missing = await t.call('artifact_publish', { title: 'no html' });
  assert.equal(payload(missing).error, 'invalid');
});

test('registerArtifactTools mounts on both SDK generations', async () => {
  const { deps } = await memoryHarness();
  const modern: string[] = [];
  const legacy: string[] = [];
  registerArtifactTools(
    { registerTool: (name: string) => void modern.push(name) },
    deps,
    { auth: anonymousAuth('sean') },
  );
  registerArtifactTools(
    { tool: (name: string) => void legacy.push(name) },
    deps,
    { auth: anonymousAuth('sean') },
  );
  assert.equal(modern.length, 20);
  assert.deepEqual(modern, legacy);
});

test('registerArtifactTools adapts schemas and can mount a subset', async () => {
  const { deps } = await memoryHarness();
  const seen = new Map<string, unknown>();
  registerArtifactTools(
    { registerTool: (name: string, meta: Record<string, unknown>) => void seen.set(name, meta.inputSchema) },
    deps,
    { auth: anonymousAuth('sean'), only: ['artifact_publish', 'artifact_list'], schemaAdapter: () => 'ADAPTED' },
  );
  assert.deepEqual([...seen.keys()].sort(), ['artifact_list', 'artifact_publish']);
  assert.ok([...seen.values()].every((v) => v === 'ADAPTED'));
  assert.throws(
    () => registerArtifactTools({ registerTool: () => undefined }, deps, { auth: anonymousAuth('sean'), only: ['nope'] }),
    /Unknown artifact tool/,
  );
});

test('delegated auth bends to the host principal; env parsing is explicit', async () => {
  const harness = await memoryHarness();
  const t = createArtifactTools(harness.deps, { auth: delegatedAuth() });
  const created = payload(await t.call('artifact_publish', { title: 'T', html: PAGE }, { principal: { id: 'u42' } }));
  const meta = await harness.deps.store.get(created.id as never);
  assert.equal(meta?.owner, 'u42');

  assert.deepEqual(tokensFromEnv('tok_a=sean, tok_b=priya ,bad'), { tok_a: 'sean', tok_b: 'priya' });
  assert.equal(authFromEnv({}).name, 'anonymous');
  assert.equal(authFromEnv({ ARTIFACTKIT_AUTH: 'delegated' }).name, 'delegated');
  assert.throws(() => authFromEnv({ ARTIFACTKIT_AUTH: 'bearer' }), /ARTIFACTKIT_TOKENS/);
  assert.equal(authFromEnv({ ARTIFACTKIT_AUTH: 'bearer', ARTIFACTKIT_TOKENS: 'a=b' }).name, 'bearer');
});

test('state and webhook tools: write a key, read it back, subscribe and list', async () => {
  const { tools: t } = await tools();
  const created = payload(await t.call('artifact_publish', { title: 'Graph', html: PAGE }));
  const shared = payload(await t.call('artifact_share', { id: created.id }));

  const written = await t.call('artifact_state_set', { id: created.id, key: 'zoom', value: '{"k":2.5}' });
  assert.equal(written.isError, undefined);
  assert.equal(payload(written).rev, 1);

  assert.equal(payload(await t.call('artifact_state_get', { id: created.id, key: 'zoom' })).value, '{"k":2.5}');
  assert.deepEqual(payload(await t.call('artifact_state_list', { id: created.id, prefix: 'zo' })).keys.map((entry: { key: string }) => entry.key), ['zoom']);

  // shared state needs a share link, which the artifact now has
  assert.equal(shared.shareUrl.length > 0, true);
  assert.equal((await t.call('artifact_state_set', { id: created.id, key: 'board', value: 'x', shared: true })).isError, undefined);

  const subscribed = payload(await t.call('webhook_subscribe', { url: 'https://example.com/hooks', kinds: ['artifact.updated'] }));
  assert.match(subscribed.secret, /^whsec_/);
  assert.equal(payload(await t.call('webhook_list', {})).subscriptions.length, 1);
  assert.equal(payload(await t.call('webhook_delete', { id: subscribed.id })).deleted, true);
  assert.equal(payload(await t.call('webhook_list', {})).subscriptions.length, 0);
});

test('the state tools refuse someone else’s artifact', async () => {
  const owner = await tools(anonymousAuth('sean'));
  const other = await tools(anonymousAuth('someone-else'));
  const created = payload(await owner.tools.call('artifact_publish', { title: 'Mine', html: PAGE }));
  const result = await other.tools.call('artifact_state_get', { id: created.id, key: 'k' });
  assert.equal(result.isError, true);
  // The store is owner-scoped, so another person's artifact is not found rather than forbidden —
  // whether it exists is not their business.
  assert.equal(payload(result).error, 'not_found');
});

test('review keeps private version HTML in App metadata and checks ownership for all tools', async () => {
  const { deps } = await memoryHarness();
  const auth = delegatedAuth();
  const api = createArtifactTools(deps, { auth, reviewApp: true });
  const owner = { principal: { id: 'owner', label: 'Reviewer' } };
  const other = { principal: { id: 'other' } };
  const { id } = payload(await api.call('artifact_publish', { title: 'Draft', html: PAGE }, owner));
  await api.call('artifact_update', { id, expectedVersion: 1, html: PAGE.replace('World', 'Latest') }, owner);
  const thread = await openThread(deps, {
    artifactId: id, anchorId: 'highlight', anchorText: 'World', version: 1,
    authorId: 'private-author-id', authorName: 'Guest', body: 'Review this.',
  });
  const preview = await api.call('artifact_review', { id, version: 1 }, owner);
  assert.equal(preview._meta?.previewHtml, PAGE);
  assert.deepEqual(preview.structuredContent, {
    id, title: 'Draft', description: '', version: 1, previewAvailable: true,
  });
  assert.doesNotMatch(preview.content[0]!.text, /<html|shareUrl/);
  assert.deepEqual(api.specs.find(({ name }) => name === 'artifact_review')?._meta,
    { ui: { resourceUri: ARTIFACT_REVIEW_URI } });
  assert.equal((await createArtifactTools(deps, { auth }).call('artifact_review', { id }, owner))._meta, undefined);

  const args = { id, threadId: thread.id, body: 'Thanks', authorName: 'Spoofed' };
  for (const name of ['artifact_review', 'artifact_comments', 'artifact_comment_reply', 'artifact_events']) {
    assert.equal(payload(await api.call(name, args, other)).error, 'not_found');
  }
  const { id: otherArtifact } = payload(await api.call('artifact_publish', { title: 'Other', html: PAGE }, owner));
  assert.equal(payload(await api.call('artifact_comment_reply', { ...args, id: otherArtifact }, owner)).error, 'not_found');
  const reply = payload(await api.call('artifact_comment_reply', args, owner));
  assert.equal(reply.comment.authorName, 'Reviewer');
  const comments = await api.call('artifact_comments', { id }, owner);
  assert.equal(payload(comments).threads[0].anchor.version, 1);
  assert.doesNotMatch(comments.content[0]!.text, /private-author-id|authorId/);

  const first = payload(await api.call('artifact_events', { id, limit: 1 }, owner));
  assert.equal(first.events[0].type, 'artifact.published');
  assert.equal(first.hasMore, true);
  const next = payload(await api.call('artifact_events', { id, after: first.cursor }, owner));
  assert.deepEqual(next.events.map(({ type }: { type: string }) => type), [
    'artifact.updated', 'comment.thread.created', 'comment.created',
  ]);
  assert.equal(next.events.at(-1).threadId, thread.id);
  assert.doesNotMatch(JSON.stringify(next), /private-author-id|Thanks/);
});

test('static snapshot strips active and navigable content before sandboxing', () => {
  const { document } = new JSDOM().window;
  const html = snapshotDocument(document, `
    <meta http-equiv="refresh" content="0;url=https://example.test/">
    <style>p { color: teal; }</style>
    <a href="https://example.test/" onclick="danger()">Review</a>
    <img src="https://example.test/image" srcset="https://example.test/img 2x" alt="Screenshot">
    <script>danger()</script><svg><a href="https://example.test/"></a></svg>
    <iframe src="/secret"></iframe><template shadowrootmode="open"><script>danger()</script></template>
  `);
  assert.match(html, /default-src 'none'/);
  assert.match(html, /<style>p \{ color: teal; \}<\/style>/);
  assert.match(html, /<a>Review<\/a>/);
  assert.match(html, /<img alt="Screenshot">/);
  assert.doesNotMatch(html, /refresh|example\.test|danger|<iframe|<svg|shadowrootmode/);
});

test('artifact_share accepts an empty passphrase to remove protection without accepting short passwords', async () => {
  const { tools: t } = await tools();
  const spec = t.specs.find(s => s.name === 'artifact_share')!;
  const properties = spec.inputSchema.properties as Record<string, unknown>;
  assert.deepEqual(properties.password, {
    type: 'string',
    anyOf: [{ const: '' }, { minLength: 4, maxLength: 128 }],
    description: (properties.password as { description: string }).description,
  });
  const { id } = payload(await t.call('artifact_publish', { title: 'Report', html: PAGE }));
  const link = payload(await t.call('artifact_share', { id, password: 'fixture password' }));
  assert.equal(link.passwordProtected, true);
  assert.equal((await t.call('artifact_share', { id, password: 'abc' })).isError, true);
  assert.equal(payload(await t.call('artifact_share', { id })).passwordProtected, true);
  const cleared = payload(await t.call('artifact_share', { id, password: '' }));
  assert.equal(cleared.passwordProtected, false);
  assert.equal(cleared.shareUrl, link.shareUrl);
});

test('optional owner tools restore HTML, preserve history and scope review and usage', async () => {
  const { deps } = await memoryHarness();
  const auth = delegatedAuth();
  const owner = { principal: { id: 'owner' } };
  const other = { principal: { id: 'other' } };
  const api = createArtifactTools(deps, {
    auth, restore: true, resolveComments: true,
    usage: { billingUrl: 'https://host.example/#billing', async usageFor(id) {
      assert.equal(id, 'owner');
      return { remaining: 1, limit: 3, secret: 'hidden' };
    } },
  });
  const { id } = payload(await api.call('artifact_publish', { title: 'Draft', html: PAGE }, owner));
  await api.call('artifact_update', { id, expectedVersion: 1, html: PAGE.replace('World', 'Latest') }, owner);
  const thread = await openThread(deps, { artifactId: id, anchorId: 'highlight', anchorText: 'World',
    version: 1, authorId: 'reader', authorName: 'Guest', body: 'Review this.' });
  const restore = { id, version: 1, expectedVersion: 2 };
  const resolve = { id, threadId: thread.id, resolved: true };
  const off = createArtifactTools(deps, { auth });
  for (const [name, args] of [['artifact_restore', restore], ['artifact_comment_resolve', resolve]] as const) {
    assert.equal(payload(await api.call(name, args, other)).error, 'not_found');
    assert.equal(payload(await off.call(name, args, owner)).error, 'invalid');
  }
  assert.deepEqual((await api.call('artifact_restore', restore, owner)).structuredContent, { id, version: 3, restoredFrom: 1 });
  assert.equal(payload(await api.call('artifact_restore', restore, owner)).error, 'conflict');
  assert.equal(payload(await api.call('artifact_get', { id }, owner)).html, PAGE);
  assert.match(payload(await api.call('artifact_get', { id, version: 2 }, owner)).html, /Latest/);
  for (const resolved of [true, true, false])
    assert.equal(payload(await api.call('artifact_comment_resolve', { ...resolve, resolved }, owner)).status, resolved ? 'resolved' : 'open');
  assert.deepEqual(payload(await api.call('artifact_usage', {}, owner)), { remaining: 1, limit: 3, billingUrl: 'https://host.example/#billing' });
  assert.ok((await api.call('artifact_usage', { owner: 'other' }, owner)).isError);
  assert.equal((await api.call('artifact_upgrade', {}, owner)).structuredContent?.billingUrl, 'https://host.example/#billing');
  const unsafe = createArtifactTools(deps, { auth, usage: { billingUrl: 'https://host.example/?key=private',
    async usageFor() { return { remaining: 0, limit: 3 }; } } });
  assert.ok((await unsafe.call('artifact_usage', {}, owner)).isError);
});
