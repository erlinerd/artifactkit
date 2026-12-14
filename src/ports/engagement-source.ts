/**
 * The other direction of a message: what the provider tells us after the mail left.
 *
 * `MessageSender` hands a transaction to a provider and forgets it. That is the right shape for sending
 * — copy and legal furniture stay with the provider — but it leaves the kit blind to what happened next.
 * Whether the mail was opened, whether the link in it was clicked: only the provider knows, and the only
 * way to hear it is a delivery *to us*.
 *
 * So this port is deliberately not "a webhook handler". It is a **source of engagement facts**, and the
 * rules it imposes are the ones that keep an inbound endpoint honest:
 *
 *   1. **Verification is the adapter's job, before parsing.** A signature covers exact bytes, so `read`
 *      receives the raw body and decides whether it may be believed before it looks inside. An adapter
 *      that cannot verify its provider must say so rather than accept strangers' POSTs.
 *   2. **One shape, whatever the provider calls it.** The application layer records `{kind, email, at}`;
 *      it never learns `email.opened` versus `opened` versus `MESSAGE_OPEN`.
 *   3. **Null is a normal answer.** Providers deliver more than engagement — bounces, unsubscribes,
 *      deliveries, their own test pings. Those are acknowledged and dropped, not errors, and not our
 *      `EngagementEvent`.
 */

import type { EngagementKind } from '../domain/invite.ts';

export interface EngagementEvent {
  readonly kind: EngagementKind;
  /** The mailbox the provider reports. Lower-cased and validated by the adapter. */
  readonly email: string;
  /** When the provider says it happened, ISO. Providers get this wrong; unusable values are refused. */
  readonly at: string;
  /** Provider name, for the record and for logs. */
  readonly provider: string;
  /** Provider-side identifiers worth keeping for an argument with the provider (run id, message id). */
  readonly reference?: Readonly<Record<string, string>>;
}

export interface EngagementDelivery {
  readonly url: URL;
  readonly headers: Headers;
  /** The body exactly as it arrived. A signature is over these bytes, so adapters parse after verifying. */
  readonly rawBody: string;
}

export interface EngagementSource {
  readonly provider: string;
  /** Verify and normalise. Throws `forbidden` when the delivery cannot be trusted; null when it is not ours. */
  read(delivery: EngagementDelivery): EngagementEvent | null | Promise<EngagementEvent | null>;
}
