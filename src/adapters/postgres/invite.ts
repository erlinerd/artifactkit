/**
 * Invites in Postgres: the shared store a multi-instance deployment needs.
 *
 * Two tables, and the shape follows from the two questions asked of them. `artifact_invite` is looked up
 * by `token_hash` on every page serve, so that column is unique and indexed; it is listed by
 * `(artifact_id, sent_at)` when an owner looks at who they wrote to. `artifact_view` is append-only and
 * is never read on the serving path — a read must not pay for a log it does not use.
 *
 * The counter and the view row are written in one statement, because they are one fact: a view that
 * counted but was not logged, or the reverse, is a number nobody can reconcile.
 */

import type { InviteRecord } from '../../domain/invite.ts';
import type { InviteStore, MarkEngagementInput, RecordInviteInput, RecordViewInput } from '../../ports/invite-store.ts';
import type { PgLike } from './index.ts';

export const INVITE_SCHEMA_SQL = `
create table if not exists artifact_invite (
  invite_id    text primary key,
  artifact_id  text not null,
  email        text not null,
  role         text not null,
  -- Keyed digest of the mailed credential. The credential itself is never stored, so a dump of this
  -- table is not a set of working links.
  token_hash   text not null unique,
  sent_at      timestamptz not null,
  expires_at   timestamptz,
  opened_at    timestamptz,
  clicked_at   timestamptz,
  view_count   integer not null default 0,
  last_view_at timestamptz
);
create index if not exists artifact_invite_artifact on artifact_invite (artifact_id, sent_at desc);
create index if not exists artifact_invite_email on artifact_invite (email, sent_at desc);

create table if not exists artifact_view (
  view_id     text primary key,
  artifact_id text not null,
  invite_id   text references artifact_invite (invite_id) on delete set null,
  email       text,
  source      text not null check (source in ('link', 'code', 'staff')),
  version     integer,
  user_agent  text,
  at          timestamptz not null
);
create index if not exists artifact_view_artifact on artifact_view (artifact_id, at desc);
create index if not exists artifact_view_invite on artifact_view (invite_id, at desc);
`;

type Row = {
  invite_id: string;
  artifact_id: string;
  email: string;
  role: string;
  token_hash: string;
  sent_at: string | Date;
  expires_at: string | Date | null;
  opened_at: string | Date | null;
  clicked_at: string | Date | null;
  view_count: number | string;
  last_view_at: string | Date | null;
};

const instant = (value: string | Date | null): string | null =>
  value === null ? null : value instanceof Date ? value.toISOString() : new Date(value).toISOString();

const toRecord = (row: Row): InviteRecord => ({
  inviteId: row.invite_id,
  artifactId: row.artifact_id,
  email: row.email,
  role: row.role as InviteRecord['role'],
  tokenHash: row.token_hash,
  sentAt: instant(row.sent_at) as string,
  expiresAt: instant(row.expires_at),
  openedAt: instant(row.opened_at),
  clickedAt: instant(row.clicked_at),
  viewCount: Number(row.view_count),
  lastViewAt: instant(row.last_view_at),
});

const idOf = (prefix: string): string =>
  `${prefix}_${typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID().replace(/-/g, '') : Math.random().toString(36).slice(2).padEnd(24, '0')}`;

export function createPostgresInviteStore(pool: PgLike): InviteStore {
  return {
    async record(input: RecordInviteInput) {
      const row: Row = {
        invite_id: idOf('inv'),
        artifact_id: input.artifactId,
        email: input.email,
        role: input.role,
        token_hash: input.tokenHash,
        sent_at: input.sentAt ?? new Date().toISOString(),
        expires_at: input.expiresAt,
        opened_at: null,
        clicked_at: null,
        view_count: 0,
        last_view_at: null,
      };
      // `on conflict do nothing` is what makes a resend idempotent; the empty result is the signal.
      const result = await pool.query(
        `insert into artifact_invite (invite_id, artifact_id, email, role, token_hash, sent_at, expires_at)
         values ($1,$2,$3,$4,$5,$6::timestamptz,$7::timestamptz)
         on conflict (token_hash) do nothing
         returning invite_id`,
        [row.invite_id, row.artifact_id, row.email, row.role, row.token_hash, row.sent_at as string, row.expires_at],
      );
      return result.rows.length === 1 ? toRecord(row) : null;
    },

    async byTokenHash(tokenHash) {
      const result = await pool.query('select * from artifact_invite where token_hash = $1', [tokenHash]);
      const row = result.rows[0] as Row | undefined;
      return row ? toRecord(row) : null;
    },

    async list(artifactId, options) {
      const result = await pool.query(
        `select * from artifact_invite
         where artifact_id = $1 and ($2::text is null or email = $2)
         order by sent_at desc limit $3`,
        [artifactId, options?.email ?? null, options?.limit ?? 50],
      );
      return (result.rows as Row[]).map(toRecord);
    },

    async recordView(input: RecordViewInput) {
      const at = input.at ?? new Date().toISOString();
      const viewId = idOf('view');
      if (!input.tokenHash) {
        // Nobody to attribute: still a read, still worth a row.
        await pool.query(
          `insert into artifact_view (view_id, artifact_id, source, version, user_agent, at)
           values ($1,$2,$3,$4,$5,$6::timestamptz)`,
          [viewId, input.artifactId, input.source, input.version ?? null, input.userAgent ?? null, at],
        );
        return;
      }
      // Row and counter in one statement: a view that counted but was not logged (or the reverse) is a
      // number nobody can reconcile later.
      await pool.query(
        `with inv as (
           select invite_id, email from artifact_invite where token_hash = $2
         ), ins as (
           insert into artifact_view (view_id, artifact_id, invite_id, email, source, version, user_agent, at)
           select $1, $3, inv.invite_id, inv.email, $4, $5, $6, $7::timestamptz from inv
           returning invite_id
         )
         update artifact_invite set view_count = view_count + 1, last_view_at = $7::timestamptz
         where invite_id in (select invite_id from ins)`,
        [viewId, input.tokenHash, input.artifactId, input.source, input.version ?? null, input.userAgent ?? null, at],
      );
    },

    async markEngagement(input: MarkEngagementInput) {
      // A provider knows the mailbox, not our digest. The newest invite for that address is the one the
      // message was for; `coalesce` keeps the first open and the first click.
      const column = input.kind === 'opened' ? 'opened_at' : 'clicked_at';
      const result = await pool.query(
        `update artifact_invite set ${column} = coalesce(${column}, $1::timestamptz)
         where invite_id = (
           select invite_id from artifact_invite
           where email = $2 and ($3::text is null or artifact_id = $3)
           order by sent_at desc limit 1
         )
         returning invite_id`,
        [input.at, input.email, input.artifactId ?? null],
      );
      return result.rows.length === 1;
    },
  };
}
