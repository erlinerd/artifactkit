/**
 * An invite: one person invited to one artifact, and what happened to it.
 *
 * The kit already knows who may read a page (grants, ADR 0006) and already sends the mail that says so
 * (`MessageSender`). What it did not keep was the *offer itself*: that this address was written to, at
 * this moment, with a credential that is now in someone's inbox. Without that row there is nothing to
 * attribute a read to, and nothing to attach the provider's "opened"/"clicked" events to.
 *
 * Two rules shape the shape:
 *
 *   1. **The credential is not stored.** A mailed link is a bearer token: whoever holds it can read the
 *      page. The store keeps a keyed digest of it instead, computed with the runtime signer, exactly as
 *      a verification code is kept (see `ports/verification-store.ts`). Rows are therefore safe to list,
 *      export and back up, and a leaked row cannot be replayed as a link.
 *   2. **A read and an open are different facts.** `opened` means the mail provider says the message was
 *      read; a `view` means the page was actually fetched. A person can open a mail and never click, so
 *      an invite carries both, side by side, and neither is inferred from the other.
 */

import { ACCESS_ROLES, type AccessRole } from './access.ts';
import { invalid } from './errors.ts';

/** How a page came to be read. `link` and `code` are the person's own credential; `staff` is the owner. */
export const VIEW_SOURCES = ['link', 'code', 'staff'] as const;
export type ViewSource = (typeof VIEW_SOURCES)[number];

/** What a mail provider can tell us about a message after we handed it over. */
export const ENGAGEMENT_KINDS = ['opened', 'clicked'] as const;
export type EngagementKind = (typeof ENGAGEMENT_KINDS)[number];

export interface InviteRecord {
  readonly inviteId: string;
  readonly artifactId: string;
  readonly email: string;
  readonly role: AccessRole;
  /** Keyed digest of the mailed credential. Never the credential. */
  readonly tokenHash: string;
  readonly sentAt: string;
  /** Null means the link does not expire, which a host may choose for a standing share. */
  readonly expiresAt: string | null;
  readonly openedAt: string | null;
  readonly clickedAt: string | null;
  /** Reads attributed to this invite. A count, not a list: the rows live in the host's view log. */
  readonly viewCount: number;
  readonly lastViewAt: string | null;
}

const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * One address, one key. Two spellings of the same mailbox must not become two invites — otherwise the
 * open from one and the read from the other are two half-stories that never meet.
 */
export function normalizeEmail(value: unknown): string {
  if (typeof value !== 'string') throw invalid('An email address is required');
  const email = value.trim().toLowerCase();
  if (email.length === 0 || email.length > 254 || !EMAIL_SHAPE.test(email)) throw invalid('That is not an email address');
  return email;
}

export function asRole(value: unknown): AccessRole {
  const role = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!ACCESS_ROLES.includes(role as AccessRole)) throw invalid('Choose viewer, commenter, contributor or editor');
  return role as AccessRole;
}

export function isEngagementKind(value: unknown): value is EngagementKind {
  return typeof value === 'string' && (ENGAGEMENT_KINDS as readonly string[]).includes(value);
}

export function isViewSource(value: unknown): value is ViewSource {
  return typeof value === 'string' && (VIEW_SOURCES as readonly string[]).includes(value);
}

/**
 * Providers disagree about time: seconds, milliseconds, a string, absent. One normaliser, and an
 * unusable value is refused rather than replaced with "now" — a wrong timestamp on an open is worse
 * than a missing event, because it looks like evidence.
 */
export function asInstant(value: unknown, field: string): string {
  const parsed =
    typeof value === 'number' ? new Date(value < 1e12 ? value * 1000 : value) : new Date(String(value ?? ''));
  if (Number.isNaN(parsed.getTime())) throw invalid(`${field} is not a timestamp`);
  return parsed.toISOString();
}
