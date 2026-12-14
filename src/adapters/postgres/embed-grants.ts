import type { ArtifactId } from '../../domain/artifact/artifact.ts';
import type { EmbedGrant } from '../../domain/artifact/embed.ts';
import type { EmbedGrantStore } from '../../ports/embed-grant-store.ts';
import type { PgLike } from './index.ts';

export const EMBED_GRANT_SCHEMA_SQL = `
create table if not exists artifact_embed_grant (
  artifact_id   text not null,
  id            text not null,
  token_digest  text not null,
  created_at    timestamptz not null,
  expires_at    timestamptz not null,
  origins       jsonb not null,
  version       integer,
  primary key (artifact_id, id)
);
alter table artifact_embed_grant enable row level security;
revoke all on table artifact_embed_grant from public;
`;

type Row = {
  artifact_id: ArtifactId;
  id: string;
  token_digest: string;
  created_at: Date | string;
  expires_at: Date | string;
  origins: string[] | string;
  version: number | null;
};

function toGrant(row: Row): EmbedGrant {
  return {
    artifactId: row.artifact_id,
    id: row.id,
    tokenDigest: row.token_digest,
    createdAt: new Date(row.created_at).toISOString(),
    expiresAt: new Date(row.expires_at).toISOString(),
    origins: typeof row.origins === 'string' ? JSON.parse(row.origins) as string[] : row.origins,
    version: row.version,
  };
}

export function createPostgresEmbedGrantStore(pool: PgLike): EmbedGrantStore {
  return {
    async insert(grant) {
      const result = await pool.query(
        `insert into artifact_embed_grant (artifact_id, id, token_digest, created_at, expires_at, origins, version)
         values ($1, $2, $3, $4, $5, $6::jsonb, $7) on conflict (artifact_id, id) do nothing returning id`,
        [grant.artifactId, grant.id, grant.tokenDigest, grant.createdAt, grant.expiresAt, JSON.stringify(grant.origins), grant.version],
      );
      return result.rows.length === 1;
    },
    async get(artifactId, id) {
      const result = await pool.query('select * from artifact_embed_grant where artifact_id = $1 and id = $2', [artifactId, id]);
      const row = result.rows[0] as Row | undefined;
      return row ? toGrant(row) : null;
    },
    async list(artifactId) {
      const result = await pool.query('select * from artifact_embed_grant where artifact_id = $1 order by id asc', [artifactId]);
      return (result.rows as Row[]).map(toGrant);
    },
    async remove(artifactId, id) {
      const result = await pool.query('delete from artifact_embed_grant where artifact_id = $1 and id = $2 returning id', [artifactId, id]);
      return result.rows.length === 1;
    },
    async removeArtifact(artifactId) {
      const result = await pool.query(
        'with removed as (delete from artifact_embed_grant where artifact_id = $1 returning 1) select count(*)::integer as count from removed',
        [artifactId],
      );
      return Number(result.rows[0]?.count ?? 0);
    },
  };
}
