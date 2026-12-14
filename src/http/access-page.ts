/**
 * The visitor side of private artifacts: ask for access, or prove you were invited.
 *
 * Forms on one page, all handled without a session — the artifact host sets no cookie of its
 * own, so identity here is the address you type plus a code sent to it. That is the whole point: a
 * private artifact with no cookie answers exactly like one that does not exist, and this page is
 * only reachable when the host has already decided the visitor deserves a chance to ask.
 *
 * After a correct code we mint a **short-lived view token** rather than a cookie: it expires in two
 * minutes, names one artifact, and cannot be replayed against another. A cookie would outlive the
 * reason we issued it, and this host is not in the business of keeping sessions.
 */

import { checkCode, requestCode } from '../application/verification.ts';
import { requestAccess } from '../application/access-requests.ts';
import { mintViewToken } from '../application/artifacts.ts';
import { asArtifactId } from '../domain/artifact/artifact.ts';
import type { Deps } from '../application/artifacts.ts';

export interface AccessPageOptions {
  /** Where an owner's notification goes. Required for the ask form to do anything useful. */
  readonly notify: string;
  /** Provider flow fired when someone asks. */
  readonly requestTransaction: string;
  /** Optional flow to fire when a visitor requests a code (not used by the plain form, which posts a code). */
  readonly codeTransaction?: string;
  /** How long the minted view token lasts. Defaults to 120 seconds. */
  readonly tokenTtlSeconds?: number;
}

const escape = (s: string): string =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));

const PAGE_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";

function page(title: string, artifactTitle: string, bodyHtml: string, status = 200): Response {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${escape(title)}</title>
<style>
:root{color-scheme:light dark}
body{margin:0;min-height:100vh;display:grid;place-items:center;font:16px/1.5 ui-sans-serif,system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#f7f5f0;color:#1f2a44}
main{width:min(28rem,calc(100% - 3rem));padding:2rem;background:#fff;border:1px solid #e4dfd4;border-radius:10px}
h1{font-size:1.1rem;margin:0 0 .35rem}
p{color:#5a6472;margin:.4rem 0 1rem}
label{display:block;font-size:.8rem;letter-spacing:.04em;text-transform:uppercase;color:#5a6472;margin:1rem 0 .3rem}
input{width:100%;padding:.6rem .7rem;border:1px solid #d6d0c4;border-radius:6px;font:inherit;box-sizing:border-box}
button{margin-top:1rem;width:100%;padding:.7rem;border:0;border-radius:6px;background:#1f2a44;color:#fff;font:inherit;font-weight:600;cursor:pointer}
hr{border:0;border-top:1px solid #eee7da;margin:1.6rem 0}
small{color:#8a8f98;display:block;margin-top:.6rem}
</style></head><body><main>${bodyHtml}<small>${escape(artifactTitle)}</small></main></body></html>`;
  return new Response(html, {
    status,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': PAGE_CSP, 'Cache-Control': 'no-store' },
  });
}

/** Offer a separate email-only form when the host supports code delivery. */
export function renderAccessPage(artifactTitle: string, id: string, notice?: string, canResend = false): Response {
  return page(
    'This page is private',
    artifactTitle,
    `<h1>This page is private</h1>
<p>${notice ? escape(notice) : 'If it was shared with you, enter the code from the email. If not, ask for access.'}</p>
<form method="post" action="/a/${encodeURIComponent(id)}/code">
  <label for="email">Your email</label>
  <input id="email" name="email" type="email" required autocomplete="email">
  <label for="code">Your code</label>
  <input id="code" name="code" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" required autocomplete="one-time-code">
  <button type="submit">Open the page</button>
</form>
${canResend ? `<form method="post" action="/a/${encodeURIComponent(id)}/code">
  <label for="resend-email">Need a new code? Enter your invited email</label>
  <input id="resend-email" name="email" type="email" required autocomplete="email">
  <button type="submit">Send a new code</button>
</form>` : ''}
<hr>
<form method="post" action="/a/${encodeURIComponent(id)}/request">
  <label for="remail">Not invited? Ask for access</label>
  <input id="remail" name="email" type="email" required autocomplete="email">
  <button type="submit">Request access</button>
</form>`,
  );
}

const formValue = (body: string, key: string): string => {
  const params = new URLSearchParams(body);
  return (params.get(key) ?? '').trim();
};

const redirect = (location: string): Response =>
  new Response(null, { status: 303, headers: { Location: location, 'Cache-Control': 'no-store' } });

export function createAccessRoutes(deps: Deps, options: AccessPageOptions) {
  const ttl = options.tokenTtlSeconds ?? 120;

  return async function route(request: Request, url: URL, path: string, nowSeconds: () => number): Promise<Response | null> {
    const match = /^\/a\/([^/]+)(?:\/(code|request))?$/.exec(path);
    if (!match?.[1]) return null;
    const id = decodeURIComponent(match[1]);
    const action = match[2];
    const method = request.method.toUpperCase();

    let title = 'This page is private';
    try {
      const meta = await deps.store.get(asArtifactId(id));
      if (meta) title = meta.title;
    } catch {
      /* an unreadable artifact still gets the page: it is the ask form, not a leak */
    }

    const render = (notice?: string) => renderAccessPage(title, id, notice, Boolean(options.codeTransaction));
    if (!action) {
      if (method !== 'GET' && method !== 'HEAD') return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } });
      return url.searchParams.get('requested') === '1'
        ? render('Your request is in. If it is granted, the email arrives from here.')
        : render();
    }

    if (method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } });
    const body = await request.text().catch(() => '');
    const email = formValue(body, 'email');

    if (action === 'request') {
      try {
        await requestAccess(
          deps,
          {
            id,
            email,
            notify: options.notify,
            transaction: options.requestTransaction,
            artifactUrl: `${url.origin}/a/${encodeURIComponent(id)}`,
            artifactTitle: title,
          },
          deps.sender,
        );
      } catch {
        // Already invited, unknown artifact, bad address: same page, no oracle. A person who is
        // actually invited has the code route; this one is for everyone else.
      }
      return redirect(`/a/${encodeURIComponent(id)}?requested=1`);
    }

    const code = formValue(body, 'code');
    if (options.codeTransaction && !code) {
      try {
        await requestCode(deps, {
          id, owner: (await deps.store.get(asArtifactId(id)))?.owner ?? '', email,
          namedOnly: true, transaction: options.codeTransaction, artifactTitle: title,
          artifactUrl: `${url.origin}/a/${encodeURIComponent(id)}`,
        }, deps.sender);
      } catch {
        // Same response for missing grants, unknown artifacts and delivery failures.
      }
      return render('If you were invited, check your email for a code.');
    }

    try {
      const result = await checkCode(deps, { id, email, code, namedOnly: true });
      if (!result.ok) return render('That code did not work. Check the digits, or ask again.');
    } catch {
      return render('That code did not work. Check the digits, or ask again.');
    }

    const token = await mintViewToken(deps, { id, exp: nowSeconds() + ttl });
    return redirect(`/v/${encodeURIComponent(id)}?t=${encodeURIComponent(token)}`);
  };
}
