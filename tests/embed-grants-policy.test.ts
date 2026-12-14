import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMemoryAdapter } from '../src/adapters/memory/index.ts';
import { nodeRuntime } from '../src/adapters/runtime/node.ts';
import { deleteArtifact, publishArtifact, updateArtifact, type Deps } from '../src/application/artifacts.ts';
import { createEmbedGrant, listEmbedGrants, revokeEmbedGrant, serveEmbed } from '../src/application/embeds.ts';
import { DEFAULT_ACCESS } from '../src/domain/access.ts';
import { MAX_EMBED_TTL_SECONDS, embedExpiry, normalizeEmbedOrigins } from '../src/domain/artifact/embed.ts';
import { PAGE } from './helpers.ts';

const owner = 'owner';
const input = { origins: ['https://docs.example.test'], ttlSeconds: 20 };
const revisedPage = PAGE.replace('Hello', 'Revised');

async function fixture() {
  const adapter = createMemoryAdapter();
  let time = Date.parse('2026-12-06T00:00:00.000Z');
  const deps: Deps = {
    store: adapter.store,
    bodies: adapter.bodies,
    comments: adapter.comments,
    access: adapter.access,
    embedGrants: adapter.embeds,
    caps: { assets: adapter.assets },
    runtime: { ...nodeRuntime({ secret: 'embed-grant-policy-test-secret' }), now: () => new Date(time) },
  };
  const { meta } = await publishArtifact(deps, { title: 'Brief', html: PAGE, owner });
  return { deps, id: meta.id, adapter, advance: (seconds: number) => { time += seconds * 1000; } };
}

test('framing sources are exact, normalized, and safe to put in a CSP header', () => {
  assert.deepEqual(normalizeEmbedOrigins([
    'https://Docs.Example.test:443/', 'https://docs.example.test', 'http://localhost:55111', 'http://127.0.0.1:55112',
  ]), ['https://docs.example.test', 'http://localhost:55111', 'http://127.0.0.1:55112']);
  for (const value of [
    [], ['https://*.example.test'], ['https://docs.example.test/path'], ['https://docs.example.test?preview'],
    ['https://docs.example.test:65536'], ['https://docs.example.test#x'], ['https://user@docs.example.test'],
    ['https://docs.example.test; sandbox'], ['https://docs.example.test\\other.test'],
    ['https://docs.example.test\n'], ['https://docs..test'], ['http://docs.example.test'], ['https://192.0.2.1'],
  ]) assert.throws(() => normalizeEmbedOrigins(value), { code: 'invalid' });
  assert.throws(() => embedExpiry(new Date(0), MAX_EMBED_TTL_SECONDS + 1), { code: 'invalid' });
});

test('an embed resolves current or pinned HTML without exposing its credential to the grant list', async () => {
  const { deps, id, adapter } = await fixture();
  const latest = await createEmbedGrant(deps, id, owner, input);
  const pinned = await createEmbedGrant(deps, id, owner, { ...input, version: 1 });
  assert.equal(latest.grant.version, null);
  assert.equal(pinned.grant.version, 1);
  assert.doesNotMatch(JSON.stringify(await listEmbedGrants(deps, id, owner)), /tokenDigest/);
  const stored = await adapter.embeds.get(id, latest.grant.id);
  assert.match(stored?.tokenDigest ?? '', /^[a-f0-9]{64}$/);
  assert.notEqual(stored?.tokenDigest, latest.token);
  assert.equal((await deps.store.get(id))?.shareToken, null);
  await updateArtifact(deps, { id, by: owner, expectedVersion: 1, html: revisedPage });
  const current = await serveEmbed(deps, id, latest.grant.id, latest.token);
  assert.equal(current.html, revisedPage);
  assert.match(current.csp, /frame-ancestors https:\/\/docs\.example\.test; sandbox allow-scripts$/);
  assert.equal((await serveEmbed(deps, id, pinned.grant.id, pinned.token)).html, PAGE);
  await assert.rejects(serveEmbed(deps, id, pinned.grant.id, latest.token), { code: 'not_found' });
  await assert.rejects(listEmbedGrants(deps, id, 'different-owner'), { code: 'not_found' });
  await assert.rejects(revokeEmbedGrant(deps, id, 'different-owner', latest.grant.id), { code: 'not_found' });
});

test('expiry and grant revocation do not affect independent embeds, and deletion clears the rest', async () => {
  const { deps, id, adapter, advance } = await fixture();
  const expires = await createEmbedGrant(deps, id, owner, { ...input, ttlSeconds: 1 });
  const revoked = await createEmbedGrant(deps, id, owner, input);
  const kept = await createEmbedGrant(deps, id, owner, input);
  const other = await publishArtifact(deps, { title: 'Other', html: PAGE, owner });
  await assert.rejects(serveEmbed(deps, other.meta.id, kept.grant.id, kept.token), { code: 'not_found' });
  advance(1);
  await assert.rejects(serveEmbed(deps, id, expires.grant.id, expires.token), { code: 'not_found' });
  assert.equal(await revokeEmbedGrant(deps, id, owner, revoked.grant.id), true);
  assert.equal(await revokeEmbedGrant(deps, id, owner, revoked.grant.id), false);
  await assert.rejects(serveEmbed(deps, id, revoked.grant.id, revoked.token), { code: 'not_found' });
  assert.equal((await serveEmbed(deps, id, kept.grant.id, kept.token)).html, PAGE);
  await deleteArtifact(deps, { id, by: owner });
  assert.deepEqual(await adapter.embeds.list(id), []);
  await assert.rejects(serveEmbed(deps, id, kept.grant.id, kept.token), { code: 'not_found' });
});

test('access and private deployment capabilities are checked when issuing and serving', async () => {
  const { deps, id, adapter } = await fixture();
  const issued = await createEmbedGrant(deps, id, owner, input);
  await adapter.access.put(id, { ...DEFAULT_ACCESS, requireVerifiedEmail: true }, null);
  await assert.rejects(createEmbedGrant(deps, id, owner, input), { code: 'forbidden' });
  await assert.rejects(serveEmbed(deps, id, issued.grant.id, issued.token), { code: 'not_found' });
  await adapter.access.put(id, DEFAULT_ACCESS, 1);
  await updateArtifact(deps, { id, by: owner, expectedVersion: 1, html: revisedPage, capabilities: { assets: {} } });
  await assert.rejects(createEmbedGrant(deps, id, owner, input), { code: 'forbidden' });
  await assert.rejects(serveEmbed(deps, id, issued.grant.id, issued.token), { code: 'not_found' });
});

test('issuance removes a grant inserted after concurrent artifact deletion', async () => {
  const { deps, id, adapter } = await fixture();
  const racingDeps = {
    ...deps,
    embedGrants: {
      ...adapter.embeds,
      async insert(grant: Parameters<typeof adapter.embeds.insert>[0]) {
        await deleteArtifact(deps, { id, by: owner });
        return adapter.embeds.insert(grant);
      },
    },
  };
  await assert.rejects(createEmbedGrant(racingDeps, id, owner, input), { code: 'not_found' });
  assert.deepEqual(await adapter.embeds.list(id), []);
});
