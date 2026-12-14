import { createMemoryAdapter } from '../src/adapters/memory/index.ts';
import { createFsAdapter } from '../src/adapters/fs/index.ts';
import { collectingEvents, hmacSigner, nodeRuntime, randomIds } from '../src/adapters/runtime/node.ts';
import { createEventService } from '../src/application/events.ts';
import { createWebhookService } from '../src/application/webhooks.ts';
import { createMemorySubscriptionStore } from '../src/adapters/memory/subscriptions.ts';
import { createInProcessSender } from '../src/adapters/webhook/in-process.ts';
import type { Deps } from '../src/application/artifacts.ts';
import { createKvAdapter, type KVNamespaceLike } from '../src/adapters/cloudflare/kv.ts';
import { createPostgresAdapter, type PgLike } from '../src/adapters/postgres/index.ts';
import { createSupabaseAdapter, type SupabaseLike } from '../src/adapters/supabase/index.ts';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const PAGE = '<!doctype html><html><head><title>T</title></head><body><h1>Hello</h1><p>World</p></body></html>';

export interface Harness {
  readonly deps: Deps;
  readonly events: ReturnType<typeof collectingEvents>;
  /** Webhook deliveries this harness sent, for assertions. */
  readonly deliveries: { url: string; body: string; kind: string }[];
  readonly root?: string;
}

/** Every harness gets webhooks pointed at a recorder instead of the network. */
function webhooksFor(log: Parameters<typeof createWebhookService>[0]['log']) {
  const deliveries: { url: string; body: string; kind: string }[] = [];
  const subscriptions = createMemorySubscriptionStore();
  const sender = createInProcessSender({
    fetch: (async (url: string, init: { body: string; headers: Record<string, string> }) => {
      deliveries.push({ url: String(url), body: init.body, kind: init.headers['x-artifactkit-event'] ?? '' });
      return { ok: true, status: 200 } as Response;
    }) as unknown as typeof fetch,
  });
  const service = createWebhookService({
    subscriptions,
    log,
    sender,
    runtime: { now: () => new Date(), ids: randomIds },
  });
  return { service, deliveries };
}

export async function memoryHarness(): Promise<Harness> {
  const adapter = createMemoryAdapter();
  const events = collectingEvents();
  const clock = { now: () => new Date() };
  const log = createEventService({ log: adapter.events, clock, downstream: events });
  const { service: webhooks, deliveries } = webhooksFor(adapter.events);
  const deps: Deps = {
    store: adapter.store,
    bodies: adapter.bodies,
    comments: adapter.comments,
    state: adapter.state,
    access: adapter.access,
    events: log,
    webhooks,
    caps: { grants: adapter.grants, docs: adapter.docs },
    invites: adapter.invites,
    runtime: nodeRuntime({ secret: 'test-secret-value-0123456789', events: log }),
  };
  return { deps, events, deliveries };
}

export async function fsHarness(): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), 'artifactkit-'));
  const adapter = createFsAdapter(root);
  const events = collectingEvents();
  const clock = { now: () => new Date() };
  const log = createEventService({ log: adapter.events, clock, downstream: events });
  const { service: webhooks, deliveries } = webhooksFor(adapter.events);
  const deps: Deps = {
    store: adapter.store,
    bodies: adapter.bodies,
    comments: adapter.comments,
    state: adapter.state,
    events: log,
    webhooks,
    caps: { grants: adapter.grants, docs: adapter.docs },
    runtime: nodeRuntime({ secret: 'test-secret-value-0123456789', events: log }),
  };
  return { deps, events, deliveries, root };
}

export async function kvHarness(): Promise<Harness> {
  const events = collectingEvents();
  const kv = createKvAdapter(fakeKv());
  const deps: Deps = {
    store: kv.store,
    bodies: kv.bodies,
    comments: kv.comments,
    state: kv.state,
    runtime: { now: () => new Date(), ids: randomIds, signer: hmacSigner('test-secret-value-0123456789'), events },
  };
  return { deps, events, deliveries: [] };
}

/** A KVNamespace standing in for Workers KV: eventual consistency modelled only where it matters. */
export function fakeKv(): KVNamespaceLike {
  const map = new Map<string, string>();
  return {
    async get(key) {
      return map.get(key) ?? null;
    },
    async put(key, value) {
      map.set(key, value);
    },
    async delete(key) {
      map.delete(key);
    },
    async list(options) {
      const prefix = options?.prefix ?? '';
      const limit = options?.limit ?? 1000;
      const names = [...map.keys()].filter((k) => k.startsWith(prefix)).sort();
      const start = options?.cursor ? Number(options.cursor) : 0;
      const page = names.slice(start, start + limit);
      const next = start + page.length;
      return {
        keys: page.map((name) => ({ name })),
        list_complete: next >= names.length,
        ...(next < names.length ? { cursor: String(next) } : {}),
      };
    },
  };
}

/**
 * Postgres, against a real server. Skipped unless ARTIFACTKIT_PG_URL is set:
 *   docker run -d --name artifactkit-pg -e POSTGRES_PASSWORD=artifactkit -p 55444:5432 postgres:16-alpine
 *   ARTIFACTKIT_PG_URL=postgres://postgres:artifactkit@127.0.0.1:55444/postgres npm test
 */
export async function postgresHarness(): Promise<Harness> {
  const url = process.env.ARTIFACTKIT_PG_URL;
  if (!url) throw new Error('ARTIFACTKIT_PG_URL is not set');
  const pg = (await import('pg')) as unknown as {
    Pool: new (options: { connectionString: string }) => PgLike & {
      query(text: string): Promise<{ rows: unknown[] }>;
      end(): Promise<void>;
    };
  };
  const pool = new pg.Pool({ connectionString: url });
  const adapter = createPostgresAdapter(pool);
  await pool.query(adapter.schema);
  await pool.query('truncate artifact_meta, artifact_version, artifact_share, comment_thread, comment, artifact_grant, artifact_document');

  const events = collectingEvents();
  const deps: Deps = {
    store: adapter.store,
    bodies: adapter.bodies,
    comments: adapter.comments,
    state: adapter.state,
    caps: { grants: adapter.grants, docs: adapter.docs },
    runtime: nodeRuntime({ secret: 'test-secret-value-0123456789', events }),
  };
  return { deps, events, deliveries: [] };
}

/**
 * The Postgres adapter against PGlite (real Postgres in WASM, no Docker), through the same three-method
 * `PgLike` a `pg` pool would be. Runs everywhere, so the native stores are always under test;
 * ARTIFACTKIT_PG_URL adds the same suite against a server.
 */
export interface PgliteDb {
  readonly pool: PgLike;
  readonly db: import('@electric-sql/pglite').PGlite;
}

export async function pgliteDb(): Promise<PgliteDb> {
  const { PGlite } = await import('@electric-sql/pglite');
  const db = new PGlite();
  const pool: PgLike = {
    async query(text, values) {
      const result = await db.query(text, values ? [...values] : []);
      return { rows: result.rows as Record<string, unknown>[], rowCount: result.affectedRows ?? result.rows.length };
    },
  };
  await db.exec(createPostgresAdapter(pool).schema);
  return { pool, db };
}

let sharedPglite: Promise<PgliteDb> | undefined;

/** One PGlite per test file, emptied between uses; the schema is applied once. */
export async function freshPglite(): Promise<PgliteDb> {
  sharedPglite ??= pgliteDb();
  const handle = await sharedPglite;
  await handle.db.exec(
    'truncate artifact_meta, artifact_version, artifact_share, comment_thread, comment, artifact_grant, artifact_document cascade',
  );
  return handle;
}

export async function pgliteHarness(): Promise<Harness> {
  const { pool } = await freshPglite();
  const adapter = createPostgresAdapter(pool);
  const events = collectingEvents();
  const deps: Deps = {
    store: adapter.store,
    bodies: adapter.bodies,
    comments: adapter.comments,
    state: adapter.state,
    caps: { grants: adapter.grants, docs: adapter.docs },
    runtime: nodeRuntime({ secret: 'test-secret-value-0123456789', events }),
  };
  return { deps, events, deliveries: [] };
}

/**
 * A real Postgres (PGlite) with the Supabase adapter's migration applied, and a `SupabaseLike` whose
 * `rpc` runs the function the way PostgREST does: in its own transaction, as the `service_role`
 * role, so the explicit grants are what lets the call through. Not a mock: the SQL is under test.
 */
export interface SupabaseDb {
  readonly client: SupabaseLike;
  /** The same RPC surface under another role (anon, authenticated), as PostgREST does for their JWTs. */
  readonly asRole: (role: string) => SupabaseLike;
  readonly db: import('@electric-sql/pglite').PGlite;
}

export async function supabaseDb(): Promise<SupabaseDb> {
  const { PGlite } = await import('@electric-sql/pglite');
  const db = new PGlite();
  await db.exec(`
    create role anon nologin;
    create role authenticated nologin;
    create role service_role nologin bypassrls;
    grant usage on schema public to anon, authenticated, service_role;
  `);
  await db.exec(createSupabaseAdapter({ rpc: async () => ({ data: null, error: null }) }).schema);
  const as = (role: string): SupabaseLike => ({
    async rpc(fn, args = {}) {
      const names = Object.keys(args);
      const isJson = (value: unknown) => value !== null && typeof value === 'object';
      const params = names.map((name, i) => `${name} => $${i + 1}${isJson(args[name]) ? '::jsonb' : ''}`);
      const values = names.map((name) => (isJson(args[name]) ? JSON.stringify(args[name]) : args[name]));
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
  });
  return { client: as('service_role'), asRole: as, db };
}

let sharedSupabaseDb: Promise<SupabaseDb> | undefined;

/** The shared Supabase-shaped PGlite, emptied. */
export async function freshSupabaseDb(): Promise<SupabaseDb> {
  sharedSupabaseDb ??= supabaseDb();
  const handle = await sharedSupabaseDb;
  await handle.db.exec(
    'truncate artifactkit.artifact_events, artifactkit.artifact_meta, artifactkit.artifact_version, artifactkit.artifact_share, artifactkit.comment_thread, artifactkit.comment, artifactkit.artifact_grant, artifactkit.artifact_document cascade',
  );
  return handle;
}

export async function supabaseHarness(): Promise<Harness> {
  sharedSupabaseDb ??= supabaseDb();
  const { client, db } = await sharedSupabaseDb;
  await db.exec(
    'truncate artifactkit.artifact_events, artifactkit.artifact_meta, artifactkit.artifact_version, artifactkit.artifact_share, artifactkit.comment_thread, artifactkit.comment, artifactkit.artifact_grant, artifactkit.artifact_document cascade',
  );
  const adapter = createSupabaseAdapter(client);
  const events = collectingEvents();
  const deps: Deps = {
    store: adapter.store,
    bodies: adapter.bodies,
    comments: adapter.comments,
    caps: { grants: adapter.grants, docs: adapter.docs },
    runtime: nodeRuntime({ secret: 'test-secret-value-0123456789', events }),
  };
  return { deps, events, deliveries: [] };
}

/** A clock that returns a fixed instant, so timestamps and token expiry are assertable. */
export function frozenClock(iso = '2026-01-01T00:00:00.000Z') {
  let current = new Date(iso);
  return {
    now: () => current,
    advance: (ms: number) => {
      current = new Date(current.getTime() + ms);
      return current;
    },
  };
}
