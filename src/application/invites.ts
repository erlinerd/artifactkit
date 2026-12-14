/**
 * Invites and the evidence that follows them (ADR 0009).
 *
 * The kit already sends the mail and already allows the read; what these use cases add is the record
 * that connects the two. Four small operations, one rule between them: **the credential is hashed with
 * the runtime signer, never stored raw**, so the digest that ties a read to an invite is useless to
 * anyone who only has the database.
 *
 * Ownership is checked where it matters — writing an invite is an owner action, and so is reading the
 * list. A read is not: whoever presents a valid credential is the reader, and that is exactly what the
 * digest lookup is for.
 */

import { hasOpenLink } from './verification.ts';
import { readAccess } from '../domain/access.ts';
import { forbidden, invalid, notFound } from '../domain/errors.ts';
import { asInstant, asRole, isViewSource, normalizeEmail, type InviteRecord } from '../domain/invite.ts';
import type { EngagementEvent } from '../ports/engagement-source.ts';
import { mintViewToken, type Deps } from './artifacts.ts';

const requireStore = (deps: Deps) => {
  const store = deps.invites;
  if (!store) throw forbidden('This deployment does not record invites');
  return store;
};

/** One credential, one digest. Keyed by the runtime signer so a leaked database cannot confirm a guess. */
const digestOf = (deps: Deps, token: string): Promise<string> => deps.runtime.signer.sign(token);

export interface RecordInviteInput {
  readonly id: string;
  readonly owner: string;
  readonly email: unknown;
  readonly role: unknown;
  /** The plaintext credential that goes into the mail. Never stored. */
  readonly token: string;
  readonly expiresAt?: string | null;
}

/**
 * Record that a credential was mailed to this address.
 *
 * `null` means the same link was sent before, which is not an error: a retry or a person pressing the
 * button twice is the same invite. The caller's job is to send the mail either way — what changes is
 * only whether this is news to us.
 */
export async function recordInvite(deps: Deps, input: RecordInviteInput): Promise<InviteRecord | null> {
  const store = requireStore(deps);
  const meta = await deps.store.get(input.id as never);
  if (!meta) throw notFound('No such artifact');
  if (meta.owner !== input.owner) throw invalid('Only the owner may invite a reader');
  if (!input.token) throw invalid('An invite needs the credential that is being sent');

  return store.record({
    artifactId: meta.id,
    email: normalizeEmail(input.email),
    role: asRole(input.role),
    tokenHash: await digestOf(deps, input.token),
    expiresAt: input.expiresAt ? asInstant(input.expiresAt, 'expiresAt') : null,
  });
}

export interface RecordViewInput {
  readonly id: string;
  /** The credential the request presented, or null for a caller with none (the owner). */
  readonly token?: string | null;
  readonly source: unknown;
  readonly version?: number | null;
  readonly userAgent?: string | null;
}

/**
 * Attach a read. Deliberately unauthenticated by caller: the credential *is* the authentication, and a
 * read with none is recorded as `staff` rather than refused — the page was served either way, and a
 * ledger that can break a page is worse than a ledger with a gap.
 */
export async function recordView(deps: Deps, input: RecordViewInput): Promise<void> {
  const store = deps.invites;
  // No store, no record: a deployment may serve pages without wanting a ledger.
  if (!store) return;
  if (!isViewSource(input.source)) throw invalid('A view is a link, a code or staff');
  await store.recordView({
    artifactId: input.id,
    tokenHash: input.token ? await digestOf(deps, input.token) : null,
    source: input.source,
    version: input.version ?? null,
    userAgent: input.userAgent ? input.userAgent.slice(0, 300) : null,
  });
}

/**
 * Attach a provider event. Returns false when no invite matches — an open for a mail we did not send,
 * which is a fact about the world and not a failure of ours.
 */
export async function applyEngagement(deps: Deps, event: EngagementEvent): Promise<boolean> {
  const store = deps.invites;
  if (!store) return false;
  return store.markEngagement({
    email: normalizeEmail(event.email),
    artifactId: null,
    kind: event.kind,
    at: asInstant(event.at, 'at'),
  });
}

/** The owner's view of who was written to, newest first. */
export async function listInvites(
  deps: Deps,
  input: { readonly id: string; readonly owner: string; readonly email?: string; readonly limit?: number },
): Promise<InviteRecord[]> {
  const store = requireStore(deps);
  const meta = await deps.store.get(input.id as never);
  if (!meta) throw notFound('No such artifact');
  if (meta.owner !== input.owner) throw forbidden('Only the owner may see who was invited');
  const limit = Math.min(Math.max(input.limit ?? 50, 1), 200);
  return store.list(meta.id, {
    ...(input.email ? { email: normalizeEmail(input.email) } : {}),
    limit,
  });
}

const DEFAULT_INVITE_TTL_SECONDS = 24 * 60 * 60;

export interface SendInviteInput {
  readonly id: string;
  readonly owner: string;
  readonly email: unknown;
  readonly role?: unknown;
  /** Provider flow that renders the mail. The host names it; the port knows nothing about email. */
  readonly transaction: string;
  readonly artifactTitle?: string;
  readonly artifactUrl?: string;
  /** The sharer's own words, if the flow accepts them. */
  readonly message?: string;
  /** How the recipient should see the person who sent it, if the flow accepts it. */
  readonly sharerName?: string;
  readonly ttlSeconds?: number;
}

export interface InviteDelivery {
  readonly inviteId: string | null;
  readonly delivery: 'sent' | 'skipped';
  readonly reason?: string;
  readonly expiresAt: string;
}

/**
 * Invite one person: mint a credential, record the invite, send the mail.
 *
 * The order is deliberate. The grant is checked first, so an invite never widens access — it only
 * reaches an address the artifact already admits. The record comes before the send, so a mail that goes
 * out is never one we have no row for; if the send fails, the invite exists and the caller can send
 * again (a fresh link) without inventing a second person.
 *
 * Twenty-four hours is the default because a link in a mailbox is a bearer token; a host that wants a
 * standing link passes a longer TTL, and the clamp keeps either from being absurd.
 */
export async function sendInvite(deps: Deps, input: SendInviteInput): Promise<InviteDelivery> {
  const meta = await deps.store.get(input.id as never);
  if (!meta) throw notFound('No such artifact');
  if (meta.owner !== input.owner) throw invalid('Only the owner may invite a reader');
  const email = normalizeEmail(input.email);

  const settings = (await deps.access?.get(meta.id))?.settings;
  const grant = settings ? readAccess(settings).grants.find((entry) => entry.email === email) : undefined;
  if (!grant && !await hasOpenLink(deps, meta, settings)) throw forbidden('That address has no access to this artifact; grant it first');
  if (!deps.sender) throw forbidden('This deployment cannot send invitations');

  const ttlSeconds = Math.min(Math.max(input.ttlSeconds ?? DEFAULT_INVITE_TTL_SECONDS, 60 * 60), 30 * 24 * 60 * 60);
  const expiresAt = asInstant(Date.now() + ttlSeconds * 1000, 'expiresAt');
  // The same claims the access page mints after a code, so one credential shape serves both routes.
  const token = await mintViewToken(deps, { id: meta.id, exp: Math.floor(Date.parse(expiresAt) / 1000) });
  const role = input.role === undefined ? (grant?.role ?? 'viewer') : asRole(input.role);

  const recorded = await recordInvite(deps, { id: meta.id, owner: input.owner, email, role, token, expiresAt });

  const result = await deps.sender.send({
    transaction: input.transaction,
    to: email,
    // Derived from the artifact and the credential, never a timestamp: two presses of one button are
    // one mail.
    idempotencyKey: `invite:${meta.id}:${recorded?.inviteId ?? email}`,
    data: {
      artifactTitle: input.artifactTitle ?? meta.title,
      artifactUrl: input.artifactUrl ?? `/v/${meta.id}?t=${encodeURIComponent(token)}`,
      role,
      expiresAt,
      ...(input.message ? { message: input.message } : {}),
      ...(input.sharerName ? { sharerName: input.sharerName } : {}),
    },
  });

  return result.status === 'sent'
    ? { inviteId: recorded?.inviteId ?? null, delivery: 'sent', expiresAt }
    : { inviteId: recorded?.inviteId ?? null, delivery: 'skipped', reason: result.reason, expiresAt };
}
