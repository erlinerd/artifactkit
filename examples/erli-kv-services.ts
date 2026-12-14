/**
 * KV-backed EventLog and SubscriptionStore for the erli Worker deployment.
 *
 * The official adapters ship memory and Postgres/Supabase implementations;
 * this fills the gap for a single-writer Cloudflare Worker on free-tier KV.
 * Seq assignment is read-increment-write, which is only safe because the
 * deployment has one writer (the same caveat the KV artifact adapter makes
 * in docs/hosting.md).
 */

import type { EventLog, SubscriptionStore } from '../src/ports/index.ts';
import type { EventRecord, NewEventRecord } from '../src/domain/events.ts';
import type { Subscription, DeadLetter } from '../src/domain/webhook.ts';

interface RawKV {
  get(key: string, type: 'text'): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
  list(options?: { prefix?: string; limit?: number; cursor?: string }): Promise<{
    keys: { name: string }[];
    list_complete: boolean;
    cursor?: string;
  }>;
}

const pad = (seq: number) => String(seq).padStart(20, '0');

export function createKvEventLog(kv: RawKV): EventLog {
  const readCounter = async (): Promise<number> => {
    const raw = await kv.get('events/_counter', 'text');
    return raw ? Number(raw) : 0;
  };

  const allRecords = async (): Promise<EventRecord[]> => {
    const out: EventRecord[] = [];
    let cursor: string | undefined;
    for (;;) {
      const page = await kv.list({ prefix: 'events/', ...(cursor ? { cursor } : {}) });
      for (const key of page.keys) {
        if (key.name === 'events/_counter') continue;
        const raw = await kv.get(key.name, 'text');
        if (raw) out.push(JSON.parse(raw) as EventRecord);
      }
      if (page.list_complete || !page.cursor) break;
      cursor = page.cursor;
    }
    out.sort((a, b) => a.seq - b.seq);
    return out;
  };

  return {
    async available() {
      return true;
    },
    async append(records: readonly NewEventRecord[]) {
      let seq = await readCounter();
      const assigned: number[] = [];
      for (const record of records) {
        seq += 1;
        assigned.push(seq);
        const stored: EventRecord = { ...record, seq };
        await kv.put(`events/${pad(seq)}`, JSON.stringify(stored));
      }
      await kv.put('events/_counter', String(seq));
      return assigned;
    },
    async since(artifactId: string, after: number, limit: number) {
      const all = await allRecords();
      return all.filter((r) => r.artifactId === artifactId && r.seq > after).slice(0, limit);
    },
    async sinceAll(after: number, limit: number) {
      const all = await allRecords();
      return all.filter((r) => r.seq > after).slice(0, limit);
    },
  };
}

export function createKvSubscriptionStore(kv: RawKV): SubscriptionStore {
  const subKey = (id: string) => `whsub/${id}`;
  const deadKey = (subscriptionId: string, seq: number) => `whdead/${subscriptionId}/${pad(seq)}`;

  const allSubs = async (): Promise<Subscription[]> => {
    const page = await kv.list({ prefix: 'whsub/' });
    const out: Subscription[] = [];
    for (const key of page.keys) {
      const raw = await kv.get(key.name, 'text');
      if (raw) out.push(JSON.parse(raw) as Subscription);
    }
    return out;
  };

  const allDead = async (subscriptionId: string): Promise<DeadLetter[]> => {
    const page = await kv.list({ prefix: `whdead/${subscriptionId}/` });
    const out: DeadLetter[] = [];
    for (const key of page.keys) {
      const raw = await kv.get(key.name, 'text');
      if (raw) out.push(JSON.parse(raw) as DeadLetter);
    }
    out.sort((a, b) => a.seq - b.seq);
    return out;
  };

  return {
    async put(subscription: Subscription) {
      await kv.put(subKey(subscription.id), JSON.stringify(subscription));
    },
    async get(id: string) {
      const raw = await kv.get(subKey(id), 'text');
      return raw ? (JSON.parse(raw) as Subscription) : null;
    },
    async list(ownerId: string) {
      const subs = await allSubs();
      return subs.filter((s) => s.ownerId === ownerId);
    },
    async listAll() {
      return allSubs();
    },
    async remove(id: string) {
      const sub = await this.get(id);
      if (!sub) return false;
      await kv.delete(subKey(id));
      const letters = await allDead(id);
      for (const letter of letters) await kv.delete(deadKey(id, letter.seq));
      return true;
    },
    async advance(id, patch) {
      const sub = await this.get(id);
      if (!sub) return;
      const { pending, ...rest } = patch;
      const next: Subscription = {
        ...sub,
        ...rest,
        ...(pending === undefined ? {} : pending === null ? { pending: undefined } : { pending }),
      };
      await kv.put(subKey(id), JSON.stringify(next));
    },
    async deadLetter(letter: DeadLetter) {
      await kv.put(deadKey(letter.subscriptionId, letter.seq), JSON.stringify(letter));
    },
    async deadLetters(subscriptionId: string) {
      return allDead(subscriptionId);
    },
  };
}

// ---------------------------------------------------------------------------
// KV-backed VerificationCodeStore / InviteStore / AccessRequestStore so the
// email-gated routes (codes, invites, access requests) light up on the
// free-tier deployment. Same single-writer caveat as the event log.

import type { VerificationCodeStore, InviteStore, AccessRequestStore } from '../src/ports/index.ts';
import type { IssuedVerificationCode } from '../src/ports/verification-store.ts';
import type { AccessRequest, AccessRequestStatus } from '../src/ports/access-request-store.ts';
import type { InviteRecord } from '../src/domain/invite.ts';
import type { RecordInviteInput, RecordViewInput, MarkEngagementInput } from '../src/ports/invite-store.ts';

const MAXCodeAttempts = 6;

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const emailKey = (email: string) => email.toLowerCase().replace(/[^a-z0-9._@-]/g, '_');

export function createKvVerificationStore(kv: RawKV): VerificationCodeStore {
  const key = (artifactId: string, email: string) => `vcode/${artifactId}/${emailKey(email)}`;
  interface CodeRow { readonly codeHash: string; readonly expiresAt: string; readonly attempts: number }
  return {
    async issue({ artifactId, email, ttlSeconds }): Promise<IssuedVerificationCode> {
      const code = String(Math.floor(100000 + Math.random() * 900000));
      const codeHash = await sha256Hex(`${artifactId}|${email}|${code}`);
      const expiresAt = new Date(Date.now() + ttlSeconds * 1000).toISOString();
      await kv.put(key(artifactId, email), JSON.stringify({ codeHash, expiresAt, attempts: 0 } satisfies CodeRow));
      return { code, expiresAt };
    },
    async consume({ artifactId, email, code }) {
      const k = key(artifactId, email);
      const raw = await kv.get(k, 'text');
      if (!raw) return false;
      const record = JSON.parse(raw) as CodeRow;
      if (new Date(record.expiresAt).getTime() < Date.now()) {
        await kv.delete(k);
        return false;
      }
      const codeHash = await sha256Hex(`${artifactId}|${email}|${code}`);
      if (record.codeHash === codeHash) {
        await kv.delete(k);
        return record.attempts < MAXCodeAttempts;
      }
      await kv.put(k, JSON.stringify({ ...record, attempts: record.attempts + 1 }));
      return false;
    },
    async revoke({ artifactId, email }) {
      const k = key(artifactId, email);
      const raw = await kv.get(k, 'text');
      await kv.delete(k);
      return raw !== null;
    },
  };
}

export function createKvInviteStore(kv: RawKV): InviteStore {
  const prefix = 'invite/';
  const short = (tokenHash: string) => tokenHash.slice(0, 32);

  const find = async (tokenHash: string): Promise<{ key: string; record: InviteRecord } | null> => {
    const page = await kv.list({ prefix });
    const suffix = `/${short(tokenHash)}`;
    for (const entry of page.keys) {
      if (!entry.name.endsWith(suffix)) continue;
      const raw = await kv.get(entry.name, 'text');
      if (raw) return { key: entry.name, record: JSON.parse(raw) as InviteRecord };
    }
    return null;
  };

  return {
    async record(input: RecordInviteInput) {
      const key = `${prefix}${input.artifactId}/${short(input.tokenHash)}`;
      const existing = await kv.get(key, 'text');
      if (existing) return null;
      const record: InviteRecord = {
        inviteId: `inv_${crypto.randomUUID().slice(0, 12)}`,
        artifactId: input.artifactId,
        email: input.email,
        role: input.role,
        tokenHash: input.tokenHash,
        sentAt: input.sentAt ?? new Date().toISOString(),
        expiresAt: input.expiresAt,
        openedAt: null,
        clickedAt: null,
        viewCount: 0,
        lastViewAt: null,
      };
      await kv.put(key, JSON.stringify(record));
      return record;
    },
    async byTokenHash(tokenHash: string) {
      const found = await find(tokenHash);
      return found?.record ?? null;
    },
    async list(artifactId, options) {
      const page = await kv.list({ prefix: `${prefix}${artifactId}/` });
      const out: InviteRecord[] = [];
      for (const entry of page.keys) {
        const raw = await kv.get(entry.name, 'text');
        if (raw) out.push(JSON.parse(raw) as InviteRecord);
      }
      out.sort((a, b) => b.sentAt.localeCompare(a.sentAt));
      const email = options?.email;
      const narrowed = email === undefined ? out : out.filter((r) => r.email === email.toLowerCase());
      const limit = options?.limit;
      return limit === undefined ? narrowed : narrowed.slice(0, limit);
    },
    async recordView(input: RecordViewInput) {
      if (input.tokenHash === null) return;
      const found = await find(input.tokenHash);
      if (!found) return;
      const { key, record } = found;
      const at = input.at ?? new Date().toISOString();
      await kv.put(key, JSON.stringify({
        ...record,
        viewCount: record.viewCount + 1,
        lastViewAt: at,
        openedAt: record.openedAt ?? at,
      } satisfies InviteRecord));
    },
    async markEngagement(input: MarkEngagementInput) {
      const page = await kv.list({ prefix });
      const email = input.email.toLowerCase();
      for (const entry of page.keys) {
        const raw = await kv.get(entry.name, 'text');
        if (!raw) continue;
        const record = JSON.parse(raw) as InviteRecord;
        if (record.email !== email) continue;
        if (input.artifactId !== null && input.artifactId !== undefined && record.artifactId !== input.artifactId) continue;
        const at = input.at;
        await kv.put(entry.name, JSON.stringify({
          ...record,
          openedAt: input.kind === 'opened' || input.kind === 'clicked' ? (record.openedAt ?? at) : record.openedAt,
          clickedAt: input.kind === 'clicked' ? (record.clickedAt ?? at) : record.clickedAt,
        } satisfies InviteRecord));
        return true;
      }
      return false;
    },
  };
}

export function createKvAccessRequestStore(kv: RawKV): AccessRequestStore {
  const prefix = 'areq/';
  const key = (artifactId: string, email: string) => `${prefix}${artifactId}/${emailKey(email)}`;

  const listArtifact = async (artifactId: string): Promise<AccessRequest[]> => {
    const page = await kv.list({ prefix: `${prefix}${artifactId}/` });
    const out: AccessRequest[] = [];
    for (const entry of page.keys) {
      const raw = await kv.get(entry.name, 'text');
      if (raw) out.push(JSON.parse(raw) as AccessRequest);
    }
    out.sort((a, b) => b.requestedAt.localeCompare(a.requestedAt));
    return out;
  };

  return {
    async put(request: AccessRequest) {
      await kv.put(key(request.artifactId, request.email), JSON.stringify(request));
    },
    async get(artifactId, email) {
      const raw = await kv.get(key(artifactId, email), 'text');
      return raw ? (JSON.parse(raw) as AccessRequest) : null;
    },
    async list(artifactId, options): Promise<readonly AccessRequest[]> {
      const all = await listArtifact(artifactId);
      const status: AccessRequestStatus | undefined = options?.status;
      const filtered = status === undefined ? all : all.filter((r) => r.status === status);
      const limit = options?.limit;
      return limit === undefined ? filtered : filtered.slice(0, limit);
    },
    async removeArtifact(artifactId) {
      const all = await listArtifact(artifactId);
      for (const request of all) await kv.delete(key(artifactId, request.email));
      return all.length;
    },
  };
}

// KV-backed AccessStore (per-artifact access settings with optimistic rev).
export function createKvAccessSettingsStore(kv: RawKV): import('../src/ports/index.ts').AccessStore {
  const prefix = 'aset/';
  type Row = { readonly settings: import('../src/domain/access.ts').AccessSettings; readonly rev: number };
  return {
    async get(id) {
      const raw = await kv.get(`${prefix}${id}`, 'text');
      return raw ? (JSON.parse(raw) as Row) : null;
    },
    async put(id, settings, expectRev) {
      const key = `${prefix}${id}`;
      const raw = await kv.get(key, 'text');
      const current = raw ? (JSON.parse(raw) as Row) : null;
      if ((current?.rev ?? null) !== expectRev) return false;
      await kv.put(key, JSON.stringify({ settings, rev: (current?.rev ?? 0) + 1 } satisfies Row));
      return true;
    },
  };
}
