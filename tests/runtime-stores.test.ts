/**
 * The native Postgres and Supabase stores for ADR 0007 (grants, documents, the runtime declaration),
 * on real Postgres (PGlite). The conformance suite holds them to the shared port contract; this file
 * covers what is specific to them: that SQL and the application's evaluator agree, atomic batches,
 * the upgrade path from the previous schema, and the Supabase lockdown.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createPostgresAdapter, type PgLike } from '../src/adapters/postgres/index.ts';
import { createSupabaseAdapter, SUPABASE_ANALYTICS_SCHEMA_SQL, SUPABASE_COLLABORATION_SCHEMA_SQL, SUPABASE_CORE_RPC_NAMES, SUPABASE_RPC_NAMES, SUPABASE_SCHEMA_SQL, SUPABASE_UPLOAD_TICKETS_SCHEMA_SQL } from '../src/adapters/supabase/index.ts';
import { RUNTIME_ENTRY_NAMES, RUNTIME_SCHEMA_VERSION } from '../src/adapters/sql/runtime-schema.ts';
import { collectingEvents, nodeRuntime, systemClock } from '../src/adapters/runtime/node.ts';
import { createEventService, resolveActivity } from '../src/application/events.ts';
import { createMemoryAdapter } from '../src/adapters/memory/index.ts';
import { getArtifact, publishArtifact, shareArtifact, unshareArtifact, updateArtifact, type Deps } from '../src/application/artifacts.ts';
import { createDbService } from '../src/application/db.ts';
import { runQuery, type Clause, type Query } from '../src/domain/db/query.ts';
import type { Json, JsonObject, StoredDoc } from '../src/domain/db/document.ts';
import type { DocStore } from '../src/ports/index.ts';
import { freshPglite, freshSupabaseDb, PAGE, supabaseDb } from './helpers.ts';

/* ── the two native stores, behind one shape ─────────────────────────── */

interface Native {
  readonly name: string;
  readonly make: () => Promise<{ deps: Deps; docs: DocStore; grants: import('../src/ports/index.ts').GrantStore; calls: string[] }>;
}

const withDeps = (adapter: ReturnType<typeof createPostgresAdapter> | ReturnType<typeof createSupabaseAdapter>, calls: string[]) => ({
  deps: {
    store: adapter.store,
    bodies: adapter.bodies,
    comments: adapter.comments,
    runtime: nodeRuntime({ secret: 'test-secret-value-0123456789' }),
  } as Deps,
  docs: adapter.docs,
  grants: adapter.grants,
  calls,
});

let serverPool: (PgLike & { query(t: string): Promise<unknown> }) | undefined;

const natives: Native[] = [
  {
    name: 'postgres',
    async make() {
      const { pool } = await freshPglite();
      const calls: string[] = [];
      const spy: PgLike = {
        async query(text, values) {
          if (text.includes('artifactkit_doc_query')) {
            // name the bind values by the parameters they are bound to, so both adapters log the same shape
            const named: Record<string, unknown> = {};
            for (const m of text.matchAll(/(\w+) => \$(\d+)/g)) named[m[1] as string] = values?.[Number(m[2]) - 1];
            calls.push(JSON.stringify(named));
          }
          return pool.query(text, values);
        },
      };
      return withDeps(createPostgresAdapter(spy), calls);
    },
  },
  // The same suite against a server (real connections, real concurrency): ARTIFACTKIT_PG_URL=postgres://…
  ...(process.env.ARTIFACTKIT_PG_URL
    ? [
        {
          name: 'postgres (server)',
          async make() {
            const url = process.env.ARTIFACTKIT_PG_URL as string;
            const pg = (await import('pg')) as unknown as { Pool: new (o: { connectionString: string }) => PgLike & { query(t: string): Promise<unknown> } };
            serverPool ??= new pg.Pool({ connectionString: url });
            const pool = serverPool;
            await pool.query(createPostgresAdapter(pool).schema);
            await pool.query('truncate artifact_meta, artifact_version, artifact_share, comment_thread, comment, artifact_grant, artifact_document');
            const calls: string[] = [];
            const spy: PgLike = {
              async query(text, values) {
                if (text.includes('artifactkit_doc_query')) {
                  const named: Record<string, unknown> = {};
                  for (const m of text.matchAll(/(\w+) => \$(\d+)/g)) named[m[1] as string] = values?.[Number(m[2]) - 1];
                  calls.push(JSON.stringify(named));
                }
                return pool.query(text, values);
              },
            };
            return withDeps(createPostgresAdapter(spy), calls);
          },
        } as Native,
      ]
    : []),
  {
    name: 'supabase',
    async make() {
      const { client } = await freshSupabaseDb();
      const calls: string[] = [];
      const spy = {
        async rpc(fn: string, args?: Record<string, unknown>) {
          if (fn === 'artifactkit_doc_query') calls.push(JSON.stringify(args));
          return client.rpc(fn, args);
        },
      };
      return withDeps(createSupabaseAdapter(spy), calls);
    },
  },
];

const doc = (path: string, data: JsonObject, version = 1): StoredDoc => ({
  path,
  data,
  version,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  updatedBy: 'u',
});

for (const { name, make } of natives) {
  /* ── the runtime declaration ───────────────────────────────────────── */

  test(`[${name}] the artifact store keeps the runtime declaration, so publishing one is no longer refused`, async () => {
    const { deps } = await make();
    assert.equal(deps.store.capabilities.keepsRuntimeDeclaration, true);

    const { meta } = await publishArtifact(deps, {
      title: 'Declares', html: PAGE, owner: 'sean', capabilities: { db: {}, user: { scopes: ['profile'] } },
    });
    const read = (await getArtifact(deps, meta.id)).meta;
    assert.deepEqual(Object.keys(read.capabilities ?? {}).sort(), ['db', 'user']);
    assert.equal(read.contract, meta.contract);
    assert.ok(read.contract, 'a declaring page is pinned to a contract');

    // carried forward when an update says nothing, and across share/unshare (which rewrite metadata)
    await updateArtifact(deps, { id: meta.id, by: 'sean', expectedVersion: 1, html: PAGE.replace('Hello', 'Two') });
    assert.deepEqual(Object.keys((await getArtifact(deps, meta.id)).meta.capabilities ?? {}).sort(), ['db', 'user']);
    await shareArtifact(deps, { id: meta.id, by: 'sean' });
    await unshareArtifact(deps, { id: meta.id, by: 'sean' });
    assert.deepEqual(Object.keys((await getArtifact(deps, meta.id)).meta.capabilities ?? {}).sort(), ['db', 'user']);

    // replaced as a whole set, then cleared by {}
    await updateArtifact(deps, { id: meta.id, by: 'sean', expectedVersion: 2, capabilities: { db: {} } });
    assert.deepEqual(Object.keys((await getArtifact(deps, meta.id)).meta.capabilities ?? {}), ['db']);
    await updateArtifact(deps, { id: meta.id, by: 'sean', expectedVersion: 3, capabilities: {} });
    assert.deepEqual((await getArtifact(deps, meta.id)).meta.capabilities ?? {}, {});
  });

  test(`[${name}] an artifact that declares nothing reads back with no declaration keys, like memory`, async () => {
    const { deps } = await make();
    const memory = createMemoryAdapter();
    const memDeps = { store: memory.store, bodies: memory.bodies, comments: memory.comments, runtime: nodeRuntime({ secret: 'test-secret-value-0123456789' }) } as Deps;
    const a = (await getArtifact(deps, (await publishArtifact(deps, { title: 'T', html: PAGE, owner: 'sean' })).meta.id)).meta;
    const b = (await getArtifact(memDeps, (await publishArtifact(memDeps, { title: 'T', html: PAGE, owner: 'sean' })).meta.id)).meta;
    assert.equal('capabilities' in a, 'capabilities' in b);
    assert.equal('contract' in a, 'contract' in b);
  });

  /* ── atomic batch and conditional writes ───────────────────────────── */

  test(`[${name}] batch is all-or-nothing: a stale condition anywhere writes nothing`, async () => {
    const { docs } = await make();
    await docs.put('art_b', doc('c/keep', { v: 1 }, 1));
    const ok = await docs.batch!('art_b', [
      { op: 'put', doc: doc('c/new1', { v: 1 }) },
      { op: 'put', doc: doc('c/keep', { v: 2 }, 2), expectVersion: 7 }, // stale
      { op: 'put', doc: doc('c/new2', { v: 1 }) },
    ]);
    assert.equal(ok, false);
    assert.equal(await docs.get('art_b', 'c/new1'), null, 'the write before the failure was rolled back');
    assert.equal(await docs.get('art_b', 'c/new2'), null);
    assert.equal((await docs.get('art_b', 'c/keep'))?.version, 1);

    const good = await docs.batch!('art_b', [
      { op: 'put', doc: doc('c/new1', { v: 1 }), expectVersion: null },
      { op: 'put', doc: doc('c/keep', { v: 2 }, 2), expectVersion: 1 },
      { op: 'remove', path: 'c/never-existed' }, // an unconditional remove of nothing is not a failure
      { op: 'remove', path: 'c/new1', expectVersion: 1 },
    ]);
    assert.equal(good, true);
    assert.equal((await docs.get('art_b', 'c/keep'))?.version, 2);
    assert.equal(await docs.get('art_b', 'c/new1'), null, 'a later write of the batch sees an earlier one');
  });

  test(`[${name}] a create-only batch member loses to an existing document`, async () => {
    const { docs } = await make();
    await docs.put('art_b', doc('c/x', { v: 1 }));
    assert.equal(await docs.batch!('art_b', [{ op: 'put', doc: doc('c/y', {}), expectVersion: null }, { op: 'put', doc: doc('c/x', {}), expectVersion: null }]), false);
    assert.equal(await docs.get('art_b', 'c/y'), null);
  });

  test(`[${name}] racing conditional puts on one version: exactly one wins`, async () => {
    const { docs } = await make();
    await docs.put('art_r', doc('c/d', { v: 0 }, 1));
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => docs.put('art_r', doc('c/d', { v: i }, 2), { expectVersion: 1 })));
    assert.equal(results.filter(Boolean).length, 1);
    assert.equal((await docs.get('art_r', 'c/d'))?.version, 2);
  });

  test(`[${name}] a document the database cannot hold is refused up front, with nothing half-written`, async () => {
    const { docs } = await make();
    await assert.rejects(docs.put('art_n', doc('c/d', { s: 'a\u0000b' })), /U\+0000/);
    await assert.rejects(docs.put('art_n', doc('c/d', { 'k\u0000': 1 })), /U\+0000/);
    await assert.rejects(docs.put('art_n', doc('c/d', { s: '\ud800' })), /surrogate/);
    assert.equal(await docs.get('art_n', 'c/d'), null);
    // astral characters and combining marks are fine
    await docs.put('art_n', doc('c/ok', { s: '😀 é' }));
    assert.equal((await docs.get('art_n', 'c/ok'))?.data.s, '😀 é');
  });

  test(`[${name}] the store enforces the path grammar itself and cannot be steered by a field name`, async () => {
    const { docs } = await make();
    await assert.rejects(docs.put('a', doc('onlyacollection', {})), /collection/);
    await assert.rejects(docs.put('a', doc('a//b', {})), /empty segment/);
    await assert.rejects(docs.list('a', 'c/d'), /document/);
    await docs.put('a', doc('c/1', { n: 1 }));
    const hostile = `x'; drop table artifact_document; --`;
    const got = await docs.query!('a', 'c', { where: [{ field: hostile, op: '==', value: 1 }, { field: "n", op: '==', value: "1' or '1'='1" }] });
    assert.deepEqual(got.map((d) => d.path), []);
    assert.equal(await docs.count('a'), 1, 'the table is still there');
    await assert.rejects(docs.query!('a', 'c', { where: [{ field: 'n', op: 'like' as never, value: 1 }] }), /Unknown where operator/);
  });

  test(`[${name}] countIn counts one collection without reading it`, async () => {
    const { docs } = await make();
    await docs.put('a', doc('c/1', {}));
    await docs.put('a', doc('c/2', {}));
    await docs.put('a', doc('c/1/sub/9', {}));
    assert.equal(await docs.countIn!('a', 'c'), 2);
    assert.equal(await docs.countIn!('a', 'c/1/sub'), 1);
    assert.equal(await docs.countIn!('a', 'nope'), 0);
  });

  /* ── SQL and the evaluator agree ───────────────────────────────────── */

  test(`[${name}] property: pushed-down queries return what the application evaluator returns`, async () => {
    const seeds = Number(process.env.ARTIFACTKIT_PROP_SEEDS ?? 20);
    const perSeed = Number(process.env.ARTIFACTKIT_PROP_QUERIES ?? 40);
    let pushed = 0;
    let widened = 0;
    let pages = 0;

    for (let seed = 1; seed <= seeds; seed++) {
      const rng = mulberry32(seed * 7919);
      const { docs, calls } = await make();
      const written: StoredDoc[] = [];
      const count = 8 + Math.floor(rng() * 40);
      for (let i = 0; i < count; i++) {
        const d = doc(`items/${randomId(rng, i)}`, randomBody(rng));
        written.push(d);
        await docs.put('art_p', d);
      }
      // Read back what the database holds: jsonb does not keep key order, and the evaluator is
      // held to the same bytes the store would hand the application.
      const stored = await docs.list('art_p', 'items');
      assert.equal(stored.length, written.length);
      let rows = stored.map((s) => ({ id: s.path.slice(s.path.lastIndexOf('/') + 1), data: s.data, doc: s }));

      for (let q = 0; q < perSeed; q++) {
        let query = randomQuery(rng);
        const label = () => `[seed ${seed}, query ${q}] ${JSON.stringify(query)}`;
        const before = calls.length;
        // walk every page, as the application would, comparing page by page
        for (let page = 0; page < 60; page++) {
          const expected = runQuery(rows, query);
          const fromStore = await docs.query!('art_p', 'items', query);
          const second = runQuery(
            fromStore.map((s) => ({ id: s.path.slice(s.path.lastIndexOf('/') + 1), data: s.data, doc: s })),
            query,
          );
          assert.deepEqual(second.rows.map((r) => r.id), expected.rows.map((r) => r.id), `rows differ ${label()} page ${page}`);
          assert.deepEqual(second.nextCursor, expected.nextCursor, `next cursor differs ${label()} page ${page}`);
          pages++;
          const last = calls[calls.length - 1];
          const asked = last === undefined ? undefined : (JSON.parse(last) as Record<string, unknown>).p_limit;
          if (query.limit !== undefined && typeof asked === 'number' && asked < 1000) {
            assert.ok(fromStore.length <= query.limit + 2, `the limit was not pushed down ${label()}`);
          }
          if (!expected.nextCursor) break;
          query = { ...query, cursor: expected.nextCursor };
          // Ordinary mutations between pages: the row the cursor points at is deleted or rewritten. The
          // store and the evaluator must still agree on where the next page starts.
          const lastId = expected.nextCursor.id;
          const roll = rng();
          if (roll < 0.25) {
            await docs.remove('art_p', `items/${lastId}`);
            rows = rows.filter((r) => r.id !== lastId);
          } else if (roll < 0.4) {
            const fresh = doc(`items/${lastId}`, randomBody(rng), 2);
            await docs.put('art_p', fresh);
            const [back] = (await docs.list('art_p', 'items')).filter((d) => d.path === fresh.path);
            rows = rows.map((r) => (r.id === lastId && back ? { id: r.id, data: back.data, doc: back } : r));
          }
        }
        for (const c of calls.slice(before)) {
          const limit = (JSON.parse(c) as Record<string, unknown>).p_limit;
          if (typeof limit === 'number' && limit < 1000) pushed++;
          else widened++;
        }
      }
    }
    assert.ok(pages > seeds * perSeed, 'pagination was exercised');
    assert.ok(pushed > widened, `most queries should be answered in SQL (pushed ${pushed}, widened ${widened})`);
  });

  test(`[${name}] a cursor whose document was deleted resumes by value, like the evaluator`, async () => {
    const { docs } = await make();
    for (const [id, n] of [['a', 1], ['b', 2], ['c', 2], ['d', 2], ['e', 3]] as const) await docs.put('art_c', doc(`items/${id}`, { n }));
    const query: Query = { where: [], orderBy: { field: 'n', dir: 'asc' }, limit: 2 };
    const first = runQuery(asRows(await docs.query!('art_c', 'items', query)), query);
    assert.deepEqual(first.rows.map((r) => r.id), ['a', 'b']);
    // ties on n=2: the page boundary sits inside them; the cursor row then disappears
    await docs.remove('art_c', 'items/b');
    const next: Query = { ...query, cursor: first.nextCursor! };
    const reference = runQuery(asRows(await docs.list('art_c', 'items')), next);
    const got = runQuery(asRows(await docs.query!('art_c', 'items', next)), next);
    assert.deepEqual(got.rows.map((r) => r.id), reference.rows.map((r) => r.id));
  });

  test(`[${name}] a cursor resumes by sort tuple: ties by id, rows without the field last, null apart from missing, deleted or unordered cursors`, async () => {
    const { docs } = await make();
    const seed: [string, JsonObject][] = [['a', { n: 1 }], ['b', { n: 2 }], ['c', { n: 2 }], ['d', { n: 2 }], ['e', { n: null }], ['f', {}], ['g', { n: null }], ['h', {}]];
    for (const [id, data] of seed) await docs.put('art_t', doc(`items/${id}`, data));
    const rowsOf = async () => asRows(await docs.list('art_t', 'items'));
    for (const dir of ['asc', 'desc'] as const) {
      for (const dropCursorRow of [false, true]) {
        const art = `art_t_${dir}_${dropCursorRow}`; // one database per artifact, so each scenario starts clean
        for (const [id, data] of seed) await docs.put(art, doc(`items/${id}`, data));
        const query: Query = { where: [], orderBy: { field: 'n', dir }, limit: 2 };
        const seen: string[] = [];
        let cursor: Query['cursor'];
        for (let i = 0; i < 12; i++) {
          const q: Query = cursor ? { ...query, cursor } : query;
          const rows = asRows(await docs.list(art, 'items'));
          const expected = runQuery(rows, q);
          const got = runQuery(asRows(await docs.query!(art, 'items', q)), q);
          assert.deepEqual(got.rows.map((r) => r.id), expected.rows.map((r) => r.id), `${dir} drop=${dropCursorRow} page ${i}`);
          assert.deepEqual(got.nextCursor, expected.nextCursor);
          seen.push(...got.rows.map((r) => r.id));
          cursor = got.nextCursor;
          if (!cursor) break;
          if (dropCursorRow) {
            await docs.remove(art, `items/${cursor.id}`); // the row just shown disappears between pages
          }
        }
        assert.equal(new Set(seen).size, seen.length, `no row is served twice (${dir}, drop=${dropCursorRow})`);
        assert.ok(seen.length >= seed.length - (dropCursorRow ? 3 : 0), `no row is skipped (${dir}, drop=${dropCursorRow}): ${seen.join('')}`);
      }
    }
    // unordered: resumes by id even though the cursor row is gone
    const unordered: Query = { where: [], limit: 3 };
    const first = runQuery(await rowsOf(), unordered);
    await docs.remove('art_t', `items/${first.nextCursor!.id}`);
    const next: Query = { ...unordered, cursor: first.nextCursor! };
    const got = runQuery(asRows(await docs.query!('art_t', 'items', next)), next);
    assert.deepEqual(got.rows.map((r) => r.id), ['d', 'e', 'f'], 'unordered resume starts after the removed row\'s id, not at the top');
  });

  test(`[${name}] clauses SQL cannot answer exactly (objects, ordered arrays) fall back and still agree`, async () => {
    const { docs, calls } = await make();
    await docs.put('art_f', doc('items/a', { o: { x: 1, y: 2 }, t: [{ k: 1 }], n: 5 }));
    await docs.put('art_f', doc('items/b', { o: { y: 2, x: 1 }, t: [{ k: 2 }], n: 4 }));
    await docs.put('art_f', doc('items/c', { o: { x: 9 }, t: [[1, 2]], n: 3 }));
    const stored = asRows(await docs.list('art_f', 'items'));
    for (const query of [
      { where: [{ field: 'o', op: '==', value: { x: 1, y: 2 } }] },
      { where: [{ field: 't', op: 'array-contains', value: { k: 1 } }] },
      { where: [], orderBy: { field: 'o', dir: 'asc' } },
      { where: [{ field: 'n', op: '>', value: 3 }], orderBy: { field: 't', dir: 'desc' }, limit: 1 },
    ] as Query[]) {
      const expected = runQuery(stored, query);
      const got = runQuery(asRows(await docs.query!('art_f', 'items', query)), query);
      assert.deepEqual(got.rows.map((r) => r.id), expected.rows.map((r) => r.id), JSON.stringify(query));
    }
    assert.ok(calls.length >= 4);
  });

  test(`[${name}] a collection past the scan cap is resource_exhausted, not silently truncated`, async () => {
    const { client } = await (name === 'supabase' ? freshSupabaseDb() : Promise.resolve({ client: null }));
    const small =
      name === 'supabase'
        ? createSupabaseAdapter(client!, { maxDocsPerCollection: 3 })
        : createPostgresAdapter((await freshPglite()).pool, { maxDocsPerCollection: 3 });
    for (const id of ['a', 'b', 'c', 'd']) await small.docs.put('art_x', doc(`items/${id}`, { o: { id } }));
    await assert.rejects(
      small.docs.query!('art_x', 'items', { where: [{ field: 'o', op: '==', value: { id: 'a' } }] }),
      (error: { code?: string }) => error.code === 'resource_exhausted',
    );
    assert.equal(small.docs.capabilities.maxDocsPerCollection, 3);
  });

  test(`[${name}] through the db service: paging a collection with ties matches the in-memory store`, async () => {
    const native = await make();
    const memory = createMemoryAdapter();
    const clock = { now: () => new Date('2026-01-01T00:00:00.000Z') };
    const actor = { artifactId: 'art_s', principalId: 'owner', level: 'owner' as const, rules: [] };
    const services = [createDbService({ docs: native.docs, clock }), createDbService({ docs: memory.docs, clock })];
    for (const svc of services) {
      for (let i = 0; i < 23; i++) await svc.set(actor, `items/i${String(i).padStart(2, '0')}`, { n: i % 4, tag: i % 2 ? ['odd'] : ['even'] });
    }
    for (const q of [
      { orderBy: { field: 'n', dir: 'desc' }, limit: 5 },
      { where: [{ field: 'tag', op: 'array-contains', value: 'odd' }], orderBy: { field: 'n', dir: 'asc' }, limit: 4 },
      { where: [{ field: 'n', op: 'in', value: [1, 3] }], limit: 3 },
    ] as unknown[]) {
      const collected = [] as string[][];
      for (const svc of services) {
        const ids: string[] = [];
        let cursor: unknown;
        for (let i = 0; i < 20; i++) {
          const page = await svc.query(actor, 'items', { ...(q as object), ...(cursor ? { cursor } : {}) });
          ids.push(...page.docs.map((d) => d.id));
          cursor = page.nextCursor;
          if (!cursor) break;
        }
        collected.push(ids);
      }
      assert.deepEqual(collected[0], collected[1], JSON.stringify(q));
    }
  });
}

/* ── grants ──────────────────────────────────────────────────────────── */

for (const { name, make } of natives) {
  test(`[${name}] grants keep an email as granted and match it case-insensitively, per artifact`, async () => {
    const { grants } = await make();
    const base = { createdAt: '2026-01-01T00:00:00.000Z', createdBy: 'owner' };
    await grants.put({ ...base, artifactId: 'a1', subject: { kind: 'email', email: 'Bob@Example.com' }, level: 'view' });
    await grants.put({ ...base, artifactId: 'a2', subject: { kind: 'email', email: 'bob@example.com' }, level: 'admin' });
    assert.deepEqual((await grants.list('a1')).map((g) => g.subject), [{ kind: 'email', email: 'Bob@Example.com' }]);
    await grants.put({ ...base, artifactId: 'a1', subject: { kind: 'email', email: 'BOB@example.com' }, level: 'interact' });
    const listed = await grants.list('a1');
    assert.equal(listed.length, 1);
    assert.equal(listed[0]!.level, 'interact');
    assert.equal((await grants.list('a2'))[0]!.level, 'admin', 'artifacts are separate');
  });
}

/* ── upgrade from the previous schema ────────────────────────────────── */

const fixture = (file: string) => readFileSync(new URL(`./fixtures/${file}`, import.meta.url), 'utf8');

test('postgres: the current schema applies over the previous version, keeps its rows, and is idempotent', async () => {
  const { PGlite } = await import('@electric-sql/pglite');
  const db = new PGlite();
  const pool: PgLike = {
    async query(text, values) {
      const r = await db.query(text, values ? [...values] : []);
      return { rows: r.rows as Record<string, unknown>[], rowCount: r.affectedRows ?? r.rows.length };
    },
  };
  await db.exec(fixture('schema-v1-postgres.sql'));
  await db.exec(
    `insert into artifact_meta (id, title, description, owner, version, created_at, updated_at)
     values ('art_old0000000000000', 'Old', '', 'sean', 1, now(), now());
     insert into artifact_version (artifact_id, version, body, bytes, created_by, created_at)
     values ('art_old0000000000000', 1, '${PAGE}', ${PAGE.length}, 'sean', now());`,
  );
  const adapter = createPostgresAdapter(pool);
  await db.exec(adapter.schema);
  await db.exec(adapter.schema);

  const old = await adapter.store.get('art_old0000000000000' as never);
  assert.equal(old?.title, 'Old');
  assert.equal('capabilities' in (old ?? {}), false, 'an old row has no declaration');
  assert.equal(await adapter.bodies.get('art_old0000000000000/1'), PAGE);

  // the old row can now take a declaration, and a new one works
  const deps = { store: adapter.store, bodies: adapter.bodies, comments: adapter.comments, runtime: nodeRuntime({ secret: 'test-secret-value-0123456789' }) } as Deps;
  await updateArtifact(deps, { id: 'art_old0000000000000', by: 'sean', expectedVersion: 1, capabilities: { db: {} } });
  assert.deepEqual(Object.keys((await getArtifact(deps, 'art_old0000000000000')).meta.capabilities ?? {}), ['db']);
  assert.equal(await adapter.docs.put('art_old0000000000000', doc('c/d', { ok: true })), true);
  await adapter.grants.put({ artifactId: 'art_old0000000000000', subject: { kind: 'link' }, level: 'view', createdAt: 't', createdBy: 'sean' });
});

test('postgres: a binary from before this change keeps working against the upgraded schema and leaves declarations alone', async () => {
  const { pool, db } = await freshPglite();
  const adapter = createPostgresAdapter(pool);
  const deps = { store: adapter.store, bodies: adapter.bodies, comments: adapter.comments, runtime: nodeRuntime({ secret: 'test-secret-value-0123456789' }) } as Deps;
  const { meta } = await publishArtifact(deps, { title: 'Declares', html: PAGE, owner: 'sean', capabilities: { db: {} } });
  // what the previous adapter ran on a share/unshare: it names neither new column
  await db.query(`update artifact_meta set title = $2, version = $3, share_token = $4, updated_at = $5 where id = $1`, [meta.id, 'Renamed', 1, null, new Date().toISOString()]);
  assert.deepEqual(Object.keys((await getArtifact(deps, meta.id)).meta.capabilities ?? {}), ['db']);
  await db.query(
    `insert into artifact_meta (id, title, description, owner, version, share_token, created_at, updated_at) values ('art_prev','P','','sean',1,null,now(),now())`,
  );
  assert.equal('capabilities' in ((await adapter.store.get('art_prev' as never)) ?? {}), false);
});

test('postgres: against an unmigrated database the error says to run the schema', async () => {
  const { PGlite } = await import('@electric-sql/pglite');
  const db = new PGlite();
  await db.exec(fixture('schema-v1-postgres.sql'));
  const adapter = createPostgresAdapter({
    async query(text, values) {
      const r = await db.query(text, values ? [...values] : []);
      return { rows: r.rows as Record<string, unknown>[], rowCount: r.affectedRows ?? r.rows.length };
    },
  });
  await assert.rejects(adapter.store.get('art_x' as never), /out of date.*adapter\.schema/s);
  await assert.rejects(adapter.docs.get('a', 'c/d'), /out of date|not installed/);
});

async function supabaseV1() {
  const { PGlite } = await import('@electric-sql/pglite');
  const db = new PGlite();
  await db.exec(`
    create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
    grant usage on schema public to anon, authenticated, service_role;
  `);
  await db.exec(fixture('schema-v1-supabase.sql'));
  return db;
}

test('supabase: the current migration applies over the previous version, keeps its rows, and is idempotent', async () => {
  const db = await supabaseV1();
  await db.exec(
    `insert into artifactkit.artifact_meta (id, title, description, owner, version, created_at, updated_at)
     values ('art_old0000000000000', 'Old', '', 'sean', 1, now(), now());
     insert into artifactkit.artifact_version (artifact_id, version, body, bytes, created_by, created_at)
     values ('art_old0000000000000', 1, '${PAGE}', ${PAGE.length}, 'sean', now());`,
  );
  await db.exec(SUPABASE_SCHEMA_SQL);
  await db.exec(SUPABASE_SCHEMA_SQL);
  const client = rpcClient(db, 'service_role');
  const adapter = createSupabaseAdapter(client);
  const old = await adapter.store.get('art_old0000000000000' as never);
  assert.equal(old?.title, 'Old');
  assert.equal('capabilities' in (old ?? {}), false);
  const deps = { store: adapter.store, bodies: adapter.bodies, comments: adapter.comments, runtime: nodeRuntime({ secret: 'test-secret-value-0123456789' }) } as Deps;
  await updateArtifact(deps, { id: 'art_old0000000000000', by: 'sean', expectedVersion: 1, capabilities: { db: {} } });
  assert.deepEqual(Object.keys((await getArtifact(deps, 'art_old0000000000000')).meta.capabilities ?? {}), ['db']);

  // a caller from before the change sends no declaration keys: the stored one must survive
  const res = await client.rpc('artifactkit_put', {
    p_meta: { id: 'art_old0000000000000', title: 'Renamed', description: '', owner: 'sean', version: 2, share_token: null, created_at: new Date().toISOString(), updated_at: new Date().toISOString() },
    p_mode: 'replace',
    p_expect_version: null,
    p_versions: [],
  });
  assert.equal(res.error, null);
  assert.deepEqual(Object.keys((await getArtifact(deps, 'art_old0000000000000')).meta.capabilities ?? {}), ['db']);
});

test('supabase: an adapter newer than the installed schema refuses to drop a declaration silently', async () => {
  const db = await supabaseV1();
  const adapter = createSupabaseAdapter(rpcClient(db, 'service_role'));
  const deps = { store: adapter.store, bodies: adapter.bodies, comments: adapter.comments, runtime: nodeRuntime({ secret: 'test-secret-value-0123456789' }) } as Deps;
  await assert.rejects(
    publishArtifact(deps, { title: 'Declares', html: PAGE, owner: 'sean', capabilities: { db: {} } }),
    (error: { code?: string; message: string }) => error.code === 'unsupported' && /SUPABASE_SCHEMA_SQL/.test(error.message),
  );
  const rows = await db.query<{ n: number }>('select count(*)::int as n from artifactkit.artifact_meta');
  assert.equal(rows.rows[0]!.n, 0, 'nothing was written');
  // a page that declares nothing still publishes on the old schema
  await publishArtifact(deps, { title: 'Plain', html: PAGE, owner: 'sean' });
});

test('explicit activity on legacy Supabase keeps writes and telemetry, and distinguishes a provider outage', async () => {
  const db = await supabaseV1();
  try {
    const client = rpcClient(db, 'service_role');
    let offline = false;
    const adapter = createSupabaseAdapter({
      async rpc(fn, args) {
        if (offline) return { data: null, error: { code: '08006', message: 'connection lost' } };
        assert.notEqual(fn, 'artifactkit_append_events', 'a known legacy schema has no append RPC');
        return client.rpc(fn, args);
      },
    });
    const downstream = collectingEvents();
    const events = createEventService({ log: adapter.events, clock: systemClock, downstream });
    const deps = { ...adapter, events, runtime: nodeRuntime({ secret: 'test-secret-value-0123456789', events }) };
    const page = { title: 'Legacy', html: PAGE, owner: 'owner' };
    const first = await publishArtifact(deps, page);
    assert.equal((await getArtifact(deps, first.meta.id)).meta.title, page.title);
    assert.equal(await resolveActivity(deps), undefined);
    await assert.rejects(events.since({ artifactId: first.meta.id, after: 0 }), /does not support live activity/);

    // The native-store schema is installed but the v3 event log is absent.
    await db.exec(SUPABASE_SCHEMA_SQL);
    await db.exec(`create or replace function public.artifactkit_schema_version() returns integer language sql
      stable security invoker set search_path = '' as 'select 2';
      drop function public.artifactkit_append_events(jsonb);`);
    await updateArtifact(deps, { id: first.meta.id, expectedVersion: 1, by: 'owner', title: 'v2' });
    assert.equal((await getArtifact(deps, first.meta.id)).meta.title, 'v2');
    assert.equal(await resolveActivity(deps), undefined);
    assert.deepEqual(downstream.seen.map(e => e.type), ['artifact.published', 'artifact.updated']);

    offline = true;
    await assert.rejects(events.publish([{ type: 'artifact.shared', id: first.meta.id, by: 'owner' }]), /connection lost/);
    await assert.rejects(resolveActivity(deps), /connection lost/);
    assert.equal(downstream.seen.length, 2);
  } finally {
    await db.close();
  }
});

test('a running Supabase adapter discovers a new activity migration and propagates provider outages', async () => {
  const db = await supabaseV1();
  try {
    const client = rpcClient(db, 'service_role');
    let calls = 0;
    const adapter = createSupabaseAdapter({
      async rpc(fn, args) {
        if (fn === 'artifactkit_schema_version' && ++calls === 1) return { data: null, error: { code: '08006', message: 'connection lost' } };
        return client.rpc(fn, args);
      },
    });
    await assert.rejects(adapter.events.available(), /connection lost/);
    assert.equal(await adapter.events.available(), false);
    await db.exec(SUPABASE_SCHEMA_SQL);
    assert.equal(await adapter.events.available(), true);
    assert.equal(await adapter.store.mutationLog!(), adapter.events);
    assert.equal(calls, 3, 'only the successful modern schema probe may be cached');
  } finally {
    await db.close();
  }
});

/** The RPC surface under one role, as PostgREST does it (see tests/helpers.ts). */
function rpcClient(db: import('@electric-sql/pglite').PGlite, role: string) {
  return {
    async rpc(fn: string, args: Record<string, unknown> = {}) {
      const names = Object.keys(args);
      const isJson = (value: unknown) => value !== null && typeof value === 'object';
      const params = names.map((n, i) => `${n} => $${i + 1}${isJson(args[n]) ? '::jsonb' : ''}`);
      const values = names.map((n) => (isJson(args[n]) ? JSON.stringify(args[n]) : args[n]));
      try {
        const result = await db.transaction(async (tx) => {
          await tx.exec(`set local role ${role}`);
          return tx.query(`select public.${fn}(${params.join(', ')}) as result`, values);
        });
        return { data: (result.rows[0] as { result: unknown }).result ?? null, error: null };
      } catch (error) {
        const e = error as { message: string; code?: string };
        return { data: null, error: { message: e.message, ...(e.code ? { code: e.code } : {}) } };
      }
    },
  };
}

/* ── the Supabase migration, as a lockdown and as a mirror ───────────── */

test('supabase: the new entry points are SECURITY INVOKER, pinned, service_role-only, and take no SQL text', async () => {
  const { asRole, db } = await supabaseDb();
  for (const role of ['anon', 'authenticated']) {
    for (const fn of RUNTIME_ENTRY_NAMES) {
      const denied = await asRole(role).rpc(fn, fn.includes('grant') ? { p_artifact_id: 'x', p_subject: 'link' } : { p_artifact_id: 'x', p_path: 'a/b' });
      assert.match(denied.error?.message ?? 'no error', /permission denied|does not exist|function public\.artifactkit/i, `${role} must not run ${fn}`);
    }
    const denied = await asRole(role).rpc('artifactkit_doc_get', { p_artifact_id: 'x', p_path: 'a/b' });
    assert.match(denied.error?.message ?? '', /permission denied/i);
  }
  const ok = await asRole('service_role').rpc('artifactkit_schema_version', {});
  assert.equal(ok.data, 3);

  // helpers are private: in the artifactkit schema, not callable by API roles, and not in public
  const helpers = await db.query<{ proname: string; prosecdef: boolean; cfg: string[] | null }>(
    `select p.proname, p.prosecdef, p.proconfig as cfg from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'artifactkit'`,
  );
  assert.deepEqual(helpers.rows.map((h) => h.proname).sort(), ['doc_cmp', 'doc_in', 'doc_matches', 'doc_rank']);
  for (const h of helpers.rows) {
    assert.equal(h.prosecdef, false);
    assert.ok(h.cfg?.some((c) => c.startsWith('search_path=')));
  }
  for (const role of ['anon', 'authenticated']) {
    const can = await db.query<{ ok: boolean }>(`select has_function_privilege('${role}', 'artifactkit.doc_matches(jsonb, jsonb)', 'execute') as ok`);
    assert.equal(can.rows[0]!.ok, false);
    for (const table of ['artifact_grant', 'artifact_document']) {
      const priv = await db.query<{ ok: boolean }>(`select has_table_privilege('${role}', 'artifactkit.${table}', 'select') as ok`);
      assert.equal(priv.rows[0]!.ok, false, `${role} cannot read ${table}`);
    }
  }
  const rls = await db.query<{ relname: string; relrowsecurity: boolean }>(
    `select c.relname, c.relrowsecurity from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'artifactkit' and c.relkind = 'r' and c.relname in ('artifact_grant', 'artifact_document')`,
  );
  assert.equal(rls.rows.length, 2);
  assert.ok(rls.rows.every((r) => r.relrowsecurity));

  const args = await db.query<{ proname: string; args: string }>(
    `select p.proname, pg_get_function_arguments(p.oid) as args from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.proname like 'artifactkit\\_%'`,
  );
  assert.deepEqual(args.rows.map((r) => r.proname).sort(), [...SUPABASE_RPC_NAMES].sort());
  for (const r of args.rows) assert.doesNotMatch(r.args, /\b(sql|query|statement|command)\b/i, `${r.proname} takes no SQL text`);
});

test('supabase: the migration constant mirrors the generated schema (no drift between SQL and the adapters that call it)', () => {
  // every function the adapters can call exists in the migration, and the migration names nothing else
  const created = [...SUPABASE_SCHEMA_SQL.matchAll(/create or replace function public\.(artifactkit_\w+)\(/g)].map((m) => m[1]).sort();
  assert.deepEqual(created, [...SUPABASE_CORE_RPC_NAMES].sort());
  for (const name of SUPABASE_CORE_RPC_NAMES) {
    assert.match(SUPABASE_SCHEMA_SQL, new RegExp(`grant execute on function public\\.${name}\\(`), `${name} is granted to service_role`);
    assert.match(SUPABASE_SCHEMA_SQL, new RegExp(`revoke all on function public\\.${name}\\(`), `${name} is revoked from public`);
  }
  // The whole install: native stores, collaboration, analytics and upload tickets define exactly the documented surface, no overlap.
  const full = SUPABASE_SCHEMA_SQL + SUPABASE_COLLABORATION_SCHEMA_SQL + SUPABASE_ANALYTICS_SCHEMA_SQL + SUPABASE_UPLOAD_TICKETS_SCHEMA_SQL;
  const all = [...full.matchAll(/create or replace function public\.(artifactkit_\w+)\(/g)].map((m) => m[1]).sort();
  assert.deepEqual(all, [...SUPABASE_RPC_NAMES].sort());
  assert.equal(new Set(all).size, all.length, 'the four migrations define disjoint functions');
  const used = new Set([...readFileSync(new URL('../src/adapters/sql/rpc-stores.ts', import.meta.url), 'utf8').matchAll(/'(artifactkit_\w+)'/g)].map((m) => m[1]));
  for (const fn of used) assert.ok(RUNTIME_ENTRY_NAMES.includes(fn as never), `${fn} is called by the stores and defined by the schema`);
  // Bumped to 3 with `artifact_meta.share_password_hash`: an older write function would drop the
  // passphrase and leave a shared link silently open.
  assert.equal(RUNTIME_SCHEMA_VERSION, 3);
});

test('the postgres schema and the supabase migration define the same runtime functions', async () => {
  const { RUNTIME_SCHEMA_SQL } = await import('../src/adapters/postgres/index.ts');
  const pg = [...RUNTIME_SCHEMA_SQL.matchAll(/create or replace function (artifactkit_\w+)\(/g)].map((m) => m[1]);
  assert.ok(RUNTIME_ENTRY_NAMES.every((n) => pg.includes(n)));
});

test('postgres: the GIN index is usable for the containment prefilter, and the parent index for collection reads', async () => {
  const { pool, db } = await freshPglite();
  const adapter = createPostgresAdapter(pool);
  for (let i = 0; i < 30; i++) await adapter.docs.put('art_i', doc(`items/i${i}`, { n: i % 3, s: `v${i}` }));
  await db.exec('analyze artifact_document');
  const plan = async (sql: string) => (await db.query<Record<string, string>>(`explain ${sql}`)).rows.map((r) => Object.values(r)[0]).join('\n');
  await db.exec('set enable_seqscan = off');
  assert.match(await plan(`select 1 from artifact_document where data @> '{"n": 1}'::jsonb`), /artifact_document_data/);
  assert.match(await plan(`select 1 from artifact_document where artifact_id = 'art_i' and parent = 'items' order by id`), /artifact_document_(parent|pkey)/);
  await db.exec('reset enable_seqscan');
});

/* ── rollback blocks in the docs run ─────────────────────────────────── */

const rollbackBlock = (name: string): string => {
  const doc = readFileSync(new URL('../docs/native-stores.md', import.meta.url), 'utf8');
  const match = new RegExp('```sql ' + name + '\\n([\\s\\S]*?)```').exec(doc);
  assert.ok(match, `docs/native-stores.md has a "${name}" block`);
  return match[1] as string;
};

test('docs: the postgres rollback block removes exactly what step 5 added and leaves the previous schema working', async () => {
  const { PGlite } = await import('@electric-sql/pglite');
  const db = new PGlite();
  const pool: PgLike = {
    async query(text, values) {
      const r = await db.query(text, values ? [...values] : []);
      return { rows: r.rows as Record<string, unknown>[], rowCount: r.affectedRows ?? r.rows.length };
    },
  };
  await db.exec(createPostgresAdapter(pool).schema);
  await db.exec(rollbackBlock('rollback-postgres'));
  const left = await db.query<{ n: number }>(`select count(*)::int as n from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname like 'artifactkit\\_%'`);
  assert.equal(left.rows[0]!.n, 0, 'every function step 5 added is gone');
  const tables = await db.query<{ t: string }>(`select table_name as t from information_schema.tables where table_schema = 'public' order by 1`);
  // `artifact_invite` and `artifact_view` are ADR 0009's, not step 5's: this block must leave them alone, and
  // a deployment removing them uses the invites block documented beside it.
  assert.deepEqual(tables.rows.map((r) => r.t), ['artifact_events', 'artifact_invite', 'artifact_meta', 'artifact_share', 'artifact_state', 'artifact_upload_ticket', 'artifact_version', 'artifact_view', 'comment', 'comment_thread']);
  const cols = await db.query<{ c: string }>(`select column_name as c from information_schema.columns where table_name = 'artifact_meta'`);
  assert.equal(cols.rows.some((r) => r.c === 'capabilities' || r.c === 'contract'), false);
  // and the previous release's own schema applies cleanly over what is left
  await db.exec(fixture('schema-v1-postgres.sql'));
});

test('docs: the supabase rollback block, after the previous schema is restored, leaves the previous release working', async () => {
  const { PGlite } = await import('@electric-sql/pglite');
  const db = new PGlite();
  await db.exec(`
    create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
    grant usage on schema public to anon, authenticated, service_role;
  `);
  await db.exec(SUPABASE_SCHEMA_SQL);
  await db.exec(fixture('schema-v1-supabase.sql')); // step 1 of the documented rollback: restore get/put
  await db.exec(rollbackBlock('rollback-supabase'));
  const fns = await db.query<{ proname: string }>(`select p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname in ('public', 'artifactkit') and (p.proname like 'artifactkit\\_%' or p.proname like 'doc\\_%')`);
  assert.deepEqual(fns.rows.map((r) => r.proname).sort(), SUPABASE_CORE_RPC_NAMES.filter((n) => !RUNTIME_ENTRY_NAMES.includes(n as never) && !['artifactkit_append_events', 'artifactkit_read_events', 'artifactkit_write_events'].includes(n)).sort());
  const tables = await db.query<{ t: string }>(`select table_name as t from information_schema.tables where table_schema = 'artifactkit' order by 1`);
  assert.equal(tables.rows.length, 5);
  const client = rpcClient(db, 'service_role');
  const meta = { id: 'art_roll0000000000000', title: 'R', description: '', owner: 'sean', version: 1, share_token: null, created_at: new Date().toISOString(), updated_at: new Date().toISOString() };
  const put = await client.rpc('artifactkit_put', { p_meta: meta, p_mode: 'create', p_expect_version: null, p_versions: [{ version: 1, body: PAGE, bytes: PAGE.length, created_by: 'sean', created_at: meta.created_at }] });
  assert.equal(put.error, null);
  const got = await client.rpc('artifactkit_get', { p_id: meta.id });
  assert.equal((got.data as { title: string }).title, 'R');
});

/* ── helpers: a seeded generator ─────────────────────────────────────── */

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Rng = () => number;
const pick = <T>(rng: Rng, items: readonly T[]): T => items[Math.floor(rng() * items.length)] as T;

const NUMBERS = [0, 1, 2, 3, -1, 2.5, 10, 1e21, 0.1, -0.5, 7];
const STRINGS = ['', 'a', 'B', 'b', 'abc', 'Abd', 'zed', 'é', 'ß', 'z', '10', '2', '😀', '￿', 'a b'];
const TAGS = ['x', 'y', 'z', 1, 2, true, null];

const randomId = (rng: Rng, i: number): string => `${pick(rng, ['a', 'B', 'c', '_', 'Z', '~', '9'])}${pick(rng, ['', '.', '-', ':', '+'])}${i}`;

function scalar(rng: Rng): Json {
  const r = rng();
  if (r < 0.4) return pick(rng, NUMBERS);
  if (r < 0.75) return pick(rng, STRINGS);
  if (r < 0.9) return rng() < 0.5;
  return null;
}

function randomBody(rng: Rng): JsonObject {
  const body: JsonObject = {};
  if (rng() < 0.85) body.n = pick(rng, NUMBERS);
  if (rng() < 0.85) body.s = pick(rng, STRINGS);
  if (rng() < 0.6) body.b = rng() < 0.5;
  if (rng() < 0.7) body.t = Array.from({ length: Math.floor(rng() * 4) }, () => pick(rng, TAGS));
  if (rng() < 0.6) body.m = scalar(rng); // mixed types in one field
  if (rng() < 0.12) body.o = { k: pick(rng, NUMBERS), z: pick(rng, STRINGS) }; // an object-valued field
  if (rng() < 0.08) body.t = [{ q: 1 }];
  if (rng() < 0.05) body.m = pick(rng, [[1, 2], [], { a: 1 }]) as Json;
  if (rng() < 0.2) body['odd.field name'] = scalar(rng);
  return body;
}

const FIELDS = ['n', 's', 'b', 't', 'm', 'o', 'absent', 'odd.field name'];

function randomClause(rng: Rng): Clause {
  const field = pick(rng, FIELDS);
  const op = pick(rng, ['==', '==', '!=', '<', '<=', '>', '>=', 'in', 'not-in', 'array-contains'] as const);
  if (op === 'in' || op === 'not-in') return { field, op, value: Array.from({ length: 1 + Math.floor(rng() * 4) }, () => scalar(rng)) };
  if (op === 'array-contains') return { field, op, value: pick(rng, TAGS) };
  if (rng() < 0.04) return { field, op, value: pick(rng, [[1, 2], { k: 1, z: 'a' }, ['x']]) as Json }; // exercises the fallback
  return { field, op, value: scalar(rng) };
}

function randomQuery(rng: Rng): Query {
  const where = Array.from({ length: Math.floor(rng() * 4) }, () => randomClause(rng));
  const query: { where: Clause[]; orderBy?: { field: string; dir: 'asc' | 'desc' }; limit?: number } = { where };
  if (rng() < 0.6) query.orderBy = { field: pick(rng, FIELDS), dir: pick(rng, ['asc', 'desc'] as const) };
  if (rng() < 0.7) query.limit = 1 + Math.floor(rng() * 9);
  return query;
}

function asRows(docs: StoredDoc[]) {
  return docs.map((d) => ({ id: d.path.slice(d.path.lastIndexOf('/') + 1), data: d.data, doc: d }));
}
