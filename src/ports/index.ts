/**
 * Ports: every capability the core needs from the outside world, and nothing more. Adapters
 * implement these; the domain and the use cases import only from here.
 *
 * `StoreCapabilities` is the contract's honest half. Implementations differ — a local filesystem
 * write is atomic-ish and instant, Netlify Blobs has no compare-and-set, S3 listings are eventually
 * consistent — so each adapter declares what it can actually promise, and the use cases change
 * behaviour accordingly instead of pretending the differences do not exist.
 */

import type { ArtifactEvent, ArtifactId, ArtifactMeta } from '../domain/artifact/artifact.ts';
import type { StateEntry, StateSummary } from '../domain/state/state.ts';
import type { EventRecord, NewEventRecord } from '../domain/events.ts';
import type { DeadLetter, Subscription } from '../domain/webhook.ts';
import type { ThreadId, ThreadState } from '../domain/comment/thread.ts';

export interface StoreCapabilities {
  /** Can the store refuse a write whose expected version is stale, atomically? */
  readonly atomicConditionalWrite: boolean;
  /** Is a listing immediately consistent after a write? */
  readonly consistentListings: boolean;
  /** Are bodies written all-or-nothing with their metadata? */
  readonly transactionalBodies: boolean;
  /**
   * Does `put` keep the runtime `capabilities` and `contract` fields of the metadata? Optional so
   * existing adapters stay valid; absent means false, and publishing a page that declares
   * capabilities to such a store is refused as `unsupported` instead of silently losing them.
   */
  readonly keepsRuntimeDeclaration?: boolean;
}

/** A store with a transactional outbox accepts domain events on the same write as the mutation. */
export interface MutationStore {
  mutationLog?(): Promise<EventLog | undefined>;
}
export interface MutationOptions {
  readonly events?: readonly ArtifactEvent[];
}

export interface ArtifactWriteOptions extends MutationOptions {
  readonly expectVersion?: number | null;
  /** Protect against an intervening share rotation, which does not bump the artifact version. */
  readonly expectShareToken?: string | null;
}

export interface ArtifactStore extends MutationStore {
  /** When true, the metadata commit also updates the share lookup in the same transaction. */
  managesShareIndex?(): Promise<boolean>;
  /** Stock adapters with a separate, post-commit activity log expose it to host composition. */
  readonly defaultEventLog?: EventLog;
  readonly capabilities: StoreCapabilities;
  get(id: ArtifactId): Promise<ArtifactMeta | null>;
  /**
   * Persist metadata. `expectVersion` means "only if the stored version is this value" — adapters
   * with `atomicConditionalWrite` honour it atomically; the others check and then write, and the
   * caller relies on the optional lock port for in-process serialisation.
   */
  put(meta: ArtifactMeta, options?: ArtifactWriteOptions): Promise<void>;
  /**
   * Optional atomic metadata + body commit. The body bundle belongs to this operation, avoiding
   * shared staging buffers when concurrent writers use one adapter instance. Adapters without this
   * method retain the BodyStore.put followed by ArtifactStore.put protocol.
   */
  putWithBodies?(
    meta: ArtifactMeta,
    bodies: readonly { readonly key: string; readonly html: string }[],
    options?: ArtifactWriteOptions,
  ): Promise<void>;
  remove(id: ArtifactId): Promise<void>;
  list(owner: string, options?: { readonly limit?: number }): Promise<ArtifactMeta[]>;
  putShare(token: string, id: ArtifactId): Promise<void>;
  resolveShare(token: string): Promise<ArtifactId | null>;
  removeShare(token: string): Promise<void>;
}

/** HTML bodies, keyed `${artifactId}/${version}`. Separate from metadata so listings stay small. */
export interface BodyStore {
  put(key: string, html: string): Promise<void>;
  get(key: string): Promise<string | null>;
  removeArtifact(id: ArtifactId): Promise<number>;
}

/**
 * Artifact state (the `window.storage` equivalent). Keyed by artifact, scope string and key, so a
 * personal scope and a shared one can never collide on the same key.
 *
 * `putIfRev` is optional behaviour, not a separate type: a store that cannot do it atomically must
 * throw `unsupported` rather than pretend, so the caller can decide (the memory and Postgres stores
 * do it; Cloudflare KV cannot).
 */
export interface StateStore extends MutationStore {
  removeArtifact?(artifactId: ArtifactId): Promise<number>;
  get(artifactId: ArtifactId, scope: string, key: string): Promise<StateEntry | null>;
  /**
   * Last-write-wins write. The store assigns `rev` (previous rev + 1, or 1) atomically with the write
   * and returns the entry it committed; the `rev` on the argument is only a hint and is ignored. The
   * caller must hand back the returned entry, never a later `get`, which may already be someone
   * else's write.
   */
  put(entry: StateEntry, options?: MutationOptions): Promise<StateEntry>;
  /**
   * CAS on `rev`. `expectRev: null` means "only if absent". False when it lost. On a win the stored
   * entry is the argument as given, so the caller supplies `rev: expectRev + 1` (or 1) itself.
   */
  putIfRev(entry: StateEntry, expectRev: number | null, options?: MutationOptions): Promise<boolean>;
  remove(artifactId: ArtifactId, scope: string, key: string, options?: MutationOptions): Promise<boolean>;
  list(artifactId: ArtifactId, scope: string, prefix: string): Promise<StateSummary[]>;
  /** Bytes held by every scope of one artifact, for the quota check. */
  usage(artifactId: ArtifactId): Promise<number>;
}

export interface CommentStore extends MutationStore {
  listThreads(artifactId: string): Promise<ThreadState[]>;
  getThread(id: ThreadId): Promise<ThreadState | null>;
  putThread(state: ThreadState, options?: MutationOptions): Promise<void>;
}

export interface EventSink {
  publish(events: readonly ArtifactEvent[], recordedIn?: EventLog): Promise<void>;
}

/**
 * Durable, ordered, cursor-readable events. `append` assigns `seq`; `since` returns records with
 * `seq > after`, oldest first. Both are per artifact on read because that is what a caller has in
 * hand; the sequence itself is global so one cursor can span artifacts.
 */
export interface EventLog {
  /** Whether the backing schema supports an activity cursor. */
  available?(): Promise<boolean>;
  append(records: readonly NewEventRecord[]): Promise<number[]>;
  since(artifactId: string, after: number, limit: number): Promise<EventRecord[]>;
  /** Global read across artifacts, which is what a webhook drain needs: one cursor, many artifacts. */
  sinceAll(after: number, limit: number): Promise<EventRecord[]>;
}

export interface Clock {
  now(): Date;
}

export interface IdSource {
  artifactId(): ArtifactId;
  threadId(): ThreadId;
  shareToken(): string;
}

/** HMAC in the reference build; swap for KMS or a database-backed token table. */
export interface TokenSigner {
  sign(payload: string): Promise<string>;
  verify(payload: string, token: string): Promise<boolean>;
}

/** Optional: in-process serialisation per key, for stores without compare-and-set. */
export type Lock = <T>(key: string, fn: () => Promise<T>) => Promise<T>;

/**
 * A reader who traded an address for a share link (ADR 0004). No IP, no user agent, no referrer:
 * an address, the artifact it unblocked, its version at the time, and when.
 */
export interface Lead {
  /** Optional verification and consent evidence supplied by the host verification adapter. */
  readonly verifiedAt?: string;
  readonly consent?: string;
  readonly artifactId: ArtifactId;
  readonly email: string;
  readonly version: number;
  readonly capturedAt: string;
}

export interface LeadStoreCapabilities {
  /**
   * Can the store refuse a second lead for the same `(artifactId, email.lowercased)` in one write?
   * False means the caller may store a duplicate and the count is best-effort.
   */
  readonly dedupesEmail: boolean;
  /** Is a listing immediately consistent after a write? */
  readonly consistentListings: boolean;
}

/**
 * Where an email gate (ADR 0004) keeps what it collected. Deliberately small: `record` is the only
 * write path, and its boolean is the whole dedupe contract. Retention is the caller's cron, not the
 * store's; `prune` is the one maintenance operation, and it returns what it removed.
 */
export interface LeadStore {
  readonly capabilities: LeadStoreCapabilities;
  /** True when the lead was stored, false when this address was already on this artifact's list. */
  record(lead: Lead): Promise<boolean>;
  list(artifactId: ArtifactId): Promise<Lead[]>;
  count(artifactId: ArtifactId): Promise<number>;
  /** Remove leads captured before `capturedBeforeISO`. Returns how many rows went. */
  prune(capturedBeforeISO: string): Promise<number>;
}

/**
 * A named analytics event with an actor. Exactly the shape the telemetry adapters implement
 * (`Telemetry.capture`), declared here so the application layer can emit one without importing an
 * adapter — `gate: { analytics: posthogTelemetry(...) }` type-checks structurally.
 */
export interface AnalyticsSink {
  capture(event: {
    readonly name: string;
    readonly distinctId: string;
    readonly properties: Record<string, string | number | boolean>;
  }): Promise<void>;
}

export interface RateLimitDecision {
  readonly allowed: boolean;
  /** Seconds until the next attempt may pass. Zero when allowed. */
  readonly retryAfterSeconds: number;
}

/**
 * A counter with a window, keyed by whatever the caller passes. The reference implementation is
 * in-process and says so (ADR 0004): it is a speed bump for a script, not a botnet defence.
 */
export interface RateLimiter {
  check(key: string, nowMs: number): RateLimitDecision;
}


/** Run-time services: the ports that are infrastructure-shaped rather than domain-shaped. */
/**
 * Subscriptions and their dead letters. `advance` is the only mutation a delivery makes on a
 * subscription, and it must not move a cursor backwards.
 */
export interface SubscriptionStore {
  put(subscription: Subscription): Promise<void>;
  get(id: string): Promise<Subscription | null>;
  list(ownerId: string): Promise<Subscription[]>;
  /** Every active subscription, for a drain that is not scoped to one owner. */
  listAll(): Promise<Subscription[]>;
  remove(id: string): Promise<boolean>;
  advance(
    id: string,
    patch: {
      cursor?: number;
      consecutiveFailures?: number;
      active?: boolean;
      pending?: Subscription['pending'] | null;
    },
  ): Promise<void>;
  deadLetter(letter: DeadLetter): Promise<void>;
  deadLetters(subscriptionId: string): Promise<DeadLetter[]>;
}

/**
 * One HTTP delivery attempt. A port so webhooks can be handed to Svix/Hookdeck/Convoy (ADR 0003):
 * the reference adapter is in-process, with none of their replay UI or delivery log.
 */
export interface WebhookSender {
  /** True when the endpoint accepted it (2xx). Never throws for a 4xx/5xx — that is a failed attempt. */
  send(input: {
    /** Stable per subscription: a hosted sender creates one endpoint per subscription, not per URL. */
    readonly subscriptionId: string;
    readonly url: string;
    readonly secret: string;
    readonly kind: string;
    readonly deliveryId: string;
    readonly seq: number;
    readonly body: string;
  }): Promise<{ ok: boolean; status: number; error?: string }>;
}

export interface Runtime extends Clock {
  readonly ids: IdSource;
  readonly signer: TokenSigner;
  readonly events: EventSink;
  readonly lock?: Lock;
}

export * from './grant-store.ts';
export * from './principal-directory.ts';
export * from './doc-store.ts';
export * from './embed-grant-store.ts';
export * from './upload-ticket.ts';
export * from './asset-store.ts';
export * from './file-source.ts';
export * from './room-hub.ts';
export * from './sampler.ts';
export * from './tool-gateway.ts';
export * from './message-sender.ts';
export * from './verification-store.ts';
export * from './access-request-store.ts';
export * from './invite-store.ts';
export * from './engagement-source.ts';
export * from './search-index.ts';

export const NO_EVENTS: EventSink = { publish: async () => {} };

/** Deployment policy is separate from HTML and inaccessible to an artifact's state bridge. */
export interface AccessStore {
  get(id: ArtifactId): Promise<{ settings: import('../domain/access.ts').AccessSettings; rev: number } | null>;
  put(id: ArtifactId, settings: import('../domain/access.ts').AccessSettings, expectRev: number | null): Promise<boolean>;
}

/** Audience-only aggregate analytics. Viewer keys are opaque deployment-derived identifiers. */
export interface ArtifactAnalytics {
  /** Null means the audience provider is unavailable, not zero visits. */
  readonly views: number | null;
  readonly uniqueViewers: number | null;
  /** Current comments, including replies and resolved threads, across all HTML versions. */
  readonly comments: number;
}
export interface AnalyticsStore {
  recordView(input: { artifactId: ArtifactId; visitId: string; viewerKey: string; version: number; at: string }): Promise<void>;
  /** Batch reads keep artifact libraries from making one query per row. */
  summaries(ids: readonly ArtifactId[]): Promise<Record<string, ArtifactAnalytics>>;
}
