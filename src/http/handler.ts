/**
 * Driving adapter: a framework-free fetch handler. Mount it wherever — a Worker, a Node server, a
 * framework route — and it serves staff views, share links, and embeds with their policy attached.
 *
 * The host check is deliberate: this handler answers only on the artifacts host, so an MCP endpoint
 * sharing the deployment never serves artifact routes and vice versa.
 */

import { serveArtifact, toCode, type Deps } from '../application/artifacts.ts';
import { recordView as recordInviteView } from '../application/invites.ts';
import { createAccessRoutes, renderAccessPage, type AccessPageOptions } from './access-page.ts';
import { serveEmbed } from '../application/embeds.ts';
import { GATE_COOKIE, PASS_TTL_SECONDS, captureLead, inspectEmail, mintPass, readPass, resolveGateTarget, type GateTarget } from '../application/gate.ts';
import {
  UNLOCK_TTL_SECONDS,
  mintUnlockProof,
  resolveShareGate,
  verifySharePassword,
  verifyUnlockProof,
  type ShareGateTarget,
} from '../application/share-password.ts';
import { PASSPHRASE_CSP, renderPassphrasePage } from './passphrase-page.ts';
import { ERROR_PAGE_CSP } from '../domain/policy/csp.ts';
import { withCommentPicker } from '../browser/comment-picker.ts';
import { allowShimInCsp, injectCompatShim } from '../browser/shim.ts';
import { ARTIFACT_ID_PATTERN } from '../domain/artifact/artifact.ts';
import { EMBED_KEY_PATTERN } from '../domain/artifact/embed.ts';
import { createInProcessRateLimit } from '../adapters/memory/rate-limit.ts';
import { GATE_CSP, renderGatePage } from './gate-page.ts';
import { HOME_CSP, renderHomePage } from './home-page.ts';
import { createBlobHandler } from './blob.ts';
import type { AnalyticsSink, LeadStore, RateLimiter } from '../ports/index.ts';

/**
 * The email gate (ADR 0004). Off unless `enabled` is true; `/v/` is never gated. Every field is
 * optional except `leads`, so a deployment that only wants the page and the rows can skip analytics.
 */
export interface GateOptions {
  readonly enabled: boolean;
  readonly leads: LeadStore;
  /** Where `artifact.lead.captured` goes. Absent means leads exist only in `leads`. */
  readonly analytics?: AnalyticsSink;
  /** The sentence above the button. Defaults to the built-in one. */
  readonly consent?: string;
  /** How long a reader's pass lasts. Default 30 days; justified in ADR 0004. */
  readonly passTtlSeconds?: number;
  /** Default: in-process, 5 attempts / 10 minutes per (artifact, address). */
  readonly limiter?: RateLimiter;
}

/**
 * The root page. Off unless configured: `home: {}` turns it on, `enabled: false` turns it back off,
 * and omitting `home` leaves `GET /` exactly as it was. Every link is configuration with a public
 * default, because this is a shared kit and no deployment may be named in it.
 */
export interface HomeOptions {
  /** `false` restores the old 404. Any other value (or omitting it) serves the page. */
  readonly enabled?: boolean;
  /** The deployment's name. Absent means the page says "artifacts" generically. */
  readonly brand?: string;
  /** Where a reader signs in. The one option every deployment should set. */
  readonly signInUrl?: string;
  /** Optional second link, for a reader who already has an account. */
  readonly dashboardUrl?: string;
  /** Defaults to the project's own documentation at https://artifactkit.dev. */
  readonly docsUrl?: string;
  /** Optional address rendered as a mailto link. */
  readonly supportEmail?: string;
}

export interface HandlerOptions {
  /** Automatically install element selection in authenticated framed views; raw shares stay unchanged. */
  readonly comments?: boolean;
  readonly deps: Deps;
  /** Only requests addressed to this host are served. Empty string disables the check (tests, demo). */
  readonly artifactsHost: string;
  /** Origins allowed to frame a staff view. */
  readonly frameAncestors: readonly string[];
  /** Seconds since epoch; injectable so token expiry is testable. */
  readonly nowSeconds?: () => number;
  /** Opt-in email capture in front of share links. Omitted = the old behaviour, exactly. */
  readonly gate?: GateOptions;
  /**
   * Opt-in visitor surface for private artifacts: a page at `/a/{id}` with "enter your code" and "ask
   * for access". Omitted means the old behaviour exactly — a private artifact simply 404s.
   */
  readonly access?: AccessPageOptions;
  /**
   * Optional throttle for passphrase attempts on a protected share. Defaults to an in-process
   * 10 attempts / 10 minutes per (artifact, address) plus 60 an hour for the artifact, because a
   * four-character secret with no throttle is a few hours of guessing. A multi-instance deployment
   * should pass a shared limiter.
   */
  readonly passphraseLimiter?: RateLimiter;
  /** Opt-in lost-and-found page at `/`. Omitted = the old 404, exactly. */
  readonly home?: HomeOptions;
  /**
   * Install the capability shim (`claude.use`) into pages that declare capabilities. Default true;
   * set false when the embedding app bundles `./browser/compat` itself. Pages that declare nothing
   * are never touched either way.
   */
  readonly injectShim?: boolean;
}

const COMMON: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
};

const SHARE_TOKEN = /^[A-Za-z0-9_-]{43}$/;
const MAX_FORM_BYTES = 4096;

export function createArtifactHandler(options: HandlerOptions): (request: Request) => Promise<Response> {
  const nowSeconds = options.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
  const gate = options.gate;
  const accessRoutes = options.access ? createAccessRoutes(options.deps, options.access) : undefined;
  // `home: {}` enables the page; `home: { enabled: false }` (or no `home`) is the old 404.
  const home = options.home && options.home.enabled !== false ? options.home : undefined;
  // `/_blob/<id>` exists only where the deployment wired an asset store (ADR 0007, `assets`).
  const blobs = options.deps.caps?.assets ? createBlobHandler(options.deps) : undefined;

  // Created once per handler, so the windows outlive a request. Two budgets: the reader's, which is
  // the one that stops a script working through a list, and the artifact's, which is the blunt cap.
  const readerLimit = gate?.enabled ? (gate.limiter ?? createInProcessRateLimit({ limit: 5, windowMs: 10 * 60 * 1000 })) : undefined;
  const artifactLimit = gate?.enabled ? createInProcessRateLimit({ limit: 50, windowMs: 60 * 60 * 1000 }) : undefined;

  // A passphrase is the one place a reader can guess repeatedly at something secret, and a
  // four-character minimum makes the rate the whole defence. Same two-budget shape as the gate.
  const secretReaderLimit = options.passphraseLimiter ?? createInProcessRateLimit({ limit: 10, windowMs: 10 * 60 * 1000 });
  const secretArtifactLimit = createInProcessRateLimit({ limit: 60, windowMs: 60 * 60 * 1000 });

  const shimWanted = (served: { declaresCapabilities: boolean }) => options.injectShim !== false && served.declaresCapabilities;
  const withShim = (html: string, served: { declaresCapabilities: boolean }) => (shimWanted(served) ? injectCompatShim(html) : html);
  const cspFor = (served: { csp: string; declaresCapabilities: boolean }) => (shimWanted(served) ? allowShimInCsp(served.csp) : served.csp);

  return async (request) => {
    const url = new URL(request.url);
    if (options.artifactsHost) {
      const host = (request.headers.get('host') ?? '').toLowerCase();
      if (host !== options.artifactsHost && url.hostname !== options.artifactsHost) return notFound();
    }

    const method = request.method.toUpperCase();
    // Embed requests do not establish a viewer session or install viewer chrome.
    if (url.pathname.startsWith('/e/')) return embedPage(options, method, url.pathname);

    const browserCookie = 'ak_viewer';
    const existingBrowser = cookieOf(request, browserCookie);
    const browserId = existingBrowser && /^[A-Za-z0-9_-]{20,80}$/.test(existingBrowser) ? existingBrowser : options.deps.runtime.ids.shareToken();
    let analytics: { viewerKey: string; visitId: string } | undefined;
    try { analytics = options.deps.analytics ? {
      viewerKey: (await options.deps.runtime.signer.sign(`analytics-browser:${browserId}`)).split('.').at(-1)!,
      visitId: options.deps.runtime.ids.shareToken(),
    } : undefined; } catch { /* Optional analytics must not prevent delivery. */ }
    const analyticsCookie = analytics && browserId !== existingBrowser ? {
      'Set-Cookie': `${browserCookie}=${browserId}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax${url.protocol === 'https:' ? '; Secure' : ''}`,
    } : {};
    if (blobs) {
      const served = await blobs(request, url.pathname);
      if (served) return served;
    }
    const view = /^\/v\/([^/]+)\/?$/.exec(url.pathname);
    const share = /^\/s\/([^/]+)\/?$/.exec(url.pathname);
    const shareToken = share?.[1] && SHARE_TOKEN.test(share[1]) ? share[1] : null;
    const sharePath = shareToken !== null;
    const gated = gate?.enabled === true && sharePath && readerLimit !== undefined;

    // POST exists only where a form does: the email gate, the access page's two forms, or the
    // passphrase page on a protected link. The last one is decided inside the share branch, because
    // whether it accepts a body depends on the artifact (a bare link still answers 405).
    const accessPost = Boolean(accessRoutes) && /^\/a\/[^/]+\/(code|request)$/.test(url.pathname);
    const writable = gated || accessPost || sharePath;
    const allow = writable ? 'GET, HEAD, POST' : 'GET, HEAD';
    if (method !== 'GET' && method !== 'HEAD' && !(writable && method === 'POST')) {
      return plain(405, 'Method not allowed', { Allow: allow });
    }

    try {
      if (accessRoutes) {
        const path = url.pathname.replace(/\/$/, '') || '/';
        if (path.startsWith('/a/')) {
          const routed = await accessRoutes(request, url, path, nowSeconds);
          if (routed) return routed;
        }
      }
      if (home && url.pathname === '/') {
        return homePage(
          renderHomePage({
            ...(home.brand !== undefined ? { brand: home.brand } : {}),
            ...(home.signInUrl !== undefined ? { signInUrl: home.signInUrl } : {}),
            ...(home.dashboardUrl !== undefined ? { dashboardUrl: home.dashboardUrl } : {}),
            ...(home.docsUrl !== undefined ? { docsUrl: home.docsUrl } : {}),
            ...(home.supportEmail !== undefined ? { supportEmail: home.supportEmail } : {}),
          }),
          method,
        );
      }
      if (sharePath) {
        // A passphrase is checked before the email gate: the reader proves they hold the secret before
        // being asked for anything about themselves. A bare link keeps its old 405 on POST.
        const protectedTarget = await resolveShareGate(options.deps, shareToken!);
        if (protectedTarget) {
          const blocked = await passphraseGate(protectedTarget);
          if (blocked) return blocked;
        } else if (method === 'POST' && !gate?.enabled) {
          return plain(405, 'Method not allowed', { Allow: 'GET, HEAD' });
        }
        if (gate?.enabled) {
          const target = await resolveGateTarget(options.deps, shareToken!);
          // A revoked link is a 404 before the gate page exists, exactly as it is without a gate.
          if (!target) return notFound();
          const now = nowSeconds();

          if (method === 'POST') {
            return await submit(target);
          }

          const pass = await readPass(options.deps, cookieOf(request, GATE_COOKIE));
          if (!pass || pass.id !== target.artifactId || pass.exp < now) {
            const html = renderGatePage({
              token: shareToken!,
              title: target.title,
              ...(gate.consent ? { consent: gate.consent } : {}),
            });
            return gatePage(html, 200, method);
          }
        }

        const served = await serveArtifact(options.deps, { kind: 'share', token: shareToken! }, {
          frameAncestors: [],
          nowSeconds: nowSeconds(),
          viewTokenTtl: 0,
          recordView: method === 'GET',
          ...(analytics ? { analytics } : {}),
        });
        return page(
          withShim(served.html, served),
          method,
          // A gated artifact must not be replayable from a cache after the pass expires, and a
          // protected one carries its proof in the URL: a shared cache would hand that proof to the
          // next reader, so neither is cacheable.
          {
            ...served,
            csp: cspFor(served),
            frameAncestors: [],
            cacheControl: protectedTarget || gate?.enabled ? 'private, no-store' : served.cacheControl,
          },
          { ...(gate?.enabled ? { Vary: 'Cookie' } : {}), ...analyticsCookie },
        );
      }
      if (view?.[1] && ARTIFACT_ID_PATTERN.test(view[1])) {
        const versionParam = url.searchParams.get('v');
        const version = versionParam && /^[1-9]\d{0,5}$/.test(versionParam) ? Number(versionParam) : undefined;
        const served = await serveArtifact(
          options.deps,
          { kind: 'view', id: view[1], token: url.searchParams.get('t'), ...(version ? { version } : {}) },
          {
            frameAncestors: options.frameAncestors,
            nowSeconds: nowSeconds(),
            viewTokenTtl: 0,
            // Only a GET renders a page, so only a GET is a view. HEAD asks for headers, and a
            // conditional 304 (should this handler grow one) asks for nothing at all: counting either
            // would report one visit twice.
            recordView: method === 'GET',
            ...(analytics ? { analytics } : {}),
          },
        );
        /**
         * The read, recorded against the invite it came through (ADR 0009). Await-then-swallow rather
         * than fire-and-forget: a Worker may be torn down when the response returns, so an unawaited
         * write can vanish — but a ledger that throws must never cost a reader their page either.
         *
         * A `v1.` token is indistinguishable between "the link in the mail" and "the link the access page
         * minted after a code", so both are `link`; the digest decides whether it belongs to an invite,
         * and one that does not is recorded as an unattributed credentialed read rather than guessed at.
         */
        if (method === 'GET' && options.deps.invites) {
          const token = url.searchParams.get('t');
          try {
            await recordInviteView(options.deps, {
              id: view[1],
              token,
              source: token ? 'link' : 'staff',
              version: version ?? null,
              userAgent: request.headers.get('user-agent'),
            });
          } catch {
            /* the page is already built; a missing row is better than a missing page */
          }
        }
        const shimmed = withShim(served.html, served);
        return page(options.comments ? withCommentPicker(shimmed) : shimmed, method, { ...served, csp: cspFor(served) }, analyticsCookie);
      }
      return notFound();
    } catch (error) {
      const code = toCode(error);
      const detail = Object.fromEntries(
        Object.entries((error as { detail?: Record<string, unknown> }).detail ?? {}).map(([k, v]) => [k, String(v)]),
      );
      if (code === 'not_found') return notFound();
      if (code === 'forbidden') return plain(403, messageOf(error), detail);
      if (code === 'conflict') return plain(409, messageOf(error), detail);
      if (code === 'invalid') return plain(400, messageOf(error), detail);
      console.error('[artifactkit] serve failed', error);
      return plain(503, 'Artifact storage is unavailable; try again shortly.', { 'Retry-After': '30' });
    }

    /**
     * The passphrase gate for a protected share link. `null` means "serve the artifact": the visitor
     * holds a live `?k=` proof from this passphrase. Anything else ends the request — the page, a
     * refusal, or the 303 that hands the proof back on the same link.
     *
     * There is no cookie and no session: the proof is the only state, it names one token, and it dies
     * when the passphrase changes because the HMAC key is the stored hash.
     */
    async function passphraseGate(target: ShareGateTarget): Promise<Response | null> {
      const token = shareToken!;
      const at = nowSeconds();
      if (await verifyUnlockProof(target.passphrase, token, url.searchParams.get('k'), at)) return null;

      const query = url.searchParams.get('_ak_embed') === '1' ? '?_ak_embed=1' : '';
      const rerender = (status: number, error?: string, extra: Record<string, string> = {}) =>
        passphrasePage(
          renderPassphrasePage({
            token,
            title: target.title,
            ...(query ? { query } : {}),
            ...(error ? { error } : {}),
          }),
          status,
          method,
          extra,
        );

      if (method !== 'POST') return rerender(200);

      // Throttle before doing any hashing: the limits are the rate, the KDF cost is the second fence.
      const reader = secretReaderLimit.check(`${target.artifactId}|${addressOf(request)}`, at * 1000);
      if (!reader.allowed) {
        return rerender(429, 'Too many attempts from here. Try again in a minute.', {
          'Retry-After': String(reader.retryAfterSeconds),
        });
      }
      const perArtifact = secretArtifactLimit.check(target.artifactId, at * 1000);
      if (!perArtifact.allowed) {
        return rerender(429, 'Too many attempts on this page. Try again shortly.', {
          'Retry-After': String(perArtifact.retryAfterSeconds),
        });
      }

      const form = await readForm(request);
      if (!form) return rerender(400, 'That submission could not be read; try once more.');
      if (!(await verifySharePassword(typeof form.password === 'string' ? form.password : '', target.passphrase))) {
        // Never echoes the attempt; the page says only that it did not match.
        return rerender(401, 'That password did not match. Try again.');
      }

      const next = new URL(url);
      next.searchParams.set('k', await mintUnlockProof(target.passphrase, token, at + UNLOCK_TTL_SECONDS));
      return new Response(null, {
        status: 303,
        headers: {
          ...COMMON,
          Location: `${next.pathname}${next.search}`,
          'Cache-Control': 'private, no-store',
          'Referrer-Policy': 'no-referrer',
        },
      });
    }

    /**
     * The gate's whole write path: limit → validate → store → emit → mint → 303. Defined here because
     * it needs the token, the target and the two windows, all of which are request-scoped.
     */
    async function submit(target: GateTarget): Promise<Response> {
      const at = nowSeconds();
      const address = addressOf(request);
      const reServe = (status: number, message: string, extra: Record<string, string> = {}) =>
        gatePage(
          renderGatePage({
            token: share![1]!,
            title: target.title,
            ...(gate?.consent ? { consent: gate.consent } : {}),
            error: message,
          }),
          status,
          method,
          extra,
        );

      const reader = readerLimit!.check(`${target.artifactId}|${address}`, at * 1000);
      if (!reader.allowed) {
        return reServe(429, 'Too many attempts from here. Try again in a minute.', {
          'Retry-After': String(reader.retryAfterSeconds),
        });
      }
      const artifactWide = artifactLimit!.check(target.artifactId, at * 1000);
      if (!artifactWide.allowed) {
        return reServe(429, 'This page is getting a lot of submissions. Try again shortly.', {
          'Retry-After': String(artifactWide.retryAfterSeconds),
        });
      }

      const form = await readForm(request);
      if (!form) return reServe(400, 'That submission could not be read; try once more.');
      // The honeypot is always empty for a person. Filled means a form-filler: nothing stored, no pass.
      if (typeof form.website === 'string' && form.website.trim() !== '') {
        return reServe(400, 'That submission looked automated. Try once more.');
      }

      const verdict = inspectEmail(form.email);
      if (!verdict.ok) return reServe(400, verdict.message);

      await captureLead({
        leads: gate!.leads,
        ...(gate!.analytics ? { analytics: gate!.analytics } : {}),
        artifactId: target.artifactId,
        version: target.version,
        email: verdict.email,
        now: new Date(at * 1000),
      });

      const ttl = gate!.passTtlSeconds ?? PASS_TTL_SECONDS;
      const pass = await mintPass(options.deps, { id: target.artifactId, exp: at + ttl });
      return new Response(null, {
        status: 303,
        headers: {
          ...COMMON,
          Location: `/s/${share![1]}`,
          'Set-Cookie': `${GATE_COOKIE}=${pass}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${ttl}`,
          'Cache-Control': 'private, no-store',
        },
      });
    }
  };
}

/* ── request helpers ────────────────────────────────────────────────────── */

/** Best-effort client address: never stored, only used as an in-memory bucket key. */
function addressOf(request: Request): string {
  const forwarded = request.headers.get('x-forwarded-for')?.split(',')[0];
  return (request.headers.get('cf-connecting-ip') ?? forwarded ?? '').trim() || 'unknown';
}

function cookieOf(request: Request, name: string): string | null {
  const header = request.headers.get('cookie');
  if (!header) return null;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    const value = part.slice(eq + 1).trim();
    return value === '' ? null : value;
  }
  return null;
}

/** urlencoded is what a no-JS form sends; JSON is what curl and a test send. Nothing else is read. */
async function readForm(request: Request): Promise<Record<string, unknown> | null> {
  const raw = await request.text();
  if (raw.length > MAX_FORM_BYTES) return null;
  const type = request.headers.get('content-type') ?? '';
  if (type.includes('application/json')) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  }
  const params = new URLSearchParams(raw);
  return {
    email: params.get('email') ?? undefined,
    website: params.get('website') ?? undefined,
    password: params.get('password') ?? undefined,
  };
}

/** The home page: ours, on our origin, cacheable for a few minutes, never framed. */
function homePage(html: string, method: string): Response {
  return new Response(method === 'HEAD' ? null : html, {
    status: 200,
    headers: {
      ...COMMON,
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': HOME_CSP,
      'Cache-Control': 'public, max-age=300',
      'X-Frame-Options': 'DENY',
    },
  });
}

/** The passphrase page: same rules as the gate's — ours, on our origin, never cached, never framed. */
function passphrasePage(html: string, status: number, method: string, extra: Record<string, string> = {}): Response {
  return new Response(method === 'HEAD' ? null : html, {
    status,
    headers: {
      ...COMMON,
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': PASSPHRASE_CSP,
      'Cache-Control': 'private, no-store',
      'X-Frame-Options': 'DENY',
      ...extra,
    },
  });
}

/** The gate's own document: ours, on our origin, so no sandbox — and never cached. */
function gatePage(
  html: string,
  status: number,
  method: string,
  extra: Record<string, string> = {},
): Response {
  return new Response(method === 'HEAD' ? null : html, {
    status,
    headers: {
      ...COMMON,
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': GATE_CSP,
      'Cache-Control': 'private, no-store',
      'X-Frame-Options': 'DENY',
      ...extra,
    },
  });
}

function page(
  html: string,
  method: string,
  served: { csp: string; cacheControl: string; frameAncestors: readonly string[] },
  extra: Record<string, string> = {},
): Response {
  return new Response(method === 'HEAD' ? null : html, {
    status: 200,
    headers: {
      ...COMMON,
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': served.csp,
      'Cache-Control': served.cacheControl,
      ...(served.frameAncestors.length === 0 ? { 'X-Frame-Options': 'DENY' } : {}),
      ...extra,
    },
  });
}

const notFound = () => plain(404, 'Not found');

async function embedPage(options: HandlerOptions, method: string, path: string): Promise<Response> {
  const miss = () => plain(404, 'Not found', {}, method);
  if (!options.deps.embedGrants || options.gate?.enabled) return miss();

  const parts = /^\/e\/([^/]+)\/([^/]+)\/([^/]+)\/?$/.exec(path);
  const id = parts?.[1];
  const grantId = parts?.[2];
  const token = parts?.[3];
  if (!id || !ARTIFACT_ID_PATTERN.test(id) || !grantId || !EMBED_KEY_PATTERN.test(grantId) || !token || !EMBED_KEY_PATTERN.test(token)) return miss();
  if (method !== 'GET' && method !== 'HEAD') {
    return plain(405, 'Method not allowed', { Allow: 'GET, HEAD' }, method);
  }

  try {
    const { html, csp } = await serveEmbed(options.deps, id, grantId, token);
    return new Response(method === 'HEAD' ? null : html, {
      headers: {
        ...COMMON,
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': csp,
        'Cache-Control': 'private, no-store',
        'Cross-Origin-Resource-Policy': 'cross-origin',
      },
    });
  } catch (error) {
    if (toCode(error) === 'not_found') return miss();
    // Keep bearer URLs and storage errors away from application logs.
    return plain(503, 'Artifact storage is unavailable; try again shortly.', { 'Retry-After': '30' }, method);
  }
}

function plain(status: number, text: string, extra: Record<string, string> = {}, method = 'GET'): Response {
  return new Response(method === 'HEAD' ? null : `${text}\n`, {
    status,
    headers: {
      ...COMMON,
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Security-Policy': ERROR_PAGE_CSP,
      'Cache-Control': 'private, no-store',
      ...extra,
    },
  });
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
