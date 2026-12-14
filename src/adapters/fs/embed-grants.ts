import { link, mkdir, mkdtemp, readFile, readdir, rm, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ArtifactId } from '../../domain/artifact/artifact.ts';
import type { EmbedGrant } from '../../domain/artifact/embed.ts';
import type { EmbedGrantStore } from '../../ports/embed-grant-store.ts';

const isError = (error: unknown, code: string) => (error as NodeJS.ErrnoException).code === code;

export function createFsEmbedGrantStore(root: string): EmbedGrantStore {
  const dir = (artifactId: ArtifactId) => join(root, 'embed-grants', `artifact-${encodeURIComponent(artifactId)}`);
  const file = (artifactId: ArtifactId, id: string) => join(dir(artifactId), `${encodeURIComponent(id)}.json`);

  async function read(path: string): Promise<EmbedGrant | null> {
    try {
      return JSON.parse(await readFile(path, 'utf8')) as EmbedGrant;
    } catch (error) {
      if (isError(error, 'ENOENT')) return null;
      throw error;
    }
  }

  async function remove(path: string): Promise<boolean> {
    try {
      await unlink(path);
      return true;
    } catch (error) {
      if (isError(error, 'ENOENT')) return false;
      throw error;
    }
  }

  async function files(artifactId: ArtifactId): Promise<string[]> {
    const directory = dir(artifactId);
    try {
      const entries = await readdir(directory, { withFileTypes: true });
      return entries.filter((entry) => entry.isFile() && entry.name.endsWith('.json')).map((entry) => join(directory, entry.name));
    } catch (error) {
      if (isError(error, 'ENOENT')) return [];
      throw error;
    }
  }

  return {
    async insert(grant) {
      const directory = dir(grant.artifactId);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const staging = await mkdtemp(join(directory, '.staged-'));
      const staged = join(staging, 'grant');
      try {
        await writeFile(staged, JSON.stringify(grant), { mode: 0o600 });
        // A hard link publishes the completed file atomically and never overwrites the winner.
        await link(staged, file(grant.artifactId, grant.id));
        return true;
      } catch (error) {
        if (isError(error, 'EEXIST')) return false;
        throw error;
      } finally {
        await rm(staging, { recursive: true, force: true });
      }
    },
    get: (artifactId, id) => read(file(artifactId, id)),
    async list(artifactId) {
      const grants = await Promise.all((await files(artifactId)).map(read));
      return grants.filter((grant) => grant !== null);
    },
    remove: (artifactId, id) => remove(file(artifactId, id)),
    async removeArtifact(artifactId) {
      const removed = await Promise.all((await files(artifactId)).map(remove));
      return removed.filter(Boolean).length;
    },
  };
}
