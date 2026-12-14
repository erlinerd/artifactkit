/**
 * Brew's side of engagement: subscribe to its events, and believe them when they arrive.
 *
 * Two halves of one integration, kept together because they share a secret's lifecycle:
 *
 *   `createBrewWebhookClient` — register the endpoint Brew should call, list what is registered, remove
 *                               it. Subscription is an API call, not a dashboard step, so provisioning
 *                               is reproducible and a rotation is a two-call operation.
 *   `createBrewEngagementSource` — the endpoint's other end: verify the delivery, normalise it into an
 *                               `EngagementEvent`, ignore everything that is not engagement.
 *
 * Brew's event vocabulary is broader than ours (`email.sent`, `email.bounced`, ...). Only opens and
 * clicks change an invite, and everything else is acknowledged so Brew does not retry it.
 *
 * Verification is WebCrypto, not `node:crypto`: the kit runs on Workers as well as Node.
 */

import { asInstant, normalizeEmail } from '../../domain/invite.ts';
import { forbidden } from '../../domain/errors.ts';
import type { EngagementEvent, EngagementSource } from '../../ports/engagement-source.ts';

const DEFAULT_BASE = 'https://brew.new/api';

/** The events an invite can actually use. Subscribed explicitly rather than "everything". */
export const BREW_ENGAGEMENT_EVENTS = ['email.sent', 'email.delivered', 'email.bounced', 'email.opened', 'email.clicked'] as const;

export interface BrewWebhook {
  readonly id: string;
  readonly endpoint: string;
  readonly events: readonly string[];
  /** Present on creation only, in Brew's own response. Store it; verification needs it. */
  readonly signingSecret?: string;
}

export interface BrewWebhookClientOptions {
  readonly apiKey: string;
  readonly brandId?: string;
  readonly baseUrl?: string;
  readonly fetch?: typeof fetch;
}

export interface BrewWebhookClient {
  /** Register (or return) the endpoint for these events. Brew answers with the signing secret once. */
  subscribe(input: { readonly endpoint: string; readonly events?: readonly string[]; readonly description?: string }): Promise<BrewWebhook>;
  list(): Promise<BrewWebhook[]>;
  remove(id: string): Promise<boolean>;
}

interface BrewWebhookBody {
  readonly id?: string;
  readonly webhookId?: string;
  readonly endpoint?: string;
  readonly url?: string;
  readonly events?: readonly string[];
  readonly signing_secret?: string;
  readonly signingSecret?: string;
  readonly data?: BrewWebhookBody;
  readonly webhooks?: readonly BrewWebhookBody[];
  readonly error?: { readonly code?: string; readonly message?: string };
}

const readWebhook = (body: BrewWebhookBody): BrewWebhook => {
  const source = body.data ?? body;
  const id = source.id ?? source.webhookId;
  const endpoint = source.endpoint ?? source.url;
  if (!id || !endpoint) throw new Error('brew webhook response is missing an id or an endpoint');
  const secret = source.signing_secret ?? source.signingSecret;
  return {
    id,
    endpoint,
    events: [...(source.events ?? [])],
    ...(secret ? { signingSecret: secret } : {}),
  };
};

export function createBrewWebhookClient(options: BrewWebhookClientOptions): BrewWebhookClient {
  const base = (options.baseUrl ?? DEFAULT_BASE).replace(/\/+$/, '');
  const doFetch = options.fetch ?? fetch;
  const headers = (): Record<string, string> => ({
    Authorization: `Bearer ${options.apiKey}`,
    'Content-Type': 'application/json',
    ...(options.brandId ? { 'X-Brand-Id': options.brandId } : {}),
  });

  return {
    async subscribe({ endpoint, events, description }) {
      const response = await doFetch(`${base}/v1/webhooks`, {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify({
          endpoint,
          events: [...(events ?? BREW_ENGAGEMENT_EVENTS)],
          ...(description ? { description } : {}),
        }),
      });
      const text = await response.text().catch(() => '');
      let body: BrewWebhookBody = {};
      try {
        body = text ? (JSON.parse(text) as BrewWebhookBody) : {};
      } catch {
        /* a non-JSON body is reported by the status check below */
      }
      if (!response.ok) {
        throw new Error(`brew webhook subscribe failed (${response.status}): ${body.error?.code ?? body.error?.message ?? text.slice(0, 200)}`);
      }
      return readWebhook(body);
    },

    async list() {
      const response = await doFetch(`${base}/v1/webhooks`, { headers: headers() });
      if (!response.ok) throw new Error(`brew webhook list failed (${response.status})`);
      const body = (await response.json()) as BrewWebhookBody;
      const rows = body.webhooks ?? (body.data ? [body.data] : []);
      return rows.map(readWebhook);
    },

    async remove(id) {
      const response = await doFetch(`${base}/v1/webhooks/${encodeURIComponent(id)}`, { method: 'DELETE', headers: headers() });
      // Already gone is the state we wanted.
      return response.ok || response.status === 404;
    },
  };
}

export interface BrewEngagementSourceOptions {
  /** The `signing_secret` Brew returned when the endpoint was registered. Preferred. */
  readonly signingSecret?: string;
  /**
   * Fallback for a host that cannot provision a second secret: a key already in the endpoint URL.
   * Weaker — a URL ends up in logs and proxies — so it is opt-in and documented as the lesser option.
   */
  readonly urlKey?: string;
  /** Defaults to `brew`. */
  readonly provider?: string;
}

const toHex = (bytes: ArrayBuffer): string =>
  Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');

/** Length-equal, content-blind comparison: a timing signal on a signature is a forgery oracle. */
const sameHex = (a: string, b: string): boolean => {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
};

const hexOfHmac = async (secret: string, body: string): Promise<string> => {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return toHex(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body)));
};

const session = (value: unknown): string => (typeof value === 'string' ? value : '');

export function createBrewEngagementSource(options: BrewEngagementSourceOptions): EngagementSource {
  const provider = options.provider ?? 'brew';
  const kinds: Record<string, 'opened' | 'clicked'> = { 'email.opened': 'opened', 'email.clicked': 'clicked' };

  return {
    provider,

    async read({ url, headers, rawBody }) {
      // 1. Believe the delivery, or refuse it. Nothing is parsed before this passes.
      if (options.signingSecret) {
        const given = (headers.get('x-brew-signature') ?? '').replace(/^sha256=/, '').trim().toLowerCase();
        const expected = await hexOfHmac(options.signingSecret, rawBody);
        if (!sameHex(given, expected)) throw forbidden('That delivery is not signed by the provider');
      } else if (options.urlKey) {
        if (url.searchParams.get('k') !== options.urlKey) throw forbidden('That delivery does not carry the endpoint key');
      } else {
        // No credential configured means no way to tell Brew from anyone else: refuse rather than guess.
        throw forbidden('This deployment has not configured provider verification');
      }

      let body: Record<string, unknown>;
      try {
        body = JSON.parse(rawBody) as Record<string, unknown>;
      } catch {
        return null;
      }

      const type = String(body.type ?? body.event ?? '').toLowerCase();
      const kind = kinds[type];
      if (!kind) return null;

      const data = (body.data ?? body.payload ?? body) as Record<string, unknown>;
      const recipients = Array.isArray(data.to) ? data.to : [];
      const rawEmail = data.email ?? data.recipient ?? recipients[0] ?? data.to;
      // A malformed address in a provider event is their bug; drop the event rather than throw, so a
      // retry storm cannot be turned into an outage by one bad payload.
      let email: string;
      try {
        email = normalizeEmail(rawEmail);
      } catch {
        return null;
      }

      const event: EngagementEvent = {
        kind,
        email,
        at: asInstant(body.created_at ?? data.created_at ?? data.timestamp, 'created_at'),
        provider,
        ...(session(data.run_id ?? data.runId ?? data.message_id ?? data.messageId)
          ? { reference: { runOrMessage: session(data.run_id ?? data.runId ?? data.message_id ?? data.messageId) } }
          : {}),
      };
      return event;
    },
  };
}
