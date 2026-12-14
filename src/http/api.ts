/**
 * Driving adapter: the REST API. The MCP tools and this share every use case — the API exists so a
 * CLI, a browser, a CI job and a curl one-liner do not have to speak MCP.
 *
 *   POST   /api/artifacts                     publish
 *   GET    /api/artifacts                     list (owner-scoped)
 *   GET    /api/artifacts/search?q=…          search every version's text
 *   GET    /api/artifacts/:id[?version]       read
 *   PATCH  /api/artifacts/:id                 update (expectedVersion required)
 *   DELETE /api/artifacts/:id                 delete
 *   POST   /api/artifacts/:id/share           share (rotate: true to replace)
 *   DELETE /api/artifacts/:id/share           unshare
 *   GET    /api/artifacts/:id/access          who may read it, and at what role
 *   PUT    /api/artifacts/:id/access          set roles per email, and the link role
 *   GET    /api/artifacts/:id/embeds          list embed grants without their URLs
 *   POST   /api/artifacts/:id/embeds          create an embed grant and return its URL path
 *   DELETE /api/artifacts/:id/embeds/:grantId revoke an embed grant
 *   GET    /api/artifacts/:id/comments        threads, bound against supplied anchors
 *   POST   /api/artifacts/:id/comments        open a thread
 *   POST   /api/comments/:threadId/replies    reply
 *   PATCH  /api/comments/:threadId            resolve / reopen
 */

import {
  deleteArtifact,
  getArtifact,
  getArtifactMeta,
  listArtifacts,
  publishArtifact,
  shareArtifact,
  unshareArtifact,
  updateArtifact,
  type Deps,
} from '../application/artifacts.ts';
import { getAccessSettings, setAccessSettings } from '../application/access.ts';
import { requestCode, checkCode } from '../application/verification.ts';
import { applyEngagement, listInvites, sendInvite } from '../application/invites.ts';
import { approveAccessRequest, denyAccessRequest } from '../application/access-requests.ts';
import { listThreads, openThread, replyToThread, setThreadStatus } from '../application/comments.ts';
import { createEmbedGrant, listEmbedGrants, revokeEmbedGrant } from '../application/embeds.ts';
import { createStateService } from '../application/state.ts';
import { searchVersions, REGEX_UNSUPPORTED } from '../application/search.ts';
import { asArtifactId } from '../domain/artifact/artifact.ts';
import { DEFAULT_LIMITS } from '../domain/policy/contract.ts';
import { DomainError } from '../domain/errors.ts';
import type { AuthPolicy, AuthContext, Principal } from '../mcp/auth.ts';
import { createCapabilityService, type CapabilityServiceOptions } from '../application/capabilities/service.ts';
import { createCapabilityRoutes, isCapabilityPath, unversioned } from './cap.ts';
import { resolveActivity, withDefaultActivity } from '../application/events.ts';
import { readActivity } from './events.ts';
import { errorResponse, fail, json } from './json.ts';
import { buildDocument } from './openapi.ts';
import { UPLOAD_PATH, handleUpload } from './upload.ts';
import { mintUploadTicket } from '../application/upload.ts';
import type { EngagementSource } from '../ports/engagement-source.ts';

export interface ApiOptions {
  readonly deps: Deps;
  readonly auth: AuthPolicy;
  readonly baseUrl?: string;
  /** Set false if a separate rendering host requires readers to pass an email gate. */
  readonly embeds?: boolean;
  /** Capability runtime options (ADR 0007): extra modules, or capabilities that read `prompt` until consented. */
  readonly capabilities?: CapabilityServiceOptions;
  /**
   * Inbound engagement sources by provider name (ADR 0009). Absent means no provider can report opens or
   * clicks to this deployment; the invite is still recorded, it just never hears back.
   */
  readonly engagement?: Readonly<Record<string, EngagementSource>>;
}

export interface ApiHandler {
  (request: Request): Promise<Response>;
  /** Route table, for the OpenAPI document and for the docs page. */
  readonly routes: readonly { method: string; path: string; summary: string }[];
}

const ROUTES = [
  { method: 'GET', path: '/api/contract', summary: 'Read the publishing limits and upload support' },
  { method: 'HEAD', path: '/api/contract', summary: 'Check the publishing contract' },
  { method: 'POST', path: '/api/artifacts', summary: 'Publish an artifact' },
  { method: 'GET', path: '/api/artifacts', summary: 'List your artifacts' },
  { method: 'GET', path: '/api/artifacts/search', summary: 'Search the text of every version you own' },
  { method: 'GET', path: '/api/artifacts/{id}', summary: 'Read an artifact' },
  { method: 'PATCH', path: '/api/artifacts/{id}', summary: 'Add a version' },
  { method: 'DELETE', path: '/api/artifacts/{id}', summary: 'Delete an artifact' },
  { method: 'POST', path: '/api/artifacts/{id}/share', summary: 'Create or rotate a share link' },
  { method: 'DELETE', path: '/api/artifacts/{id}/share', summary: 'Revoke the share link' },
  { method: 'GET', path: '/api/artifacts/{id}/access', summary: 'Read the access settings (roles per email, link role)' },
  { method: 'PUT', path: '/api/artifacts/{id}/access', summary: 'Set the access settings (roles per email, link role)' },
  { method: 'POST', path: '/api/artifacts/{id}/access/codes', summary: 'Send a single-use access code to an invited address' },
  { method: 'GET', path: '/api/artifacts/{id}/invites', summary: 'Who was invited, and whether they opened and read it' },
  { method: 'POST', path: '/api/artifacts/{id}/invites', summary: 'Invite one person by email, with an optional note' },
  { method: 'POST', path: '/api/inbound/engagement/{provider}', summary: 'Provider callback: an invite was opened or clicked' },
  { method: 'GET', path: '/api/artifacts/{id}/access/requests', summary: 'Pending and decided access requests' },
  { method: 'POST', path: '/api/artifacts/{id}/access/requests/approve', summary: 'Grant access to a requester and tell them' },
  { method: 'POST', path: '/api/artifacts/{id}/access/requests/deny', summary: 'Decline a request' },
  { method: 'GET', path: '/api/artifacts/{id}/comments', summary: 'Threads for an artifact' },
  { method: 'POST', path: '/api/artifacts/{id}/comments', summary: 'Open a comment thread' },
  { method: 'POST', path: '/api/comments/{threadId}/replies', summary: 'Reply to a thread' },
  { method: 'PATCH', path: '/api/comments/{threadId}', summary: 'Resolve or reopen a thread' },
  { method: 'GET', path: '/api/artifacts/{id}/state', summary: 'List state keys (scope, prefix)' },
  { method: 'GET', path: '/api/artifacts/{id}/state/{key}', summary: 'Read one state value' },
  { method: 'PUT', path: '/api/artifacts/{id}/state/{key}', summary: 'Write a state value' },
  { method: 'DELETE', path: '/api/artifacts/{id}/state/{key}', summary: 'Delete a state value' },
  { method: 'GET', path: '/api/artifacts/{id}/events', summary: 'Activity since a cursor (long-poll)' },
  { method: 'GET', path: '/api/artifacts/{id}/cap', summary: 'Capabilities this viewer can run' },
  { method: 'GET', path: '/api/artifacts/{id}/cap/events', summary: 'Activity since a cursor, as this viewer may see it' },
  { method: 'POST', path: '/api/artifacts/{id}/cap/{cap}', summary: 'Call one capability' },
  { method: 'GET', path: '/api/artifacts/{id}/data/{path}', summary: 'Read a document or query a collection' },
  { method: 'PUT', path: '/api/artifacts/{id}/data/{path}', summary: 'Set (replace) a document' },
  { method: 'PATCH', path: '/api/artifacts/{id}/data/{path}', summary: 'Update (merge into) a document' },
  { method: 'DELETE', path: '/api/artifacts/{id}/data/{path}', summary: 'Delete a document' },
  { method: 'POST', path: '/api/artifacts/{id}/data', summary: 'Apply a batch of up to 50 writes' },
  { method: 'POST', path: '/api/uploads', summary: 'Mint a one-time upload ticket (publish or update)' },
  { method: 'PUT', path: '/api/artifacts/{id}/upload/{ticket}', summary: 'Upload a page with a ticket ({id} is "new" for a publish)' },
  { method: 'GET', path: '/api/webhooks', summary: 'List your webhook subscriptions' },
  { method: 'POST', path: '/api/webhooks', summary: 'Subscribe to events' },
  { method: 'DELETE', path: '/api/webhooks/{id}', summary: 'Remove a subscription' },
  { method: 'POST', path: '/api/webhooks/{id}/rotate', summary: 'Rotate a signing secret' },
  { method: 'GET', path: '/api/webhooks/{id}/dead-letters', summary: 'Deliveries that gave up' },
  { method: 'POST', path: '/api/webhooks/drain', summary: 'Deliver what is due (cron or queue)' },
] as const;

const EMBED_ROUTES = [
  { method: 'GET', path: '/api/artifacts/{id}/embeds', summary: 'List embed grants without their URLs' },
  { method: 'POST', path: '/api/artifacts/{id}/embeds', summary: 'Create an embed grant and receive its URL path' },
  { method: 'DELETE', path: '/api/artifacts/{id}/embeds/{grantId}', summary: 'Revoke an embed grant' },
] as const;

export function createApiHandler(options: ApiOptions): ApiHandler {
  const deps = withDefaultActivity(options.deps);
  const { auth } = options;
  const base = (options.baseUrl ?? '').replace(/\/$/, '');
  const embeds = Boolean(deps.embedGrants) && options.embeds !== false;
  const routes = embeds ? [...ROUTES, ...EMBED_ROUTES] : ROUTES;
  const capabilityRoutes = createCapabilityRoutes({ deps, auth, service: createCapabilityService(deps, options.capabilities) });

  const handler = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const path = unversioned(url.pathname.replace(/\/$/, '') || '/');
    const method = request.method.toUpperCase();

    if (path === '/openapi.json') return json(buildDocument(base || url.origin, { embeds }));
    if (path === '/docs' && (method === 'GET' || method === 'HEAD')) return scalarDocs();

    // Capability and data routes identify their own caller: a share-link visitor has no token at all.
    if (isCapabilityPath(path)) {
      const routed = await capabilityRoutes(request, path);
      if (routed) return routed;
    }

    // The ticket in the URL is the credential here, so this route runs before authentication.
    const upload = UPLOAD_PATH.exec(path);
    if (upload) return handleUpload(deps, request, upload, (meta) => view(meta, base));

    /**
     * A provider's callback, for the same reason: the caller is Brew, not a person, and the credential
     * is a signature over the body rather than a token we issued. The source verifies before parsing, so
     * an unsigned delivery never reaches a use case. Answering 200 to a delivery we do not recognise is
     * deliberate: providers retry anything else, and an event about a mail we did not send is not an
     * error on our side.
     */
    const inbound = /^\/api\/inbound\/engagement\/([A-Za-z0-9_-]+)$/.exec(path);
    if (inbound?.[1]) {
      if (method !== 'POST') return fail(405, 'method_not_allowed', 'POST only');
      const source = options.engagement?.[inbound[1]];
      if (!source) return fail(404, 'not_found', 'No engagement source for that provider');
      try {
        const rawBody = await request.text();
        const event = await source.read({ url, headers: request.headers, rawBody });
        if (!event) return json({ ok: true, ignored: true });
        return json({ ok: true, matched: await applyEngagement(deps, event) });
      } catch (error) {
        return errorResponse(error);
      }
    }

    const authorization = request.headers.get('authorization');
    const context: AuthContext = authorization ? { authorization } : {};

    let principal: Principal;
    try {
      principal = await auth.authenticate(context);
    } catch (error) {
      return fail(401, 'unauthorized', error instanceof Error ? error.message : 'Unauthorized');
    }

    try {
      if (path === '/api/contract') {
        if (method !== 'GET' && method !== 'HEAD') return fail(405, 'method_not_allowed', 'Use GET or HEAD');
        const response = json({ limits: { maxBytes: (deps.limits ?? DEFAULT_LIMITS).maxBytes }, uploadTickets: Boolean(deps.caps?.tickets) });
        return method === 'HEAD' ? new Response(null, { status: response.status, headers: response.headers }) : response;
      }
      if (path === '/api/uploads' && method === 'POST') {
        const body = await readJson(request);
        const ticket = await mintUploadTicket(deps, {
          operation: body.operation as 'publish' | 'update',
          by: principal.id,
          ...(typeof body.id === 'string' ? { id: body.id } : {}),
          ...(typeof body.title === 'string' ? { title: body.title } : {}),
          ...(typeof body.description === 'string' ? { description: body.description } : {}),
          ...('capabilities' in body ? { capabilities: body.capabilities } : {}),
          ...('contract' in body ? { contract: body.contract } : {}),
          ...(body.normalize === true ? { normalize: true } : {}),
          ...(typeof body.expectedVersion === 'number' ? { expectedVersion: body.expectedVersion } : {}),
          ...(typeof body.ttlSeconds === 'number' ? { ttlSeconds: body.ttlSeconds } : {}),
        });
        return json({ ...ticket, url: `${base || new URL(request.url).origin}${ticket.path}`, method: 'PUT' }, 201);
      }

      const published = /^\/api\/artifacts$/.exec(path);
      if (published) {
        if (method === 'POST') {
          const body = await readJson(request);
          const result = await publishArtifact(deps, {
            title: text(body, 'title'),
            html: text(body, 'html'),
            ...(typeof body.description === 'string' ? { description: body.description } : {}),
            ...('capabilities' in body ? { capabilities: body.capabilities } : {}),
            ...('contract' in body ? { contract: body.contract } : {}),
            ...(body.normalize === true ? { normalize: true } : {}),
            owner: principal.id,
          });
          return json(view(result.meta, base), 201);
        }
        if (method === 'GET') {
          const limit = Math.min(Math.max(Number(url.searchParams.get('limit') ?? 20) || 20, 1), 100);
          const metas = await listArtifacts(deps, principal.id, limit);
          return json({ artifacts: metas.map((m) => view(m, base)) });
        }
      }

      /**
       * Search across versions. `q` is the text; every other parameter narrows the walk. Same shape as
       * the MCP tool, so the two surfaces cannot drift.
       */
      if (path === '/api/artifacts/search') {
        if (method !== 'GET') return fail(405, 'method_not_allowed', 'GET only');
        const mode = url.searchParams.get('mode');
        // Old clients may still send mode; a silent downgrade hides the regression, so refute it.
        if (mode !== null && mode !== 'text') return fail(400, 'invalid', REGEX_UNSUPPORTED);
        // The application validates query, artifactId and limit, so both surfaces say the same words.
        const limitParam = url.searchParams.get('limit');
        const limit = limitParam === null ? undefined : Number(limitParam);
        const artifactId = url.searchParams.get('artifactId');
        return json(await searchVersions(deps, {
          owner: principal.id,
          query: url.searchParams.get('q') ?? '',
          ...(artifactId === null ? {} : { artifactId }),
          ...(limit === undefined ? {} : { limit }),
        }));
      }

      /**
       * Webhooks. A subscription belongs to the caller; a drain is scoped to their own subscriptions
       * unless it names one, so an ordinary token cannot make the server work on someone else's
       * queue. A cron calls it with no body and drains everything the deployment has.
       */
      if (path === '/api/webhooks' || path.startsWith('/api/webhooks/')) {
        if (!deps.webhooks) return fail(501, 'unsupported', 'This deployment has no webhook delivery');
        const webhooks = deps.webhooks;

        if (path === '/api/webhooks') {
          if (method === 'GET') return json({ subscriptions: await webhooks.list(principal.id) });
          if (method === 'POST') {
            const body = await readJson(request);
            const subscription = await webhooks.create({
              ownerId: principal.id,
              url: text(body, 'url'),
              ...('kinds' in body ? { kinds: body.kinds } : {}),
              ...('artifactIds' in body ? { artifactIds: body.artifactIds } : {}),
            });
            // The secret is returned here and nowhere else: it is shown once.
            return json({ subscription }, 201);
          }
          return fail(405, 'method_not_allowed', 'GET or POST');
        }

        if (path === '/api/webhooks/drain' && method === 'POST') {
          const body = (await readJson(request).catch(() => ({}))) as Record<string, unknown>;
          const result = await webhooks.drain({
            ownerId: principal.id,
            ...(typeof body.subscriptionId === 'string' ? { subscriptionId: body.subscriptionId } : {}),
            ...(body.all === true ? { ownerId: undefined } : {}),
          } as { ownerId?: string; subscriptionId?: string });
          return json(result);
        }

        const match = /^\/api\/webhooks\/([^/]+)(?:\/(rotate|dead-letters))?$/.exec(path);
        if (match?.[1]) {
          const id = decodeURIComponent(match[1]);
          if (match[2] === 'rotate' && method === 'POST') {
            return json({ subscription: await webhooks.rotate(id, principal.id) }, 201);
          }
          if (match[2] === 'dead-letters' && method === 'GET') {
            return json({ deadLetters: await webhooks.deadLetters(id, principal.id) });
          }
          if (!match[2] && method === 'DELETE') {
            return (await webhooks.remove(id, principal.id)) ? json({ ok: true }) : fail(404, 'not_found', 'No such subscription');
          }
        }
        return fail(404, 'not_found', 'No such route');
      }

      /**
       * Activity cursor. `after` is the last seq the caller has seen; `wait` holds the request open
       * until something arrives or the budget runs out, which is all a page or a shelling session
       * needs — no socket, and it survives proxies and sleep.
       */
      const eventsRoute = /^\/api\/artifacts\/([^/]+)\/events$/.exec(path);
      if (eventsRoute?.[1]) {
        if (method !== 'GET') return fail(405, 'method_not_allowed', 'GET only');
        const reader = await resolveActivity(deps);
        if (!reader) return fail(501, 'unsupported', 'This deployment keeps no event log');
        const id = asArtifactId(eventsRoute[1]);
        const meta = await getArtifactMeta(deps, id);
        if (meta.owner !== principal.id) return fail(403, 'forbidden', 'That artifact belongs to someone else');
        const result = await readActivity(reader, id, url.searchParams);
        return json({ events: result.events, cursor: result.cursor });
      }

      /**
       * Artifact state. The page never reaches this directly: its bridge asks the chrome, and the
       * chrome (holding the session) makes this call. `scope=shared` is the one everyone sees.
       */
      const stateRoute = /^\/api\/artifacts\/([^/]+)\/state(?:\/([^/]+))?$/.exec(path);
      if (stateRoute?.[1]) {
        const id = asArtifactId(stateRoute[1]);
        if (!deps.state) return fail(501, 'unsupported', 'This deployment has no artifact state store');
        const meta = await getArtifact(deps, id);
        if (meta.meta.owner !== principal.id) return fail(403, 'forbidden', 'That artifact belongs to someone else');
        const service = createStateService({ state: deps.state, clock: deps.runtime, events: deps.runtime.events });
        const scope = url.searchParams.get('scope') === 'shared'
          ? ({ kind: 'shared' } as const)
          : ({ kind: 'personal', principal: principal.id } as const);
        const artifactShared = Boolean(meta.meta.shareToken);

        if (!stateRoute[2]) {
          if (method !== 'GET') return fail(405, 'method_not_allowed', 'Use /state/{key} to write');
          const prefix = url.searchParams.get('prefix') ?? '';
          return json({ keys: await service.list({ artifactId: id, scope, prefix, principal: principal.id, artifactShared }) });
        }

        const key = decodeURIComponent(stateRoute[2]);
        if (method === 'GET') {
          const entry = await service.read({ artifactId: id, scope, key, principal: principal.id, artifactShared });
          return entry === null ? fail(404, 'not_found', 'No such key') : json(entry);
        }
        if (method === 'PUT') {
          const body = await readJson(request);
          const written = await service.write({
            artifactId: id,
            scope,
            key,
            value: text(body, 'value'),
            principal: principal.id,
            artifactShared,
            ...('expectRev' in body ? { expectRev: body.expectRev === null ? null : Number(body.expectRev) } : {}),
          });
          return json(written, 201);
        }
        if (method === 'DELETE') {
          const removed = await service.remove({ artifactId: id, scope, key, principal: principal.id });
          return removed ? json({ ok: true }) : fail(404, 'not_found', 'No such key');
        }
        return fail(405, 'method_not_allowed', 'GET, PUT or DELETE');
      }

      /**
       * Access codes. Issuing is an owner action; checking is called by the host's gate with the
       * visitor's own digits, so it takes no bearer and lives on the artifacts host, not here —
       * but the use case is shared, which is why it is exported from the application layer.
       */
      /**
       * Access requests. The list and the decisions are owner actions; a visitor records one on the
       * artifacts host (which has no bearer), and it shows up here.
       */
      const requestsRoute = /^\/api\/artifacts\/([^/]+)\/access\/requests(?:\/(approve|deny))?$/.exec(path);
      if (requestsRoute?.[1]) {
        const id = requestsRoute[1];
        if (!deps.requests) return fail(501, 'unsupported', 'This deployment does not take access requests');
        if (!requestsRoute[2] && method === 'GET') {
          const status = url.searchParams.get('status');
          const rows = await deps.requests.list(id, {
            ...(status === 'pending' || status === 'approved' || status === 'denied' ? { status } : {}),
          });
          // Owner-scoped: the caller must own the artifact to see who asked.
          const meta = await getArtifactMeta(deps, asArtifactId(id));
          if (meta.owner !== principal.id) return fail(403, 'forbidden', 'That artifact belongs to someone else');
          return json({ requests: rows });
        }
        if (method !== 'POST') return fail(405, 'method_not_allowed', 'GET or POST');
        const body = await readJson(request);
        if (requestsRoute[2] === 'approve') {
          const result = await approveAccessRequest(
            deps,
            {
              id,
              owner: principal.id,
              email: text(body, 'email'),
              role: (typeof body.role === 'string' ? body.role : 'viewer') as never,
              ...(typeof body.transaction === 'string' ? { transaction: body.transaction } : {}),
              ...(typeof body.grantedBy === 'string' ? { grantedBy: body.grantedBy } : {}),
              ...(typeof body.artifactTitle === 'string' ? { artifactTitle: body.artifactTitle } : {}),
              ...(typeof body.artifactUrl === 'string' ? { artifactUrl: body.artifactUrl } : {}),
            },
            deps.sender,
          );
          return json(result);
        }
        if (requestsRoute[2] === 'deny') {
          return json(await denyAccessRequest(deps, { id, owner: principal.id, email: text(body, 'email') }));
        }
        return fail(404, 'not_found', 'No such route');
      }

      const codesRoute = /^\/api\/artifacts\/([^/]+)\/access\/codes(?:\/verify)?$/.exec(path);
      if (codesRoute?.[1]) {
        const id = codesRoute[1];
        const verifying = path.endsWith('/verify');
        if (method !== 'POST') return fail(405, 'method_not_allowed', 'POST only');
        const body = await readJson(request);
        if (verifying) {
          const result = await checkCode(deps, {
            id,
            email: text(body, 'email'),
            code: text(body, 'code'),
          });
          return json(result);
        }
        const result = await requestCode(
          deps,
          {
            id,
            owner: principal.id,
            email: text(body, 'email'),
            transaction: text(body, 'transaction'),
            ...(typeof body.artifactTitle === 'string' ? { artifactTitle: body.artifactTitle } : {}),
            ...(typeof body.artifactUrl === 'string' ? { artifactUrl: body.artifactUrl } : {}),
            ...(typeof body.ttlSeconds === 'number' ? { ttlSeconds: body.ttlSeconds } : {}),
          },
          deps.sender,
        );
        return json(result, 202);
      }

      /**
       * Who was invited, and what happened afterwards (ADR 0009). A person's own row is the whole point:
       * an owner asking "did Jay open it" gets one answer, not a mail dashboard.
       */
      const invitesRoute = /^\/api\/artifacts\/([^/]+)\/invites$/.exec(path);
      if (invitesRoute?.[1]) {
        if (method === 'POST') {
          const body = await readJson(request);
          const result = await sendInvite(deps, {
            id: invitesRoute[1],
            owner: principal.id,
            email: body.email,
            transaction: text(body, 'transaction'),
            ...('role' in body ? { role: body.role } : {}),
            ...(typeof body.message === 'string' ? { message: body.message } : {}),
            ...(typeof body.sharerName === 'string' ? { sharerName: body.sharerName } : {}),
            ...(typeof body.artifactTitle === 'string' ? { artifactTitle: body.artifactTitle } : {}),
            ...(typeof body.artifactUrl === 'string' ? { artifactUrl: body.artifactUrl } : {}),
            ...(typeof body.ttlSeconds === 'number' ? { ttlSeconds: body.ttlSeconds } : {}),
          });
          return json(result, result.delivery === 'sent' ? 202 : 200);
        }
        if (method !== 'GET') return fail(405, 'method_not_allowed', 'GET or POST');
        const email = url.searchParams.get('email') ?? undefined;
        const limitParam = Number(url.searchParams.get('limit'));
        return json({
          invites: await listInvites(deps, {
            id: invitesRoute[1],
            owner: principal.id,
            ...(email ? { email } : {}),
            ...(Number.isFinite(limitParam) && limitParam > 0 ? { limit: limitParam } : {}),
          }),
        });
      }

      const artifact = /^\/api\/artifacts\/([^/]+)(?:\/(share|comments|access))?$/.exec(path);

      const embed = embeds && /^\/api\/artifacts\/([^/]+)\/embeds(?:\/([^/]+))?$/.exec(path);
      if (embed && embed[1]) {
        const id = embed[1];
        const grantId = embed[2];
        if (grantId) {
          if (method !== 'DELETE') return fail(405, 'method_not_allowed', 'Use DELETE to revoke an embed grant');
          return (await revokeEmbedGrant(deps, id, principal.id, grantId))
            ? json({ revoked: true })
            : fail(404, 'not_found', 'No such embed grant');
        }
        if (method === 'GET') return json({ grants: await listEmbedGrants(deps, id, principal.id) });
        if (method === 'POST') {
          const body = await readJson(request);
          const { grant, token } = await createEmbedGrant(deps, id, principal.id, {
            origins: body.origins,
            version: body.version,
            ttlSeconds: body.ttlSeconds,
          });
          return json({ grant, path: `/e/${grant.artifactId}/${grant.id}/${token}` }, 201);
        }
        return fail(405, 'method_not_allowed', 'Use GET or POST to list or create embed grants');
      }

      if (artifact?.[1]) {
        const id = artifact[1];
        const sub = artifact[2];

        if (sub === 'share') {
          if (method === 'POST') {
            const body = await readJson(request).catch(() => ({}) as Record<string, unknown>);
            const { token, passwordProtected } = await shareArtifact(deps, {
              id,
              by: principal.id,
              ...(body.rotate === true ? { rotate: true } : {}),
              ...(body.password === undefined ? {} : { password: body.password as string | null }),
            });
            return json({ id, shareUrl: `${base}/s/${token}`, passwordProtected });
          }
          if (method === 'DELETE') {
            const meta = await unshareArtifact(deps, { id, by: principal.id });
            return json(view(meta, base));
          }
        }

        if (sub === 'access') {
          if (method === 'GET') return json(await getAccessSettings(deps, id, principal.id));
          if (method === 'PUT') {
            const body = await readJson(request);
            const updated = await setAccessSettings(deps, {
              id,
              owner: principal.id,
              settings: body.settings,
              expectRev: body.expectRev === null || body.expectRev === undefined ? null : Number(body.expectRev),
            });
            return json(updated ?? { settings: null });
          }
          return fail(405, 'method_not_allowed', 'GET or PUT');
        }

        if (sub === 'comments') {
          const ownerArtifact = await getArtifact(deps, id);
          if (ownerArtifact.meta.owner !== principal.id) return fail(403, 'forbidden', 'That artifact belongs to someone else');
          if (method === 'GET') {
            const anchors = url.searchParams.get('anchors');
            let refs: { id: string; kind: string; text: string }[] | null = null;
            if (anchors) {
              try {
                const parsed: unknown = JSON.parse(anchors);
                if (!Array.isArray(parsed) || parsed.length > 1500 || !parsed.every(value =>
                  typeof value === 'object' && value !== null &&
                  typeof value.id === 'string' && value.id.length <= 200 &&
                  typeof value.kind === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(value.kind) &&
                  typeof value.text === 'string' && value.text.length <= 160)) {
                  return fail(400, 'invalid', 'Supply at most 1500 bounded anchor references');
                }
                refs = parsed;
              } catch { return fail(400, 'invalid', 'Anchors must be a JSON array'); }
            }
            const threads = await listThreads(deps, {
              artifactId: id,
              anchors: refs,
            });
            return json({ threads });
          }
          if (method === 'POST') {
            const body = await readJson(request);
            if ((body.anchorId != null && (typeof body.anchorId !== 'string' || body.anchorId.length > 200)) ||
                (body.anchorText != null && (typeof body.anchorText !== 'string' || body.anchorText.length > 160))) {
              return fail(400, 'invalid', 'Comment anchor exceeds its limits');
            }
            const meta = await getArtifact(deps, id);
            const version = body.version ?? meta.meta.version;
            if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1) return fail(400, 'invalid', 'A positive integer version is required');
            await getArtifact(deps, id, version);
            const thread = await openThread(deps, {
              artifactId: id,
              anchorId: typeof body.anchorId === 'string' ? body.anchorId : null,
              anchorText: typeof body.anchorText === 'string' ? body.anchorText : null,
              version,
              authorId: principal.id,
              authorName: principal.id,
              body: text(body, 'body'),
            });
            return json(thread, 201);
          }
        }

        if (!sub) {
          if (method === 'GET') {
            const version = url.searchParams.get('version');
            const read = await getArtifact(deps, id, version ? Number(version) : undefined);
            if (read.meta.owner !== principal.id) return fail(403, 'forbidden', 'That artifact belongs to someone else');
            return json({ ...view(read.meta, base), html: read.html });
          }
          if (method === 'PATCH') {
            const body = await readJson(request);
            const meta = await updateArtifact(deps, {
              id,
              by: principal.id,
              expectedVersion: Number(body.expectedVersion),
              ...(typeof body.html === 'string' ? { html: body.html } : {}),
              ...(Array.isArray(body.edits) ? { edits: body.edits as { oldStr: string; newStr: string }[] } : {}),
              ...(typeof body.title === 'string' ? { title: body.title } : {}),
              ...(typeof body.description === 'string' ? { description: body.description } : {}),
              ...('capabilities' in body ? { capabilities: body.capabilities } : {}),
              ...('contract' in body ? { contract: body.contract } : {}),
              ...(body.normalize === true ? { normalize: true } : {}),
            });
            return json(view(meta, base));
          }
          if (method === 'DELETE') {
            const result = await deleteArtifact(deps, { id, by: principal.id });
            return json({ id, deleted: true, ...result });
          }
        }
      }

      const comment = /^\/api\/comments\/([^/]+)(\/replies)?$/.exec(path);
      if (comment?.[1]) {
        const storedThread = await deps.comments.getThread(comment[1] as Parameters<typeof deps.comments.getThread>[0]);
        if (!storedThread) return fail(404, 'not_found', 'No such comment thread');
        const ownerArtifact = await getArtifact(deps, storedThread.artifactId);
        if (ownerArtifact.meta.owner !== principal.id) return fail(403, 'forbidden', 'That artifact belongs to someone else');
        if (comment[2] === '/replies' && method === 'POST') {
          const body = await readJson(request);
          const thread = await replyToThread(deps, {
            threadId: comment[1],
            authorId: principal.id,
            authorName: principal.id,
            body: text(body, 'body'),
          });
          return json(thread, 201);
        }
        if (!comment[2] && method === 'PATCH') {
          const body = await readJson(request);
          const status = body.status === 'resolved' ? 'resolved' : 'open';
          return json(await setThreadStatus(deps, { threadId: comment[1], status }));
        }
      }

      return fail(404, 'not_found', `No route for ${method} ${path}`, { routes });
    } catch (error) {
      return errorResponse(error);
    }
  };

  return Object.assign(handler, { routes });
}

export function view(meta: { id: string; title: string; description: string; version: number; versions: readonly { version: number; bytes: number; createdAt: string }[]; shareToken: string | null; sharePasswordHash?: string | undefined; capabilities?: Record<string, unknown> | undefined; contract?: string | null | undefined }, base: string) {
  return {
    id: meta.id,
    title: meta.title,
    description: meta.description,
    version: meta.version,
    versions: meta.versions.map((v) => ({ version: v.version, bytes: v.bytes, createdAt: v.createdAt })),
    url: `${base}/v/${meta.id}`,
    shareUrl: meta.shareToken ? `${base}/s/${meta.shareToken}` : null,
    passwordProtected: Boolean(meta.sharePasswordHash),
    capabilities: meta.capabilities ?? {},
    contract: meta.contract ?? null,
  };
}

async function readJson(request: Request): Promise<Record<string, unknown>> {
  const body = (await request.json().catch(() => null)) as unknown;
  if (!body || typeof body !== 'object') throw new DomainError('invalid', 'Expected a JSON object body');
  return body as Record<string, unknown>;
}

function text(body: Record<string, unknown>, key: string): string {
  const value = body[key];
  if (typeof value !== 'string' || value.trim().length === 0) throw new DomainError('invalid', `${key} is required`);
  return value;
}

/** Scalar's CDN renderer over our OpenAPI document — the docs page is a 40-line HTML file. */
function scalarDocs(): Response {
  return new Response(
    `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Artifact Kit API</title>
  <style>body{margin:0;font:14px/1.5 ui-sans-serif,system-ui,sans-serif}</style>
</head>
<body>
  <script id="api-reference" data-url="/openapi.json"></script>
  <script src="https://cdn.jsdelivr.net/npm/@scalar/api-reference"></script>
</body>
</html>`,
    { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'private, no-store' } },
  );
}

