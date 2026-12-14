/**
 * Resend MessageSender for the erli Worker deployment.
 *
 * The port is deliberately narrower than a mailer: the caller names a
 * transaction and passes data, and the provider owns the copy. Resend has
 * no stored templates on the HTTP API, so this adapter maps the data shape
 * to a small set of inline templates instead of hardcoding transaction
 * names: a verification code, an invite link, an access-request notice,
 * or a generic key/value fallback.
 */

import type { MessageSender, MessageSenderInput, MessageSendResult } from '../src/ports/message-sender.ts';

export interface ResendSenderOptions {
  readonly apiKey: string;
  readonly from: string;
  readonly brand?: string;
}

const escape = (value: string) =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function render(input: MessageSenderInput, brand: string): { subject: string; html: string } {
  const data = (input.data ?? {}) as Record<string, unknown>;
  const title = typeof data.artifactTitle === 'string' ? data.artifactTitle : '';
  const shell = (body: string) =>
    `<!doctype html><html><body style="font:15px/1.6 -apple-system,system-ui,sans-serif;max-width:34rem;margin:2rem auto;padding:0 1.5rem;color:#1a1a1a"><p style="color:#888;font-size:13px">${escape(brand)}</p>${body}</body></html>`;

  if (typeof data.code === 'string') {
    const minutes = typeof data.expiresInMinutes === 'string' ? data.expiresInMinutes : '10';
    return {
      subject: `${title ? `${title} · ` : ''}Your verification code: ${data.code}`,
      html: shell(
        `<h2>Your verification code</h2>` +
          `<p style="font-size:32px;letter-spacing:6px;font-weight:700">${escape(data.code)}</p>` +
          `<p>This code expires in ${escape(minutes)} minutes.` +
          (title ? ` Artifact: <strong>${escape(title)}</strong>.` : '') +
          `</p>`,
      ),
    };
  }

  const link =
    (typeof data.inviteUrl === 'string' && data.inviteUrl) ||
    (typeof data.accessUrl === 'string' && data.accessUrl) ||
    (typeof data.url === 'string' && data.url) ||
    '';
  if (link) {
    return {
      subject: `${title ? `${title} · ` : ''}You have been invited`,
      html: shell(
        `<h2>You have been invited</h2>` +
          (title ? `<p>Artifact: <strong>${escape(title)}</strong></p>` : '') +
          `<p><a href="${escape(link)}" style="display:inline-block;background:#1a1a1a;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none">Open the artifact</a></p>` +
          `<p style="color:#888;font-size:13px">Or paste this link: ${escape(link)}</p>`,
      ),
    };
  }

  const rows = Object.entries(data)
    .map(([key, value]) => `<tr><td style="padding:4px 12px 4px 0;color:#888">${escape(key)}</td><td style="padding:4px 0">${escape(String(value))}</td></tr>`)
    .join('');
  return {
    subject: `${title ? `${title} · ` : ''}${input.transaction}`,
    html: shell(
      `<h2>${escape(input.transaction)}</h2>` +
        (rows ? `<table style="font-size:14px">${rows}</table>` : `<p>(no details)</p>`),
    ),
  };
}

export function createResendSender(options: ResendSenderOptions): MessageSender {
  const brand = options.brand ?? 'artifacts';
  return {
    async send(input: MessageSenderInput): Promise<MessageSendResult> {
      const { subject, html } = render(input, brand);
      const response = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${options.apiKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          from: options.from,
          to: [input.to],
          subject,
          html,
          ...(input.replyTo ? { reply_to: input.replyTo } : {}),
          headers: { 'idempotency-key': input.idempotencyKey.slice(0, 100) },
        }),
        signal: AbortSignal.timeout(8000),
      });
      const text = await response.text().catch(() => '');
      if (response.status === 422) {
        // Resend 422s on a missing verified sender: loud skip, not a page.
        return { status: 'skipped', reason: `resend-422: ${text.slice(0, 140)}` };
      }
      if (!response.ok) {
        throw new Error(`resend ${input.transaction} failed (${response.status}): ${text.slice(0, 200)}`);
      }
      let messageId: string | undefined;
      try {
        messageId = (JSON.parse(text) as { id?: string }).id;
      } catch {
        /* keep undefined */
      }
      return { status: 'sent', ...(messageId ? { messageId } : {}) };
    },
  };
}
