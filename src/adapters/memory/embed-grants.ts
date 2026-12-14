import type { ArtifactId } from '../../domain/artifact/artifact.ts';
import type { EmbedGrant } from '../../domain/artifact/embed.ts';
import type { EmbedGrantStore } from '../../ports/embed-grant-store.ts';

export function createMemoryEmbedGrantStore(): EmbedGrantStore {
  const byArtifact = new Map<ArtifactId, Map<string, EmbedGrant>>();

  return {
    async insert(grant) {
      const rows = byArtifact.get(grant.artifactId) ?? new Map<string, EmbedGrant>();
      if (rows.has(grant.id)) return false;
      rows.set(grant.id, structuredClone(grant));
      byArtifact.set(grant.artifactId, rows);
      return true;
    },
    async get(artifactId, id) {
      return structuredClone(byArtifact.get(artifactId)?.get(id) ?? null);
    },
    async list(artifactId) {
      return structuredClone([...(byArtifact.get(artifactId)?.values() ?? [])]);
    },
    async remove(artifactId, id) {
      const rows = byArtifact.get(artifactId);
      if (!rows?.delete(id)) return false;
      if (rows.size === 0) byArtifact.delete(artifactId);
      return true;
    },
    async removeArtifact(artifactId) {
      const count = byArtifact.get(artifactId)?.size ?? 0;
      byArtifact.delete(artifactId);
      return count;
    },
  };
}
