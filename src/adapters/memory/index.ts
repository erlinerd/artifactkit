/**
 * In-memory adapter: the reference implementation, and the one the conformance suite is written
 * against first. Single process, everything consistent, compare-and-set available.
 */

import type { ArtifactId, ArtifactMeta } from '../../domain/artifact/artifact.ts';
import type { ThreadId, ThreadState } from '../../domain/comment/thread.ts';
import { docStoreOverState } from '../docstore/over-state.ts';
import type { AccessStore, AnalyticsStore, ArtifactStore, AssetStore, BodyStore, CommentStore, DocStore, GrantStore, InviteStore, LeadStore, StateStore, UploadTicketLedger } from '../../ports/index.ts';
import { createMemoryStateStore } from './state.ts';
import { createMemoryEventLog } from './events.ts';
import { createMemoryLeadStore } from './lead.ts';
import { createMemoryGrantStore } from './grants.ts';
import { createMemoryEmbedGrantStore } from './embed-grants.ts';
import type { EmbedGrantStore } from '../../ports/embed-grant-store.ts';
import { createMemoryTicketLedger } from './tickets.ts';
import { createMemoryInviteStore } from './invite.ts';
import { conflict } from '../../domain/errors.ts';
import { createMemoryAssetStore } from './assets.ts';

export interface MemoryAdapter {
  readonly store: ArtifactStore;
  readonly bodies: BodyStore;
  readonly comments: CommentStore;
  readonly state: StateStore;
  readonly access: AccessStore;
  readonly analytics: AnalyticsStore;
  /** The email gate's list (ADR 0004). Unused unless a deployment enables the gate. */
  readonly leads: LeadStore;
  /** Who besides the owner may use an artifact (ADR 0007). */
  readonly grants: GrantStore;
  readonly embeds: EmbedGrantStore;
  /** Who was invited, and whether they opened and read it (ADR 0009). */
  readonly invites: InviteStore;
  /** The `db` capability's documents, as a state-backed store with its limits declared. */
  readonly docs: DocStore;
  /** One-time upload tickets (ADR 0007 section 8), single process. */
  readonly tickets: UploadTicketLedger;
  /** The `assets` capability's bytes (ADR 0007, Tier 2). */
  readonly assets: AssetStore;
  readonly events: ReturnType<typeof createMemoryEventLog>;
  /** Everything, for assertions in tests and for the demo server. */
  readonly inspect: { readonly metas: Map<string, ArtifactMeta>; readonly bodies: Map<string, string> };
}

export function createMemoryAdapter(): MemoryAdapter {
  const metas = new Map<string, ArtifactMeta>();
  const bodies = new Map<string, string>();
  const shares = new Map<string, ArtifactId>();
  const threads = new Map<string, ThreadState>();
  const state = createMemoryStateStore();
  const events = createMemoryEventLog();
  const accessRows = new Map<string, { settings: import('../../domain/access.ts').AccessSettings; rev: number }>();
  const access: AccessStore = {
    async get(id) { return structuredClone(accessRows.get(id) ?? null); },
    async put(id, settings, expectRev) {
      const current = accessRows.get(id);
      if ((current?.rev ?? null) !== expectRev) return false;
      accessRows.set(id, { settings: structuredClone(settings), rev: (current?.rev ?? 0) + 1 });
      return true;
    },
  };

  const visits = new Map<string, { artifactId: string; viewerKey: string }>();
  const analytics: AnalyticsStore = {
    async recordView(input) { const key = `${input.artifactId}/${input.visitId}`; if (!visits.has(key)) visits.set(key, { artifactId: input.artifactId, viewerKey: input.viewerKey }); },
    async summaries(ids) {
      return Object.fromEntries(ids.filter(id => metas.has(id)).map(id => {
        const rows = [...visits.values()].filter(v => v.artifactId === id);
        const comments = [...threads.values()].filter(t => t.artifactId === id).reduce((n,t) => n+t.comments.length,0);
        return [id, { views: rows.length, uniqueViewers: new Set(rows.map(v => v.viewerKey)).size, comments }];
      }));
    },
  };

  const store: ArtifactStore = {
    defaultEventLog: events,
    capabilities: { atomicConditionalWrite: true, consistentListings: true, transactionalBodies: false, keepsRuntimeDeclaration: true },

    async get(id) {
      return metas.get(id) ?? null;
    },

    async put(meta, options) {
      const current = metas.get(meta.id);
      const expected = options?.expectVersion ?? undefined;
      if (expected === null && current) throw conflict('An artifact with this id already exists', { id: meta.id });
      if (typeof expected === 'number' && (current?.version ?? null) !== expected) {
        throw conflict('The artifact changed since it was read', {
          id: meta.id,
          expectedVersion: expected,
          currentVersion: current?.version ?? null,
        });
      }
      metas.set(meta.id, meta);
    },

    async remove(id) {
      accessRows.delete(id);
      for (const [key,value] of visits) if (value.artifactId === id) visits.delete(key);
      metas.delete(id);
      for (const [token, owner] of shares) if (owner === id) shares.delete(token);
    },

    async list(owner, options) {
      return [...metas.values()]
        .filter((m) => m.owner === owner)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .slice(0, options?.limit ?? 50);
    },

    async putShare(token, id) {
      shares.set(token, id);
    },
    async resolveShare(token) {
      return shares.get(token) ?? null;
    },
    async removeShare(token) {
      shares.delete(token);
    },
  };

  const bodyStore: BodyStore = {
    async put(key, html) {
      bodies.set(key, html);
    },
    async get(key) {
      return bodies.get(key) ?? null;
    },
    async removeArtifact(id) {
      let n = 0;
      for (const key of [...bodies.keys()]) {
        if (key.startsWith(`${id}/`)) {
          bodies.delete(key);
          n++;
        }
      }
      return n;
    },
  };

  const commentStore: CommentStore = {
    async listThreads(artifactId) {
      return [...threads.values()]
        .filter((t) => t.artifactId === artifactId)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    },
    async getThread(id: ThreadId) {
      return threads.get(id) ?? null;
    },
    async putThread(state) {
      threads.set(state.id, state);
    },
  };

  return {
    store, bodies: bodyStore, comments: commentStore, state, access, analytics,
    leads: createMemoryLeadStore(), grants: createMemoryGrantStore(), embeds: createMemoryEmbedGrantStore(),
    docs: docStoreOverState(state), tickets: createMemoryTicketLedger(), assets: createMemoryAssetStore(),
    invites: createMemoryInviteStore(), events, inspect: { metas, bodies },
  };
}

export { createMemoryTicketLedger } from './tickets.ts';
export { createMemoryVerificationCodeStore } from './verification.ts';
export { createMemoryAccessRequestStore } from './access-requests.ts';
export { createMemoryEmbedGrantStore } from './embed-grants.ts';
