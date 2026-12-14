/**
 * Filesystem adapter: proves the ports are real. One directory, JSON metadata, HTML bodies as files,
 * and a share index. No compare-and-set — the adapter says so, and the use cases fall back to the
 * lock port, which is exactly the "behavioural difference, declared" the capability descriptor is for.
 */

import { mkdir, readdir, readFile, rm, writeFile, rename } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { ArtifactId, ArtifactMeta } from '../../domain/artifact/artifact.ts';
import type { ThreadId, ThreadState } from '../../domain/comment/thread.ts';
import { docStoreOverState } from '../docstore/over-state.ts';
import type { ArtifactStore, BodyStore, CommentStore, AssetStore, DocStore, GrantStore, LeadStore, StateStore } from '../../ports/index.ts';
import { createFsStateStore } from './state.ts';
import { createFsEventLog } from './events.ts';
import { createFsLeadStore } from './lead.ts';
import { createFsGrantStore } from './grants.ts';
import { createFsEmbedGrantStore } from './embed-grants.ts';
import type { EmbedGrantStore } from '../../ports/embed-grant-store.ts';
import { conflict } from '../../domain/errors.ts';
import { createFsAssetStore } from './assets.ts';

export interface FsAdapter {
  readonly store: ArtifactStore;
  readonly bodies: BodyStore;
  readonly comments: CommentStore;
  readonly state: StateStore;
  /** The email gate's list (ADR 0004). Unused unless a deployment enables the gate. */
  readonly leads: LeadStore;
  /** Who besides the owner may use an artifact (ADR 0007). */
  readonly grants: GrantStore;
  readonly embeds: EmbedGrantStore;
  /** The `db` capability's documents, as a state-backed store with its limits declared. */
  readonly docs: DocStore;
  /** The `assets` capability's bytes (ADR 0007, Tier 2). */
  readonly assets: AssetStore;
  readonly events: ReturnType<typeof createFsEventLog>;
}

const writeAtomic = async (path: string, data: string): Promise<void> => {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, data, 'utf8');
  await rename(tmp, path); // same-directory rename: no torn files even on crash
};

const readJson = async <T>(path: string): Promise<T | null> => {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as T;
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') return null;
    throw error;
  }
};

export function createFsAdapter(root: string): FsAdapter {
  const metaPath = (id: string) => join(root, 'artifacts', `${id}.json`);
  const bodyPath = (key: string) => join(root, 'bodies', `${key}.html`);
  const sharePath = (token: string) => join(root, 'shares', `${token}.json`);
  const threadPath = (id: string) => join(root, 'threads', `${id}.json`);

  const events = createFsEventLog(root);
  const store: ArtifactStore = {
    defaultEventLog: events,
    capabilities: { atomicConditionalWrite: false, consistentListings: true, transactionalBodies: false, keepsRuntimeDeclaration: true },

    async get(id) {
      return readJson<ArtifactMeta>(metaPath(id));
    },

    async put(meta, options) {
      const current = await readJson<ArtifactMeta>(metaPath(meta.id));
      if (options?.expectVersion === null && current) {
        throw conflict('An artifact with this id already exists', { id: meta.id });
      }
      if (typeof options?.expectVersion === 'number' && (current?.version ?? null) !== options.expectVersion) {
        throw conflict('The artifact changed since it was read', {
          id: meta.id,
          expectedVersion: options.expectVersion,
          currentVersion: current?.version ?? null,
        });
      }
      await writeAtomic(metaPath(meta.id), JSON.stringify(meta));
    },

    async remove(id) {
      await rm(metaPath(id), { force: true });
      const metas = await readJson<Record<string, string>>(join(root, 'shares', '_index.json'));
      if (metas) {
        const kept = Object.fromEntries(Object.entries(metas).filter(([, owner]) => owner !== id));
        await writeAtomic(join(root, 'shares', '_index.json'), JSON.stringify(kept));
      }
    },

    async list(owner, options) {
      const dir = join(root, 'artifacts');
      const files = await readdir(dir).catch(() => [] as string[]);
      const metas = await Promise.all(
        files.filter((f) => f.endsWith('.json')).map((f) => readJson<ArtifactMeta>(join(dir, f))),
      );
      return metas
        .filter((m): m is ArtifactMeta => m !== null && m.owner === owner)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .slice(0, options?.limit ?? 50);
    },

    async putShare(token, id) {
      await writeAtomic(sharePath(token), JSON.stringify({ id }));
    },

    async resolveShare(token) {
      const entry = await readJson<{ id: string }>(sharePath(token));
      return entry ? (entry.id as ArtifactId) : null;
    },

    async removeShare(token) {
      await rm(sharePath(token), { force: true });
    },
  };

  const bodies: BodyStore = {
    async put(key, html) {
      await writeAtomic(bodyPath(key), html);
    },
    async get(key) {
      try {
        return await readFile(bodyPath(key), 'utf8');
      } catch (error) {
        if ((error as { code?: string }).code === 'ENOENT') return null;
        throw error;
      }
    },
    async removeArtifact(id) {
      // Bodies live at `bodies/<artifactId>/<version>.html`, so the artifact is a directory.
      const dir = join(root, 'bodies');
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
      let removed = 0;
      for (const entry of entries) {
        if (entry.name !== id) continue;
        if (entry.isDirectory()) {
          const inner = await readdir(join(dir, entry.name)).catch(() => [] as string[]);
          removed += inner.length;
          await rm(join(dir, entry.name), { recursive: true, force: true });
        }
      }
      return removed;
    },
  };

  const comments: CommentStore = {
    async listThreads(artifactId) {
      const dir = join(root, 'threads');
      const files = await readdir(dir).catch(() => [] as string[]);
      const all = await Promise.all(files.filter((f) => f.endsWith('.json')).map((f) => readJson<ThreadState>(join(dir, f))));
      return all
        .filter((t): t is ThreadState => t !== null && t.artifactId === artifactId)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    },
    async getThread(id: ThreadId) {
      return readJson<ThreadState>(threadPath(id));
    },
    async putThread(state) {
      await writeAtomic(threadPath(state.id), JSON.stringify(state));
    },
  };

  const state = createFsStateStore(root);
  return {
    store,
    bodies,
    comments,
    state,
    docs: docStoreOverState(state),
    assets: createFsAssetStore(root),
    leads: createFsLeadStore(root),
    grants: createFsGrantStore(root),
    embeds: createFsEmbedGrantStore(root),
    events,
  };
}

export { createFsEmbedGrantStore } from './embed-grants.ts';
