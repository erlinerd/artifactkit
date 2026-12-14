import type { ArtifactId } from '../domain/artifact/artifact.ts';
import type { EmbedGrant } from '../domain/artifact/embed.ts';

/** Separate from state and share links. Only a digest of the embed credential is stored. */
export interface EmbedGrantStore {
  /** Atomically insert. Return false if the artifact already has a grant with this ID. */
  insert(grant: EmbedGrant): Promise<boolean>;
  get(artifactId: ArtifactId, id: string): Promise<EmbedGrant | null>;
  list(artifactId: ArtifactId): Promise<EmbedGrant[]>;
  remove(artifactId: ArtifactId, id: string): Promise<boolean>;
  removeArtifact(artifactId: ArtifactId): Promise<number>;
}
