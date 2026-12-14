/**
 * Where an invite lives, and how its two kinds of evidence are attached.
 *
 * Three rules the port exists to make unavoidable:
 *
 *   1. **Recording is idempotent by credential.** Re-sending the same link (a retry, a person pressing
 *      the button twice, a queue redelivery) is the same invite, not a second one: `record` answers
 *      `null` when this digest is already known. Two rows for one link would double-count every read.
 *   2. **A read is attributed from the credential, not from a cookie.** The serving path has the token
 *      and nothing else; looking the digest up is what turns an anonymous fetch into "the person we
 *      wrote to". A read with no credential — the owner looking at their own page — records `staff`
 *      and names nobody.
 *   3. **The first of each event wins.** A provider retries, a person opens the same mail four times;
 *      the interesting moment is the first one. Implementations set `openedAt`/`clickedAt` only when
 *      they are null, so an out-of-order retry cannot move history later.
 *
 * Nothing here stores or returns the token itself — only the digest the signer produced.
 */

import type { EngagementKind, InviteRecord, ViewSource } from '../domain/invite.ts';

export interface RecordInviteInput {
  readonly artifactId: string;
  readonly email: string;
  readonly role: InviteRecord['role'];
  /** Keyed digest of the mailed credential, already normalised by the caller. */
  readonly tokenHash: string;
  readonly expiresAt: string | null;
  readonly sentAt?: string;
}

export interface RecordViewInput {
  readonly artifactId: string;
  /** Digest of the credential the read presented, or null for a read with none (the owner's own view). */
  readonly tokenHash: string | null;
  readonly source: ViewSource;
  readonly version?: number | null;
  /** Truncated by the caller; kept for "was this a phone, and did it render", not for identity. */
  readonly userAgent?: string | null;
  readonly at?: string;
}

export interface MarkEngagementInput {
  /**
   * The address the provider says received or opened the message. A provider knows the mailbox, not our
   * credential, so this is what an event has to be matched on.
   */
  readonly email: string;
  /** Narrows the match when a host invites the same person to several artifacts at once. */
  readonly artifactId?: string | null;
  readonly kind: EngagementKind;
  readonly at: string;
}

export interface InviteStore {
  /** Record an invite. Null means this credential is already recorded — the same link, sent again. */
  record(input: RecordInviteInput): Promise<InviteRecord | null>;
  /** The invite a credential belongs to, or null when the digest is unknown. */
  byTokenHash(tokenHash: string): Promise<InviteRecord | null>;
  /** Newest first. `email` narrows it to one person's history across an artifact. */
  list(artifactId: string, options?: { readonly email?: string; readonly limit?: number }): Promise<InviteRecord[]>;
  /** Attach a read: the view log, and the invite's counter, in whatever way the store does writes. */
  recordView(input: RecordViewInput): Promise<void>;
  /** Attach a provider event. True when a matching invite was found — false is a fact, not an error. */
  markEngagement(input: MarkEngagementInput): Promise<boolean>;
}
