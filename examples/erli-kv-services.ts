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
