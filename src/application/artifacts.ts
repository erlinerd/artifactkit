/**
 * The application layer: use cases. Orchestration only — read a port, call a domain method, write a
 * port, publish events. No storage technology, no HTTP, no framework is knowable from here.
 */

import { Artifact, asArtifactId, bodyKey, type ArtifactEvent, type ArtifactId, type ArtifactMeta } from '../domain/artifact/artifact.ts';
import { decodeBase64Url, encodeBase64Url } from '../domain/base64url.ts';
import { DomainError, conflict, forbidden, notFound, invalid, type DomainErrorCode } from '../domain/errors.ts';
import { DEFAULT_LIMITS, type Limits } from '../domain/policy/contract.ts';
import { accessFor, DEFAULT_ACCESS } from '../domain/access.ts';
import { artifactCsp } from '../domain/policy/csp.ts';
import { normalizeFragment } from '../domain/policy/fragment.ts';
import { unsupported } from '../domain/errors.ts';
import type { AccessRequestStore, AccessStore, AnalyticsStore, ArtifactStore, AssetStore, BodyStore, CommentStore, DocStore, EmbedGrantStore, FileSourceRegistry, GrantStore, InviteStore, LeadStore, MessageSender, PrincipalDirectory, RoomHub, Runtime, Sampler, SearchIndex, StateStore, ToolGateway, UploadTicketLedger, VerificationCodeStore } from '../ports/index.ts';
import { commitMutation, type ActivityReader } from './events.ts';
import { assertDeclarationServable } from './capabilities/declaration.ts';
import { checkSharePassword, hashSharePassword } from './share-password.ts';

export interface Deps {
  readonly store: ArtifactStore;
  readonly bodies: BodyStore;
  readonly comments: CommentStore;
  /** Optional: a deployment without a state store simply has no artifact state routes. */
  readonly state?: StateStore;
  /** Optional: single-use access codes for verified email. Absent means no code can be issued. */
  readonly codes?: VerificationCodeStore;
  /** Optional: how an invite or a code leaves the building. Absent means a code is minted but unsent. */
  readonly sender?: MessageSender;
  /**
   * Optional: who was invited, and what happened to it (ADR 0009). Absent means invites are sent but
   * nothing is recorded — the mail still works, the attribution does not.
   */
  readonly invites?: InviteStore;
  /** Optional: pending access requests. Absent means the deployment does not take them. */
  readonly requests?: AccessRequestStore;
  readonly access?: AccessStore;
  readonly leads?: LeadStore;
  /** A deployment opts in to embeds by installing its own grant store. */
  readonly embedGrants?: EmbedGrantStore;
  readonly analytics?: AnalyticsStore;
  /**
   * Optional: the host's own search index. Absent means search walks the store's bodies, which is the
   * default and needs no index at all. Present and answering `null` also walks, so a cold index is a
   * slower answer rather than an empty one. It returns CANDIDATES only — the use case still reads the
   * bodies, matches the text and bounds the answer.
   */
  readonly search?: SearchIndex;
  /** Optional: webhook subscriptions. Absent means the deployment has no webhook routes. */
  readonly webhooks?: {
    create(input: { ownerId: string; url: string; kinds?: unknown; artifactIds?: unknown }): Promise<unknown>;
    list(ownerId: string): Promise<unknown[]>;
    remove(id: string, ownerId: string): Promise<boolean>;
    rotate(id: string, ownerId: string): Promise<unknown>;
    deadLetters(id: string, ownerId: string): Promise<unknown[]>;
    drain(options?: { subscriptionId?: string; ownerId?: string; limit?: number }): Promise<unknown>;
  };
  /** Optional: reading the event cursor. Publishing goes through `runtime.events`. */
  readonly events?: ActivityReader;
  readonly runtime: Runtime;
  readonly limits?: Limits;
  /**
   * The capability runtime's ports (ADR 0007). All optional: a deployment that wires none of them is
   * the single-owner deployment it always was. `docs` defaults to a state-backed store when `state`
   * is present; `grants` and `directory` default to "owner only".
   */
  readonly caps?: RuntimePorts;
  /**
   * The host verifies visitors' email by its own means (and passes `AccessIdentity` to the use cases), so
   * link roles above `viewer` are meaningful even with no `PrincipalDirectory` (ADR 0006 section 3).
   */
  readonly verifiesVisitors?: boolean;
}

export interface RuntimePorts {
  readonly grants?: GrantStore;
  readonly directory?: PrincipalDirectory;
  readonly docs?: DocStore;
  /** One-time upload tickets; absent means `artifact_upload_url` and the upload route are `unsupported`. */
  readonly tickets?: UploadTicketLedger;
  /** Where `assets` keeps bytes. Absent means a page cannot declare `assets` here. */
  readonly assets?: AssetStore;
  /** The file sources this host registered, by name. Absent means a page cannot declare `files` here. */
  readonly files?: FileSourceRegistry;
  /** `room`: absent means the capability is not served. */
  readonly rooms?: RoomHub;
  /** `sample`: absent means the capability is not served (it cannot work without a model). */
  readonly sampler?: Sampler;
  /** `mcp`: the servers the host registered. Absent means the capability is not served. */
  readonly tools?: ToolGateway;
}

const limitsOf = (deps: Deps): Limits => deps.limits ?? DEFAULT_LIMITS;

export interface PublishResult {
  readonly meta: ArtifactMeta;
}

export async function publishArtifact(
  deps: Deps,
  input: {
    title: string;
    html: string;
    description?: string;
    owner: string;
    /** The runtime capabilities the page declares (ADR 0007); validated against the registry. */
    capabilities?: unknown;
    contract?: unknown;
    /** Opt in to wrapping an HTML fragment into the complete document the contract requires. */
    normalize?: boolean;
  },
): Promise<PublishResult> {
  const artifact = Artifact.create({
    id: deps.runtime.ids.artifactId(),
    title: input.title,
    ...(input.description === undefined ? {} : { description: input.description }),
    html: input.normalize === true ? normalizeFragment(input.html) : input.html,
    owner: input.owner,
    now: deps.runtime.now(),
    limits: limitsOf(deps),
    ...(input.capabilities === undefined ? {} : { capabilities: input.capabilities }),
    ...(input.contract === undefined ? {} : { contract: input.contract }),
  });
  assertStoreKeepsDeclaration(deps, artifact.snapshot());
  await assertDeclarationServable(deps, artifact.snapshot().capabilities, input.owner);

  await persistWithBodies(deps, artifact.snapshot(), artifact.bodies(), { expectVersion: null }, artifact.pullEvents());
  return { meta: artifact.snapshot() };
}

export interface UpdateArtifactInput {
  readonly id: string;
  readonly by: string;
  readonly expectedVersion: number;
  /** Verified by the embedding application; token is rechecked here on every edit. */
  readonly editor?: { identity: import('../domain/access.ts').AccessIdentity; token: string };
  readonly html?: string;
  readonly edits?: readonly { readonly oldStr: string; readonly newStr: string }[];
  readonly title?: string;
  readonly description?: string;
  /** Omit to carry the stored set forward, `{}` to clear, non-empty for the full new set. */
  readonly capabilities?: unknown;
  readonly contract?: unknown;
  /** Opt in to wrapping a replacement `html` fragment into a complete document (edits are never normalized). */
  readonly normalize?: boolean;
  /** The caller's level already authorises writing (an `admin` grant); see `Artifact.update`. */
  readonly authorised?: boolean;
}

export async function updateArtifact(deps: Deps, input: UpdateArtifactInput): Promise<ArtifactMeta> {
  if (input.edits && input.edits.length > limitsOf(deps).maxEdits) {
    throw invalid(`At most ${limitsOf(deps).maxEdits} edits per update`);
  }
  return mutate(deps, input.id, async (artifact) => {
    let editorAuthorized = false;
    if (input.editor && deps.access) {
      const { identity, token } = input.editor;
      if (identity.id !== input.by) throw forbidden('Editor identity does not match the caller');
      const settings = (await deps.access.get(artifact.id))?.settings ?? DEFAULT_ACCESS;
      editorAuthorized = accessFor({ owner: artifact.owner, validLink: artifact.meta.shareToken === token && await deps.store.resolveShare(token) === artifact.id, identity, settings }).edit;
    }
    const authorised = input.authorised === true || editorAuthorized;
    if (!authorised) artifact.assertOwner(input.by);
    artifact.update({
      editorAuthorized,
      ...(input.authorised === true ? { authorised: true } : {}),
      ...(input.capabilities === undefined ? {} : { capabilities: input.capabilities }),
      ...(input.contract === undefined ? {} : { contract: input.contract }),
      expectedVersion: input.expectedVersion,
      by: input.by,
      now: deps.runtime.now(),
      limits: limitsOf(deps),
      ...(input.html === undefined ? {} : { html: input.normalize === true ? normalizeFragment(input.html) : input.html }),
      ...(input.edits === undefined ? {} : { edits: input.edits }),
      ...(input.title === undefined ? {} : { title: input.title }),
      ...(input.description === undefined ? {} : { description: input.description }),
    });
    assertStoreKeepsDeclaration(deps, artifact.snapshot());
    // Only when the declaration was part of this update: `artifact.publish` from a page carries the stored set forward.
    if (input.capabilities !== undefined) await assertDeclarationServable(deps, artifact.snapshot().capabilities, input.by, authorised ? 'admin' : 'owner');
    return artifact.snapshot();
  });
}

/**
 * A store that cannot keep the declaration would drop it and the page would silently lose its
 * capabilities on the next read. Refuse at the door, in words that name the way out.
 */
function assertStoreKeepsDeclaration(deps: Deps, meta: ArtifactMeta): void {
  const declares = Object.keys(meta.capabilities ?? {}).length > 0;
  if (declares && deps.store.capabilities.keepsRuntimeDeclaration !== true) {
    throw unsupported(
      'This deployment\'s artifact store does not keep runtime capabilities (memory, filesystem, Cloudflare KV, Postgres and Supabase do; ' +
        'see ADR 0007). Publish without `capabilities`, or use a store that does.',
      { capabilities: Object.keys(meta.capabilities ?? {}) },
    );
  }
}

/** Read identity, access and version metadata without fetching any HTML bodies. */
export async function getArtifactMeta(deps: Pick<Deps, 'store'>, id: string): Promise<ArtifactMeta> {
  const meta = await deps.store.get(asArtifactId(id));
  if (!meta) throw notFound('No such artifact', { id });
  return meta;
}

export async function getArtifact(deps: Deps, id: string, version?: number): Promise<{ meta: ArtifactMeta; html: string }> {
  const artifact = await load(deps, id);
  return { meta: artifact.snapshot(), html: artifact.htmlAt(version) };
}

export async function listArtifacts(deps: Deps, owner: string, limit = 50): Promise<ArtifactMeta[]> {
  return deps.store.list(owner, { limit });
}

/**
 * Read the `password` argument of a share request: `undefined` leaves the link as it is, `null` or `""`
 * removes the passphrase, a string sets it — after the length check, so a refused passphrase never
 * mints a token (a half-configured share must not exist even briefly).
 */
async function readSharePassword(input: unknown): Promise<{ changed: boolean; hash: string | null }> {
  if (input === undefined) return { changed: false, hash: null };
  if (input === null || input === '') return { changed: true, hash: null };
  const verdict = checkSharePassword(input);
  if (verdict.ok === false) throw invalid(`Cannot set that password: ${verdict.message}.`);
  return { changed: true, hash: await hashSharePassword(verdict.value) };
}

/**
 * Share, rotate, and (with `password`) put a passphrase on the link or take it off.
 *
 * One use case for all four acts on purpose: they all change the same metadata row, and splitting
 * them into four would let a caller hold a token without knowing whether it is protected. A rotation
 * carries the passphrase it already had — rotating is how you kill a leaked link, not how you
 * unlock one; only an explicit `password` (or `""`) moves the passphrase.
 */
export async function shareArtifact(
  deps: Deps,
  input: { id: string; by: string; rotate?: boolean; password?: string | null },
): Promise<{ token: string; passwordProtected: boolean }> {
  const asked = await readSharePassword(input.password);
  return mutate(deps, input.id, async (artifact) => {
    artifact.assertOwner(input.by);
    let token: string;
    if (artifact.meta.shareToken && !input.rotate) {
      token = artifact.meta.shareToken;
    } else {
      const atomicShare = await deps.store.managesShareIndex?.();
      if (!atomicShare && artifact.meta.shareToken && input.rotate) await deps.store.removeShare(artifact.meta.shareToken);
      token = deps.runtime.ids.shareToken();
      artifact.share({ token, by: input.by });
      if (!atomicShare) await deps.store.putShare(token, artifact.id);
    }
    if (asked.changed) artifact.protectShare({ hash: asked.hash, by: input.by });
    return { token, passwordProtected: Boolean(artifact.meta.sharePasswordHash), meta: artifact.snapshot() };
  });
}

export async function unshareArtifact(deps: Deps, input: { id: string; by: string }): Promise<ArtifactMeta> {
  const result = await mutate(deps, input.id, async (artifact) => {
    artifact.assertOwner(input.by);
    const previous = artifact.meta.shareToken;
    artifact.unshare({ by: input.by });
    if (previous && !(await deps.store.managesShareIndex?.())) await deps.store.removeShare(previous);
    // Signal a metadata-only commit to mutate, while keeping this use case's public return shape.
    return { meta: artifact.snapshot() };
  });
  return result.meta;
}

export async function deleteArtifact(deps: Deps, input: { id: string; by: string }): Promise<{ bodiesDeleted: number }> {
  return mutate(deps, input.id, async (artifact) => {
    artifact.assertOwner(input.by);
    if (artifact.meta.shareToken) await deps.store.removeShare(artifact.meta.shareToken);
    await deps.state?.removeArtifact?.(artifact.id);
    await deps.store.remove(artifact.id);
    const bodiesDeleted = await deps.bodies.removeArtifact(artifact.id);
    // Data and grants belong to the artifact and go with it.
    await deps.embedGrants?.removeArtifact(artifact.id);
    await deps.caps?.grants?.removeArtifact(artifact.id);
    await deps.caps?.docs?.removeArtifact(artifact.id);
    await deps.caps?.assets?.removeArtifact(artifact.id);
    return { bodiesDeleted };
  });
}

/* ── read side ──────────────────────────────────────────────────────────── */

export interface ServedArtifact {
  readonly html: string;
  readonly csp: string;
  readonly cacheControl: string;
  readonly frameAncestors: readonly string[];
  /** The page declares runtime capabilities, so a serving adapter should install the capability shim. */
  readonly declaresCapabilities: boolean;
}

export interface ViewTokenClaims {
  readonly id: string;
  readonly exp: number;
  /** Guest frames are tied to the current link and policy revision. */
  readonly share?: { token: string; accessRev: number | null; viewerKey?: string; visitId?: string };
}

export const viewTokenPayload = (claims: ViewTokenClaims): string => claims.share
  ? `v2.${claims.id}.${claims.exp}.${encodeBase64Url(JSON.stringify(claims.share))}`
  : `v1.${claims.id}.${claims.exp}`;

export async function mintViewToken(deps: Deps, claims: ViewTokenClaims): Promise<string> {
  return deps.runtime.signer.sign(viewTokenPayload(claims));
}

/**
 * Serve by staff view token or by share link. Both paths end in the same place: the current (or
 * named) version's HTML and the policy that will constrain it.
 */
export async function serveArtifact(
  deps: Deps,
  request: { kind: 'view'; id: string; token: string | null; version?: number } | { kind: 'share'; token: string },
  options: {
    readonly frameAncestors: readonly string[];
    readonly nowSeconds: number;
    readonly viewTokenTtl: number;
    /**
     * Whether this serve is a page a reader actually received. The driving adapter sets it false for
     * HEAD and for any path that answers without a body (a conditional 304), because counting those
     * turns one visit into two. Default: true.
     */
    readonly recordView?: boolean;
    readonly analytics?: { viewerKey: string; visitId: string };
  },
): Promise<ServedArtifact> {
  const record = options.recordView !== false;
  if (request.kind === 'share') {
    const id = await deps.store.resolveShare(request.token);
    if (!id) throw notFound('Unknown or revoked share link');
    const artifact = await loadForServing(deps, id);
    if (artifact.meta.shareToken !== request.token) throw notFound('Unknown or revoked share link');
    const access = (await deps.access?.get(artifact.id))?.settings ?? DEFAULT_ACCESS;
    if (!accessFor({ owner: artifact.owner, validLink: true, identity: {}, settings: access }).view) throw forbidden('Open this artifact in the authenticated viewer');
    return served(deps, artifact, undefined, [], deps.analytics ? 'private, no-store' : 'private, max-age=60', 'share', record, options.analytics);
  }

  const claims = await verifyViewToken(deps, request.token);
  if (!claims || claims.id !== request.id || claims.exp < options.nowSeconds) {
    throw forbidden('This view link is not valid or has expired; reload the artifact page');
  }
  const artifact = await loadForServing(deps, request.id);
  if (claims.share) {
    const policy = await deps.access?.get(artifact.id);
    if (artifact.meta.shareToken !== claims.share.token || await deps.store.resolveShare(claims.share.token) !== artifact.id || (policy?.rev ?? null) !== claims.share.accessRev) throw forbidden('This share link or its permissions changed; reload the viewer');
  }
  return served(deps, artifact, request.version, options.frameAncestors, 'private, no-store', claims.share ? 'share' : 'staff', record, claims.share ? { viewerKey: claims.share.viewerKey ?? options.analytics?.viewerKey ?? '', visitId: claims.share.visitId ?? options.analytics?.visitId ?? '' } : undefined);
}

/**
 * What a serve actually needs: the metadata plus the ability to resolve one version's body.
 *
 * Serving is a projection, not an aggregate mutation. Rebuilding the whole `Artifact` (`load`) reads
 * every version body, so a page with twenty versions cost twenty fetches per view; a serve wants the
 * metadata and exactly the version it renders. Writes still go through `load`, because a mutation
 * needs the aggregate it is changing.
 */
interface ServingArtifact {
  readonly id: ArtifactId;
  readonly owner: string;
  readonly version: number;
  readonly meta: ArtifactMeta;
  htmlAt(version?: number): Promise<string>;
}

/** Metadata first, then only the requested version's body — lazily, at render time. */
async function loadForServing(deps: Deps, id: string): Promise<ServingArtifact> {
  const parsed = asArtifactId(id);
  const meta = await getArtifactMeta(deps, parsed);
  return {
    id: meta.id,
    owner: meta.owner,
    version: meta.version,
    meta,
    async htmlAt(requestedVersion?: number): Promise<string> {
      const version = requestedVersion ?? meta.version;
      if (!meta.versions.some((entry) => entry.version === version)) throw notFound('No such artifact version', { id, version });
      const html = await deps.bodies.get(bodyKey(parsed, version));
      if (html === null) throw notFound('Artifact body is missing', { id, version });
      return html;
    },
  };
}

async function served(
  deps: Deps,
  artifact: ServingArtifact,
  version: number | undefined,
  frameAncestors: readonly string[],
  cacheControl: string,
  channel: 'share' | 'staff',
  record: boolean,
  analytics?: { viewerKey: string; visitId: string },
): Promise<ServedArtifact> {
  // Resolve the body first: an unknown `?v=` is a 404, not a view of something that was never served.
  const html = await artifact.htmlAt(version);
  const servedVersion = version ?? artifact.version;
  if (record && channel === 'share' && analytics?.viewerKey && analytics.visitId && deps.analytics) {
    try { await deps.analytics.recordView({ artifactId: artifact.id, version: servedVersion, at: deps.runtime.now().toISOString(), ...analytics }); }
    catch { /* Metrics must never prevent an authorized artifact from opening. */ }
  }
  if (record) await recordView(deps, artifact.meta.id, servedVersion, channel);
  return {
    html,
    csp: artifactCsp({
      limits: limitsOf(deps),
      frameAncestors,
      ...(artifact.meta.capabilities?.assets !== undefined ? { assetsSelf: true } : {}),
    }),
    cacheControl,
    frameAncestors,
    declaresCapabilities: Object.keys(artifact.meta.capabilities ?? {}).length > 0,
  };
}

/**
 * One event per served page. It carries the artifact, the version actually rendered and the channel;
 * it cannot carry an IP, a user agent, a referrer or the page itself, because none of those are
 * reachable from here. A failed publish never fails the page: analytics is a side channel.
 */
async function recordView(deps: Deps, id: ArtifactMeta['id'], version: number, channel: 'share' | 'staff'): Promise<void> {
  try {
    await deps.runtime.events.publish([{ type: 'artifact.viewed', id, version, channel }]);
  } catch {
    // Swallowed on purpose — see above.
  }
}

export async function verifyViewToken(deps: Deps, token: string | null): Promise<ViewTokenClaims | null> {
  if (!token) return null;
  // The payload itself contains dots (`v1.<id>.<exp>`), so the signature is the last segment.
  const cut = token.lastIndexOf('.');
  if (cut <= 0) return null;
  const payload = token.slice(0, cut);
  const signature = token.slice(cut + 1);
  if (!payload || !signature) return null;
  const ok = await deps.runtime.signer.verify(payload, signature);
  if (!ok) return null;
  const [version, id, exp, encoded, extra] = payload.split('.');
  // The version prefix is part of what is signed and is matched exactly: a token minted for another
  // purpose (`blob1.<id>.<exp>`) must never parse as a view token for the same artifact.
  if (!id || !exp || !/^\d{1,12}$/.test(exp) || extra) return null;
  if (version === 'v1' && !encoded) return { id, exp: Number(exp) };
  if (version !== 'v2' || !encoded) return null;
  try {
    const share = JSON.parse(decodeBase64Url(encoded));
    if (typeof share.token !== 'string' || !(share.accessRev === null || Number.isInteger(share.accessRev))) return null;
    if (share.viewerKey !== undefined && (typeof share.viewerKey !== 'string' || share.viewerKey.length > 200)) return null;
    if (share.visitId !== undefined && (typeof share.visitId !== 'string' || share.visitId.length > 128)) return null;
    return { id, exp: Number(exp), share };
  } catch { return null; }
}

/* ── shared helpers ─────────────────────────────────────────────────────── */

async function load(deps: Deps, id: string): Promise<Artifact> {
  const parsed = asArtifactId(id);
  const meta = await getArtifactMeta(deps, parsed);
  const bodies: Record<number, string> = {};
  for (const entry of meta.versions) {
    const html = await deps.bodies.get(bodyKey(parsed, entry.version));
    if (html === null) throw notFound('Artifact body is missing', { id, version: entry.version });
    bodies[entry.version] = html;
  }
  return Artifact.rehydrate({
    ...meta,
    versions: meta.versions.map((v) => ({ ...v, html: bodies[v.version] ?? '' })),
  });
}

/** Use an operation-owned atomic bundle when supported; preserve the legacy adapter protocol. */
async function persistWithBodies(
  deps: Deps,
  meta: ArtifactMeta,
  bodies: readonly { readonly key: string; readonly html: string }[],
  options: { readonly expectVersion: number | null; readonly expectShareToken?: string | null },
  events: readonly ArtifactEvent[],
): Promise<void> {
  await commitMutation(deps.store, deps.runtime.events, events, async (batch) => {
    const writeOptions = { ...options, ...batch };
    if (deps.store.putWithBodies) {
      await deps.store.putWithBodies(meta, bodies, writeOptions);
      return;
    }
    // Bodies first: an orphan can be cleaned up, while metadata pointing at no body is unreadable.
    for (const body of bodies) await deps.bodies.put(body.key, body.html);
    await deps.store.put(meta, writeOptions);
  });
}

/**
 * Read–modify–write around a domain method, with the two guarantees the store can offer:
 * an atomic conditional write where the backend has one, and an in-process lock where it does not.
 */
async function mutate<T>(
  deps: Deps,
  id: string,
  fn: (artifact: Artifact) => Promise<T>,
): Promise<T> {
  const run = async (): Promise<T> => {
    const artifact = await load(deps, id);
    const before = artifact.version;
    const expectShareToken = artifact.meta.shareToken;
    const result = await fn(artifact);
    const events = artifact.pullEvents();
    if (artifact.version !== before) {
      // Keep this operation's body attached to its metadata until the conditional commit.
      const bodies = artifact.bodies().filter((body) => body.key === bodyKey(artifact.id, artifact.version));
      await persistWithBodies(deps, artifact.snapshot(), bodies, { expectVersion: before, expectShareToken }, events);
    } else if (events.length && result && typeof result === 'object' && 'meta' in (result as Record<string, unknown>)) {
      await persistWithBodies(deps, artifact.snapshot(), [], { expectVersion: before, expectShareToken }, events);
    } else {
      await deps.runtime.events.publish(events);
    }
    return result;
  };

  const parsed = asArtifactId(id);
  if (deps.store.capabilities.atomicConditionalWrite || !deps.runtime.lock) return run();
  return deps.runtime.lock(parsed, run);
}

export function toCode(error: unknown): DomainErrorCode | 'internal' {
  if (error instanceof DomainError) return error.code;
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? (code as DomainErrorCode) : 'internal';
}

export { conflict, forbidden, notFound, invalid };
