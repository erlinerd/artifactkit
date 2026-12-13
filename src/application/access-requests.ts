/**
 * Asking for access, and answering.
 *
 * The shape of this flow is the answer to "what does request-access actually do" (ADR 0008, open
 * question 2): the visitor records a request, the owner is told once, and approval is the only thing
 * that can create a grant. Nothing here trusts the visitor for anything beyond the address they typed —
 * that address is not verified at this point, which is why approval is still a human decision and a
 * grant is still limited to what the owner picked.
 *
 * Notification is best-effort by design: a request that could not be emailed is still a request the
 * owner will see in the list, so a provider outage cannot make the feature look like it did nothing.
 */

import { invalid, notFound } from '../domain/errors.ts';
import { ACCESS_ROLES, type AccessRole, readAccess, withEmailGrant } from '../domain/access.ts';
import type { MessageSender } from '../ports/index.ts';
import type { Deps } from './artifacts.ts';

export interface RequestAccessInput {
  id: string;
  email: string;
  name?: string;
  note?: string;
  /** Owner address to notify. The host knows who that is; the port does not. */
  notify: string;
  transaction: string;
  artifactTitle?: string;
  artifactUrl?: string;
  reviewUrl?: string;
}

export interface RequestAccessResult {
  readonly status: 'pending';
  readonly notified: 'sent' | 'skipped';
  readonly reason?: string;
}

export async function requestAccess(
  deps: Deps,
  input: RequestAccessInput,
  sender?: MessageSender,
): Promise<RequestAccessResult> {
  if (!deps.requests) throw invalid('This deployment does not take access requests');
  const meta = await deps.store.get(input.id as never);
  if (!meta) throw notFound('No such artifact');

  const email = input.email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw invalid('That is not an email address');

  // Already invited? Then there is nothing to ask for, and saying so tells the visitor to use the
  // code route instead of waiting on a human.
  const stored = deps.access ? await deps.access.get(meta.id) : null;
  const granted = stored ? readAccess(stored.settings).grants.some((grant) => grant.email === email) : false;
  if (granted) throw invalid('That address already has access');

  const now = deps.runtime.now().toISOString();
  await deps.requests.put({
    artifactId: meta.id,
    email,
    ...(input.name ? { name: input.name } : {}),
    ...(input.note ? { note: input.note } : {}),
    status: 'pending',
    requestedAt: now,
  });

  if (!sender) return { status: 'pending', notified: 'skipped', reason: 'no-sender' };
  const result = await sender.send({
    transaction: input.transaction,
    to: input.notify.trim().toLowerCase(),
    // One notification per ask; a re-ask re-uses the key so a retry cannot page twice.
    idempotencyKey: `access-request:${meta.id}:${email}:${now.slice(0, 16)}`,
    data: {
      requesterEmail: email,
      ...(input.name ? { requesterName: input.name } : {}),
      artifactTitle: input.artifactTitle ?? meta.title,
      artifactUrl: input.artifactUrl ?? '',
      ...(input.reviewUrl ? { reviewUrl: input.reviewUrl } : {}),
    },
  });
  return result.status === 'sent'
    ? { status: 'pending', notified: 'sent' }
    : { status: 'pending', notified: 'skipped', reason: result.reason };
}

export interface ApproveInput {
  id: string;
  owner: string;
  email: string;
  role: AccessRole;
  /** Told to the requester. Absent means approve quietly. */
  transaction?: string;
  grantedBy?: string;
  artifactTitle?: string;
  artifactUrl?: string;
}

/**
 * Approve a request: add the grant, mark the row, tell the person.
 *
 * The grant is written through `AccessSettings` — the same document the API writes — so an approval
 * cannot create a permission that a later read would not find. If the settings revision moved while
 * the owner was deciding, this retries once against the fresh revision rather than failing after
 * the money has changed hands.
 */
export async function approveAccessRequest(
  deps: Deps,
  input: ApproveInput,
  sender?: MessageSender,
): Promise<{ approved: true; role: AccessRole; notified: 'sent' | 'skipped'; reason?: string }> {
  if (!deps.requests) throw invalid('This deployment does not take access requests');
  if (!deps.access) throw invalid('This deployment has no access settings store');
  const meta = await deps.store.get(input.id as never);
  if (!meta) throw notFound('No such artifact');
  if (meta.owner !== input.owner) throw invalid('Only the owner may approve access');
  if (!ACCESS_ROLES.includes(input.role)) throw invalid('Choose viewer, commenter, contributor or editor');

  const email = input.email.trim().toLowerCase();
  const pending = await deps.requests.get(meta.id, email);
  if (!pending) throw notFound('No request from that address');

  let written = false;
  for (let attempt = 0; attempt < 2 && !written; attempt += 1) {
    const current = await deps.access.get(meta.id);
    const settings = withEmailGrant({
      settings: current?.settings ?? null,
      hasShareLink: Boolean(meta.shareToken),
      email,
      role: input.role,
    });
    written = await deps.access.put(meta.id, settings, current ? current.rev : null);
  }
  if (!written) throw invalid('Access settings kept changing; try again');

  await deps.requests.put({ ...pending, status: 'approved', decidedAt: deps.runtime.now().toISOString(), decidedBy: input.owner });

  if (!sender || !input.transaction) return { approved: true, role: input.role, notified: 'skipped', reason: 'no-sender' };
  const result = await sender.send({
    transaction: input.transaction,
    to: email,
    idempotencyKey: `access-granted:${meta.id}:${email}:${input.role}`,
    data: {
      artifactTitle: input.artifactTitle ?? meta.title,
      artifactUrl: input.artifactUrl ?? '',
      role: input.role,
      ...(input.grantedBy ? { grantedBy: input.grantedBy } : {}),
    },
  });
  return result.status === 'sent'
    ? { approved: true, role: input.role, notified: 'sent' }
    : { approved: true, role: input.role, notified: 'skipped', reason: result.reason };
}

export async function denyAccessRequest(
  deps: Deps,
  input: { id: string; owner: string; email: string },
): Promise<{ denied: true }> {
  if (!deps.requests) throw invalid('This deployment does not take access requests');
  const meta = await deps.store.get(input.id as never);
  if (!meta) throw notFound('No such artifact');
  if (meta.owner !== input.owner) throw invalid('Only the owner may decide access');
  const email = input.email.trim().toLowerCase();
  const pending = await deps.requests.get(meta.id, email);
  if (!pending) throw notFound('No request from that address');
  await deps.requests.put({ ...pending, status: 'denied', decidedAt: deps.runtime.now().toISOString(), decidedBy: input.owner });
  return { denied: true };
}
