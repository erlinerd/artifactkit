import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createFsAdapter, createFsEmbedGrantStore } from '../src/adapters/fs/index.ts';
import { createMemoryAdapter } from '../src/adapters/memory/index.ts';
import { EMBED_GRANT_SCHEMA_SQL, createPostgresAdapter } from '../src/adapters/postgres/index.ts';
import { asArtifactId } from '../src/domain/artifact/artifact.ts';
import type { EmbedGrant } from '../src/domain/artifact/embed.ts';
import type { EmbedGrantStore } from '../src/ports/embed-grant-store.ts';
import { pgliteDb } from './helpers.ts';

const LATEST: EmbedGrant = {
  artifactId: asArtifactId('art_aaaaaaaaaaaaaaaa'),
  id: 'embed-alpha',
  tokenDigest: 'a'.repeat(64),
  origins: ['https://team.example', 'https://partner.example:8443'],
  createdAt: '2026-12-06T02:00:00.000Z',
  expiresAt: '2026-12-06T02:30:00.000Z',
  version: null,
};
const PINNED: EmbedGrant = { ...LATEST, id: 'embed-beta', version: 3 };
const OTHER: EmbedGrant = { ...LATEST, artifactId: asArtifactId('art_bbbbbbbbbbbbbbbb') };

async function tempRoot(t: TestContext): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'artifactkit-embed-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

const adapters: [name: string, make: (t: TestContext) => Promise<EmbedGrantStore>][] = [
  ['memory', async () => createMemoryAdapter().embeds],
  ['filesystem', async (t) => createFsAdapter(await tempRoot(t)).embeds],
  ['Postgres (PGlite)', async (t) => {
    const { pool, db } = await pgliteDb();
    t.after(() => db.close());
    await db.exec(EMBED_GRANT_SCHEMA_SQL);
    return createPostgresAdapter(pool).embeds;
  }],
];

for (const [name, make] of adapters) {
  test(`[${name}] grant storage scopes identifiers to the artifact and supports idempotent revocation`, async (t) => {
    const store = await make(t);
    assert.equal(await store.get(LATEST.artifactId, LATEST.id), null);
    assert.equal(await store.insert(LATEST), true);
    assert.equal(await store.insert(PINNED), true);
    assert.equal(await store.insert(OTHER), true);
    assert.deepEqual(await store.get(LATEST.artifactId, LATEST.id), LATEST);
    assert.deepEqual(await store.get(PINNED.artifactId, PINNED.id), PINNED);
    assert.deepEqual(await store.get(OTHER.artifactId, OTHER.id), OTHER);
    assert.deepEqual((await store.list(LATEST.artifactId)).map(({ id }) => id).sort(), [LATEST.id, PINNED.id]);

    assert.equal(await store.remove(PINNED.artifactId, PINNED.id), true);
    assert.equal(await store.remove(PINNED.artifactId, PINNED.id), false);
    assert.equal(await store.get(PINNED.artifactId, PINNED.id), null);
    assert.equal(await store.removeArtifact(LATEST.artifactId), 1);
    assert.equal(await store.removeArtifact(LATEST.artifactId), 0);
    assert.deepEqual(await store.list(LATEST.artifactId), []);
    assert.deepEqual(await store.get(OTHER.artifactId, OTHER.id), OTHER);
  });

  test(`[${name}] concurrent create of one ID never changes the winner`, async (t) => {
    const store = await make(t);
    const candidates = [LATEST, { ...LATEST, tokenDigest: 'b'.repeat(64) }];
    const inserted = await Promise.all(candidates.map((candidate) => store.insert(candidate)));
    assert.equal(inserted.filter(Boolean).length, 1);
    const winner = candidates[inserted.indexOf(true)];
    assert.deepEqual(await store.get(LATEST.artifactId, LATEST.id), winner);
    assert.equal(await store.insert({ ...LATEST, tokenDigest: 'c'.repeat(64) }), false);
    assert.deepEqual(await store.get(LATEST.artifactId, LATEST.id), winner);
  });
}

test('filesystem grant and revocation persist across independently opened adapters', async (t) => {
  const root = await tempRoot(t);
  assert.equal(await createFsEmbedGrantStore(root).insert(LATEST), true);
  assert.deepEqual(await createFsEmbedGrantStore(root).get(LATEST.artifactId, LATEST.id), LATEST);
  assert.equal(await createFsEmbedGrantStore(root).remove(LATEST.artifactId, LATEST.id), true);
  assert.equal(await createFsEmbedGrantStore(root).get(LATEST.artifactId, LATEST.id), null);
});

test('Postgres grant rows remain inaccessible to a non-owner client role', async (t) => {
  const { pool, db } = await pgliteDb();
  t.after(() => db.close());
  await db.exec(EMBED_GRANT_SCHEMA_SQL);
  const store = createPostgresAdapter(pool).embeds;
  assert.equal(await store.insert(LATEST), true);
  await db.exec('create role embed_reader; grant select on artifact_embed_grant to embed_reader; set role embed_reader');
  assert.deepEqual(await store.list(LATEST.artifactId), []);
  await db.exec('reset role');
  assert.deepEqual(await store.get(LATEST.artifactId, LATEST.id), LATEST);
});
