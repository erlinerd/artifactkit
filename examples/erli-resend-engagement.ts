/**
 * Resend's side of invite engagement (ADR 0009), the `examples/` counterpart of the official
 * `brew-engagement` adapter. Resend delivers opens and clicks as svix-signed webhooks, so
 * verification is the svix scheme: HMAC-SHA256 over `{id}.{timestamp}.{body}` with the base64
 * part of a `whsec_...` signing secret, compared against the `v1,...` signatures header.
 *
 * Only `email.opened` and `email.clicked` change an invite; every other Resend event type is
 * acknowledged and dropped (null), so the provider never retries it.
 *
 * Configure with the signing key Resend returns when you register the endpoint:
 *   POST https://api.resend.com/webhooks { url, events: ["email.opened", "email.clicked"] }
 *   -> { signing_key: "whsec_..." }  ->  `wrangler secret put RESEND_WEBHOOK_SECRET`
 */

import { asInstant, normalizeEmail } from '../src/domain/invite.ts';
import { forbidden } from '../src/domain/errors.ts';
import type { EngagementEvent, EngagementSource } from '../src/ports/engagement-source.ts';

const SVIX_TOLERANCE_SECONDS = 300;

const KINDS: Record<string, 'opened' | 'clicked'> = {
  'email.opened': 'opened',
  'email.clicked': 'clicked',
};

export interface ResendEngagementSourceOptions {
  /** The `whsec_...` signing key from Resend's webhook registration. */
  readonly signingSecret: string;
  readonly provider?: string;
  readonly fetch?: typeof fetch;
}

const base64Decode = (value: string): Uint8Array => Uint8Array.from(atob(value), (c) => c.charCodeAt(0));

async function hmacBase64(keyBytes: Uint8Array, content: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', keyBytes as unknown as ArrayBuffer, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(content));
  return btoa(String.fromCharCode(...new Uint8Array(signature)));
}

const timingSafeEqual = (given: string, expected: string): boolean => {
  if (given.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i += 1) diff |= given.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
};

export function createResendEngagementSource(options: ResendEngagementSourceOptions): EngagementSource {
  const provider = options.provider ?? 'resend';
  const keyBytes = base64Decode(options.signingSecret.replace(/^whsec_/, ''));

  return {
    provider,

    async read({ headers, rawBody }) {
      const id = headers.get('svix-id');
      const timestamp = headers.get('svix-timestamp');
      const signatureHeader = headers.get('svix-signature');
      if (!id || !timestamp || !signatureHeader) throw forbidden('That delivery is missing svix signature headers');

      const age = Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp));
      if (!Number.isFinite(age) || age > SVIX_TOLERANCE_SECONDS) throw forbidden('That delivery is outside the signature clock tolerance');

      const expected = await hmacBase64(keyBytes, `${id}.${timestamp}.${rawBody}`);
      const given = signatureHeader
        .split(' ')
        .map((entry) => entry.replace(/^v1,/, '').trim())
        .filter(Boolean);
      if (!given.some((candidate) => timingSafeEqual(candidate, expected))) {
        throw forbidden('That delivery is not signed by the provider');
      }

      let body: Record<string, unknown>;
      try {
        body = JSON.parse(rawBody) as Record<string, unknown>;
      } catch {
        return null;
      }

      const kind = KINDS[String(body.type ?? '').toLowerCase()];
      if (!kind) return null;

      const data = (body.data ?? {}) as Record<string, unknown>;
      let email: string;
      try {
        email = normalizeEmail(data.email);
      } catch {
        return null;
      }

      const reference = typeof data.email_id === 'string' ? data.email_id : typeof data.message_id === 'string' ? data.message_id : undefined;
      return {
        kind,
        email,
        at: asInstant(body.created_at ?? data.created_at, 'created_at'),
        provider,
        ...(reference ? { reference: { runOrMessage: reference } } : {}),
      };
    },
  };
}
