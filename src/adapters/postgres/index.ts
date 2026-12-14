/**
 * Postgres adapter. The strong one: real transactions, a version guard that cannot race, and the
 * same tables the comment layer needs (a comment thread joined to a staff user is SQL, not key-value).
 *
 * The pool is injected as a three-method interface, so this works with `pg`, `postgres` (porsager),
 * Prisma's `$queryRaw`, or a Durable Object's SQLite — anything that can run parameterised SQL.
 *
 * Bodies are buffered until the metadata write and flushed in the same transaction as the version
 * row: that is what `transactionalBodies: true` means, and it is why the use cases can write a body
 * and a metadata row through two ports without leaving a row that points at nothing.
 */

import type { ArtifactId, ArtifactMeta } from '../../domain/artifact/artifact.ts';
import type { DeclaredCapabilities } from '../../domain/capability/registry.ts';
import type { ThreadId, ThreadState } from '../../domain/comment/thread.ts';
import { conflict } from '../../domain/errors.ts';
import type { ArtifactStore, BodyStore, CommentStore, DocStore, GrantStore, InviteStore, StateStore, UploadTicketLedger } from '../../ports/index.ts';
import { POSTGRES_DIALECT, runtimeSchemaSql } from '../sql/runtime-schema.ts';
import { createRpcDocStore, createRpcGrantStore, type RpcCall, type RpcDocStoreOptions } from '../sql/rpc-stores.ts';
import { STATE_SCHEMA_SQL, createPostgresStateStore } from './state.ts';
import { EVENTS_SCHEMA_SQL, createPostgresEventLog } from './events.ts';
import { UPLOAD_TICKET_SCHEMA_SQL, createPostgresTicketLedger } from './tickets.ts';
import { createPostgresEmbedGrantStore } from './embed-grants.ts';
import { INVITE_SCHEMA_SQL, createPostgresInviteStore } from './invite.ts';
import type { EmbedGrantStore } from '../../ports/embed-grant-store.ts';

export { UPLOAD_TICKET_SCHEMA_SQL } from './tickets.ts';
export { EMBED_GRANT_SCHEMA_SQL, createPostgresEmbedGrantStore } from './embed-grants.ts';
export { INVITE_SCHEMA_SQL } from './invite.ts';

export interface PgResult {
  readonly rows: Record<string, unknown>[];
  readonly rowCount?: number;
}
export interface PgLike {
  query(text: string, values?: readonly unknown[]): Promise<PgResult>;
}

export interface PgAdapter {
  readonly store: ArtifactStore;
  readonly bodies: BodyStore;
  readonly comments: CommentStore;
  readonly state: StateStore;
  readonly events: ReturnType<typeof createPostgresEventLog>;
  /** Who besides the owner may use an artifact (ADR 0007). */
  readonly grants: GrantStore;
  /** Opt-in. Apply EMBED_GRANT_SCHEMA_SQL before wiring the store to the host. */
  readonly embeds: EmbedGrantStore;
  /** The `db` capability's documents, with native queries and atomic batches (ADR 0007). */
  readonly docs: DocStore;
  /** One-time upload tickets (ADR 0007 section 8): shared across instances, `take` is one atomic delete. */
  readonly tickets: UploadTicketLedger;
  /** Who was invited and what happened to it (ADR 0009). */
  readonly invites: InviteStore;
  /** Run once at boot (idempotent). Exported as a string so deployments can paste it into a migration. */
  readonly schema: string;
}

export const SCHEMA_SQL = `
create table if not exists artifact_meta (
  id           text primary key,
  title        text not null,
  description  text not null default '',
  owner        text not null,
  version      integer not null,
  share_token  text,
  created_at   timestamptz not null,
  updated_at   timestamptz not null
);
create unique index if not exists artifact_meta_share_token on artifact_meta (share_token) where share_token is not null;
create index if not exists artifact_meta_owner on artifact_meta (owner, updated_at desc);

-- bodies live here; deliberately no foreign key so the BodyStore can own their lifecycle
create table if not exists artifact_version (
  artifact_id  text not null,
  version      integer not null,
  body         text not null,
  bytes        integer not null,
  created_by   text not null,
  created_at   timestamptz not null,
  primary key (artifact_id, version)
);

create table if not exists artifact_share (
  token        text primary key,
  artifact_id  text not null references artifact_meta(id) on delete cascade
);

create table if not exists comment_thread (
  id           text primary key,
  artifact_id  text not null,
  version      integer not null,
  anchor_id    text,
  anchor_text  text,
  status       text not null default 'open',
  created_at   timestamptz not null,
  resolved_at  timestamptz
);
create index if not exists comment_thread_artifact on comment_thread (artifact_id, created_at);

create table if not exists comment (
  id           text primary key,
  thread_id    text not null references comment_thread(id) on delete cascade,
  author_id    text,
  author_name  text not null,
  body         text not null,
  created_at   timestamptz not null
);
create index if not exists comment_thread_id on comment (thread_id, created_at);

-- ADR 0007: the runtime declaration a page published. Nullable, so rows written before it are valid
-- and an older adapter that never names these columns neither fails nor erases them.
alter table artifact_meta add column if not exists capabilities jsonb;
alter table artifact_meta add column if not exists contract text;

-- The passphrase on the share link, as a one-way hash (application/share-password.ts). Nullable for the
-- same reason as the declaration columns: rows written before it are valid, and an older adapter that
-- never names the column neither fails nor erases it.
alter table artifact_meta add column if not exists share_password_hash text;
`;

/** Grants and documents (ADR 0007 step 5): tables, helper functions and the entry points the adapter calls. */
export const RUNTIME_SCHEMA_SQL = runtimeSchemaSql(POSTGRES_DIALECT);

const iso = (value: unknown): string => new Date(value as string | Date).toISOString();

const isJson = (value: unknown): boolean => value !== null && typeof value === 'object';

/**
 * Call one of the runtime functions with named arguments. Function and parameter names come from
 * constants in this package, never from a caller; values always travel as bind parameters.
 */
function callFunction(pool: PgLike): RpcCall {
  return async <T>(fn: string, args: Record<string, unknown>): Promise<T> => {
    const names = Object.keys(args);
    const params = names.map((name, i) => `${name} => $${i + 1}${isJson(args[name]) ? '::jsonb' : ''}`);
    const values = names.map((name) => (isJson(args[name]) ? JSON.stringify(args[name]) : args[name]));
    const result = await pool.query(`select ${fn}(${params.join(', ')}) as result`, values);
    return (result.rows[0] as { result: T }).result;
  };
}

/** A missing function or column means the migration has not been (re)run: say so instead of surfacing a bare SQL error. */
function outOfDate(error: unknown): unknown {
  const code = (error as { code?: string } | null)?.code;
  if (code === '42883' || code === '42703' || code === '42P01') {
    return new Error(
      'artifactkit schema is not installed or is out of date. Run adapter.schema (idempotent) with a privileged connection, then retry.',
      { cause: error },
    );
  }
  return error;
}

export function createPostgresAdapter(rawPool: PgLike, options: RpcDocStoreOptions = {}): PgAdapter {
  const pool: PgLike = {
    async query(text, values) {
      try {
        return await rawPool.query(text, values);
      } catch (error) {
        throw outOfDate(error);
      }
    },
  };
  /** Bodies written by this request, not yet flushed with their metadata. */
  const pending = new Map<string, string>();

  /** Persist any version rows this aggregate brought along, with their buffered bodies. */
  const writeVersions = async (meta: ArtifactMeta): Promise<void> => {
    for (const entry of meta.versions) {
      const key = `${meta.id}/${entry.version}`;
      const body = pending.get(key);
      if (body === undefined) continue; // an older version already stored, or nothing new
      await pool.query(
        `insert into artifact_version (artifact_id, version, body, bytes, created_by, created_at)
         values ($1,$2,$3,$4,$5,$6)
         on conflict (artifact_id, version) do update set body = excluded.body, bytes = excluded.bytes`,
        [meta.id, entry.version, body, entry.bytes, entry.createdBy, entry.createdAt],
      );
      pending.delete(key);
    }
  };

  const events = createPostgresEventLog(pool);
  const store: ArtifactStore = {
    defaultEventLog: events,
    capabilities: { atomicConditionalWrite: true, consistentListings: true, transactionalBodies: true, keepsRuntimeDeclaration: true },

    async get(id) {
      const meta = await pool.query(
        `select id, title, description, owner, version, share_token, created_at, updated_at, capabilities, contract, share_password_hash
           from artifact_meta where id = $1`,
        [id],
      );
      const row = meta.rows[0];
      if (!row) return null;
      const versions = await pool.query(
        `select version, bytes, created_by, created_at from artifact_version
          where artifact_id = $1 order by version asc`,
        [id],
      );
      return toMeta(row, versions.rows);
    },

    async put(meta, options) {
      const expect = options?.expectVersion;
      if (expect === null) {
        const inserted = await pool.query(
          `insert into artifact_meta (id, title, description, owner, version, share_token, created_at, updated_at, capabilities, contract, share_password_hash)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11)
           on conflict (id) do nothing
           returning id`,
          [meta.id, meta.title, meta.description, meta.owner, meta.version, meta.shareToken, meta.createdAt, meta.updatedAt, ...declaration(meta)],
        );
        if (inserted.rows.length === 0) throw conflict('An artifact with this id already exists', { id: meta.id });
        await writeVersions(meta);
        return;
      }

      if (typeof expect === 'number') {
        const updated = await pool.query(
          `update artifact_meta
              set title = $2, description = $3, version = $4, share_token = $5, updated_at = $6,
                  capabilities = $8::jsonb, contract = $9, share_password_hash = $10
            where id = $1 and version = $7
            returning id`,
          [meta.id, meta.title, meta.description, meta.version, meta.shareToken, meta.updatedAt, expect, ...declaration(meta)],
        );
        if (updated.rows.length === 0) {
          const current = await pool.query('select version from artifact_meta where id = $1', [meta.id]);
          if (current.rows.length === 0) throw conflict('No such artifact', { id: meta.id });
          throw conflict('The artifact changed since it was read', {
            id: meta.id,
            expectedVersion: expect,
            currentVersion: current.rows[0]?.version,
          });
        }
        await writeVersions(meta);
        return;
      }

      // No expectation: a plain replace (used by share/unshare, which do not change the version).
      const updated = await pool.query(
        `update artifact_meta set title = $2, description = $3, version = $4, share_token = $5, updated_at = $6,
                capabilities = $7::jsonb, contract = $8, share_password_hash = $9
          where id = $1 returning id`,
        [meta.id, meta.title, meta.description, meta.version, meta.shareToken, meta.updatedAt, ...declaration(meta)],
      );
      if (updated.rows.length === 0) throw conflict('No such artifact', { id: meta.id });
    },

    async remove(id) {
      await pool.query('delete from artifact_meta where id = $1', [id]);
    },

    async list(owner, options) {
      const rows = await pool.query(
        `select id, title, description, owner, version, share_token, created_at, updated_at, capabilities, contract, share_password_hash
           from artifact_meta where owner = $1 order by updated_at desc limit $2`,
        [owner, options?.limit ?? 50],
      );
      const out = [] as ArtifactMeta[];
      for (const row of rows.rows) {
        const versions = await pool.query(
          'select version, bytes, created_by, created_at from artifact_version where artifact_id = $1 order by version asc',
          [row.id as string],
        );
        out.push(toMeta(row, versions.rows));
      }
      return out;
    },

    async putShare(token, id) {
      await pool.query(
        `insert into artifact_share (token, artifact_id) values ($1,$2)
         on conflict (token) do update set artifact_id = excluded.artifact_id`,
        [token, id],
      );
    },
    async resolveShare(token) {
      const result = await pool.query('select artifact_id from artifact_share where token = $1', [token]);
      return (result.rows[0]?.artifact_id as ArtifactId | undefined) ?? null;
    },
    async removeShare(token) {
      await pool.query('delete from artifact_share where token = $1', [token]);
    },
  };

  const bodies: BodyStore = {
    async put(key, html) {
      pending.set(key, html);
    },
    async get(key) {
      const buffered = pending.get(key);
      if (buffered !== undefined) return buffered;
      const [id, version] = key.split('/');
      const result = await pool.query(
        'select body from artifact_version where artifact_id = $1 and version = $2',
        [id, Number(version)],
      );
      return (result.rows[0]?.body as string | undefined) ?? null;
    },
    async removeArtifact(id) {
      const result = await pool.query('delete from artifact_version where artifact_id = $1', [id]);
      return result.rowCount ?? result.rows.length;
    },
  };

  const comments: CommentStore = {
    async listThreads(artifactId) {
      const threads = await pool.query(
        `select id, artifact_id, version, anchor_id, anchor_text, status, created_at, resolved_at
           from comment_thread where artifact_id = $1 order by created_at asc`,
        [artifactId],
      );
      return Promise.all(threads.rows.map((row) => hydrateThread(pool, row)));
    },
    async getThread(id: ThreadId) {
      const thread = await pool.query(
        `select id, artifact_id, version, anchor_id, anchor_text, status, created_at, resolved_at
           from comment_thread where id = $1`,
        [id],
      );
      const row = thread.rows[0];
      return row ? hydrateThread(pool, row) : null;
    },
    async putThread(state) {
      await pool.query(
        `insert into comment_thread (id, artifact_id, version, anchor_id, anchor_text, status, created_at, resolved_at)
         values ($1,$2,$3,$4,$5,$6,$7,$8)
         on conflict (id) do update
           set status = excluded.status, resolved_at = excluded.resolved_at`,
        [
          state.id,
          state.artifactId,
          state.anchor.version,
          state.anchor.anchorId,
          state.anchor.anchorText,
          state.status,
          state.createdAt,
          state.resolvedAt,
        ],
      );
      for (const [index, comment] of state.comments.entries()) {
        await pool.query(
          `insert into comment (id, thread_id, author_id, author_name, body, created_at)
           values ($1,$2,$3,$4,$5,$6) on conflict (id) do nothing`,
          [comment.id, state.id, comment.authorId, comment.authorName, comment.body, comment.createdAt],
        );
        void index;
      }
    },
  };

  return {
    store,
    bodies,
    comments,
    state: createPostgresStateStore(pool),
    events,
    grants: createRpcGrantStore(callFunction(pool)),
    embeds: createPostgresEmbedGrantStore(pool),
    docs: createRpcDocStore(callFunction(pool), options),
    tickets: createPostgresTicketLedger(pool),
    invites: createPostgresInviteStore(pool),
    schema: `${SCHEMA_SQL}\n${STATE_SCHEMA_SQL}\n${EVENTS_SCHEMA_SQL}\n${RUNTIME_SCHEMA_SQL}\n${UPLOAD_TICKET_SCHEMA_SQL}\n${INVITE_SCHEMA_SQL}`,
  };
}

function toMeta(row: Record<string, unknown>, versions: Record<string, unknown>[]): ArtifactMeta {
  return {
    id: row.id as ArtifactId,
    title: row.title as string,
    description: (row.description as string) ?? '',
    owner: row.owner as string,
    version: Number(row.version),
    versions: versions.map((v) => ({
      version: Number(v.version),
      bytes: Number(v.bytes),
      createdAt: iso(v.created_at),
      createdBy: v.created_by as string,
    })),
    shareToken: (row.share_token as string | null) ?? null,
    // Absent rather than null when there is no passphrase: metadata read here must equal what the
    // in-memory adapter returns for the same write.
    ...(row.share_password_hash == null ? {} : { sharePasswordHash: row.share_password_hash as string }),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    // A row with no declaration stays exactly as it was before ADR 0007 (no keys), so metadata read
    // from here equals what memory returns for the same publish.
    ...(row.capabilities == null
      ? {}
      : { capabilities: row.capabilities as DeclaredCapabilities, contract: (row.contract as string | null) ?? null }),
  };
}

/** The `capabilities`/`contract` columns for a write: both null when the artifact declares nothing. */
/** The `capabilities`/`contract`/`share_password_hash` columns for a write: null when unset. */
function declaration(meta: ArtifactMeta): [string | null, string | null, string | null] {
  return [
    meta.capabilities === undefined ? null : JSON.stringify(meta.capabilities),
    meta.contract ?? null,
    meta.sharePasswordHash ?? null,
  ];
}

async function hydrateThread(pool: PgLike, row: Record<string, unknown>): Promise<ThreadState> {
  const comments = await pool.query(
    'select id, author_id, author_name, body, created_at from comment where thread_id = $1 order by created_at asc, id asc',
    [row.id as string],
  );
  return {
    id: row.id as ThreadId,
    artifactId: row.artifact_id as string,
    anchor: {
      anchorId: (row.anchor_id as string | null) ?? null,
      anchorText: (row.anchor_text as string | null) ?? null,
      version: Number(row.version),
    },
    status: row.status === 'resolved' ? 'resolved' : 'open',
    comments: comments.rows.map((c) => ({
      id: c.id as string,
      authorId: (c.author_id as string | null) ?? null,
      authorName: c.author_name as string,
      body: c.body as string,
      createdAt: iso(c.created_at),
    })),
    createdAt: iso(row.created_at),
    resolvedAt: row.resolved_at ? iso(row.resolved_at) : null,
  };
}
