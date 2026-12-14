/**
 * Driving adapter: the MCP tool surface. Framework-free on purpose — `createArtifactTools` returns
 * plain specs and handlers, so it can be mounted on the official MCP SDK, on an existing internal
 * MCP server, or driven directly from a test.
 *
 * Ownership comes from the authenticated principal, never from an argument the model supplies.
 */

import {
  deleteArtifact,
  getArtifact,
  listArtifacts,
  publishArtifact,
  shareArtifact,
  unshareArtifact,
  updateArtifact,
  toCode,
  type Deps,
} from '../application/artifacts.ts';
import { createStateService } from '../application/state.ts';
import { searchVersions, validateQuery, validateLimit, validateArtifactId, REGEX_UNSUPPORTED, SEARCH_BOUNDS } from '../application/search.ts';
import { mintUploadTicket } from '../application/upload.ts';
import { withDefaultActivity } from '../application/events.ts';
import { createCapabilityService } from '../application/capabilities/service.ts';
import { dbActorOf } from '../application/capabilities/db.ts';
import { isLevel } from '../domain/level/level.ts';
import { DEFAULT_LIMITS, type Limits } from '../domain/policy/contract.ts';
import { DomainError } from '../domain/errors.ts';
import type { ArtifactMeta } from '../domain/artifact/artifact.ts';
import { readUsage, type UsageProvider } from './usage.ts';
import { restoreVersion, resolveReviewThread, getReviewSnapshot, getReviewComments, postReviewReply, pollReviewEvents } from '../application/review.ts';
import { ARTIFACT_REVIEW_URI } from './review-uri.ts';
import type { AuthPolicy, AuthContext, Principal } from './auth.ts';

export interface ToolSpec {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  /** JSON Schema, as MCP expects it. */
  readonly inputSchema: Record<string, unknown>;
  readonly annotations?: Record<string, boolean>;
  readonly _meta?: Record<string, unknown>;
}

export interface ToolResult {
  readonly content: { readonly type: 'text'; readonly text: string }[];
  readonly isError?: boolean;
  readonly structuredContent?: Record<string, unknown>;
  readonly _meta?: Record<string, unknown>;
}

export interface ArtifactTools {
  readonly specs: readonly ToolSpec[];
  call(name: string, args: Record<string, unknown>, context?: AuthContext): Promise<ToolResult>;
}

export interface ToolOptions {
  readonly auth: AuthPolicy;
  readonly limits?: Limits;
  /** Public base URL used to build the links returned to the agent. */
  readonly baseUrl?: string;
  /** Enable inline review after mounting the MCP App resource on this host. */
  readonly reviewApp?: boolean;
  /** Explicit opt-ins so existing read-only tool mounts never gain mutations. */
  readonly restore?: boolean;
  readonly resolveComments?: boolean;
  readonly usage?: UsageProvider;
}

const ARTIFACT_ID = { type: 'string', description: 'Artifact id, e.g. art_1a2b3c4d5e6f7g8h' } as const;

const ID_FIELDS = { type: 'object', required: ['id'], additionalProperties: false } as const;
const POSITIVE_INTEGER = { type: 'integer', minimum: 1 } as const;
const CURSOR = { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER } as const;

const SPECS: readonly ToolSpec[] = [
  {
    name: 'artifact_upgrade', title: 'Review upgrade options',
    description: 'When the user asks to upgrade, return the owner billing page. No charges or changes. Never request payment details in chat.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'artifact_usage', title: 'Check artifact allowance',
    description: 'Read the current creation allowance. Only the owner can approve billing on the host site. Never request payment details in chat.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'artifact_restore', title: 'Restore a version',
    description: 'Confirm with the owner before copying earlier HTML into a new version at existing links. Pass the current version as expectedVersion.',
    inputSchema: { ...ID_FIELDS, required: ['id', 'version', 'expectedVersion'],
      properties: { id: ARTIFACT_ID, version: POSITIVE_INTEGER, expectedVersion: POSITIVE_INTEGER } },
  },
  {
    name: 'artifact_comment_resolve', title: 'Resolve or reopen a thread',
    description: 'Set resolved to true to close a thread or false to reopen. Replies are preserved.',
    inputSchema: { ...ID_FIELDS, required: ['id', 'threadId', 'resolved'],
      properties: { id: ARTIFACT_ID, threadId: { type: 'string' }, resolved: { type: 'boolean' } } },
  },
  {
    name: 'artifact_publish',
    title: 'Publish an artifact',
    description:
      'Publish one self-contained HTML page as a versioned artifact and return its id. Inline all CSS, ' +
      'JavaScript, images and fonts; libraries may load from a CDN allowlist. The page cannot make network ' +
      'calls at view time, so anything it shows must ship inside the file.',
    inputSchema: {
      type: 'object',
      required: ['title', 'html'],
      properties: {
        title: { type: 'string', description: 'Short human title (max 120 characters)' },
        html: { type: 'string', description: 'One complete HTML document' },
        description: { type: 'string', description: 'Optional one-line summary (max 500 characters)' },
        capabilities: {
          type: 'object',
          description:
            'Runtime capabilities the page uses, keyed by name: { "db": {}, "user": { "scopes": ["profile"] } }. ' +
            'Names this kit serves: user, db, artifact (alias self), comments, permissions, downloads. ' +
            'Unknown names and bad config are refused with the reason.',
          additionalProperties: true,
        },
        contract: { type: 'string', description: 'Pin the runtime contract the page was written against, e.g. "claude-0.2.75", or "latest".' },
        normalize: {
          type: 'boolean',
          description:
            'Opt in: if html is a fragment (a <title>, <style>, markup, <script>; no doctype), wrap it into a complete document with the standard skeleton. A complete document is never changed.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'artifact_update',
    title: 'Update an artifact',
    description:
      'Add a new version. Pass either the whole new html or a list of ordered literal edits. ' +
      'expectedVersion is required: read the artifact first and pass the version you saw — a stale value is ' +
      'refused rather than overwriting someone else.',
    inputSchema: {
      type: 'object',
      required: ['id', 'expectedVersion'],
      properties: {
        id: ARTIFACT_ID,
        expectedVersion: { type: 'number', description: 'The version you read' },
        html: { type: 'string', description: 'Replacement document (omit when using edits)' },
        edits: {
          type: 'array',
          description: 'Ordered literal replacements; each oldStr must match exactly once',
          items: {
            type: 'object',
            required: ['oldStr', 'newStr'],
            properties: { oldStr: { type: 'string' }, newStr: { type: 'string' } },
            additionalProperties: false,
          },
        },
        title: { type: 'string' },
        description: { type: 'string' },
        capabilities: {
          type: 'object',
          description:
            'Omit to keep the stored capabilities. {} clears them. A non-empty object is the FULL new set, not a merge.',
          additionalProperties: true,
        },
        contract: { type: 'string', description: 'Re-pin the runtime contract; omit to keep it.' },
        normalize: {
          type: 'boolean',
          description:
            'Opt in: if html is a fragment (a <title>, <style>, markup, <script>; no doctype), wrap it into a complete document with the standard skeleton. A complete document is never changed.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'artifact_upload_url',
    title: 'Get a one-time upload URL',
    description:
      'For a page or data seed too large to pass through your context: returns a short-lived, single-use URL ' +
      'that accepts the HTML as the body of a PUT (curl -T page.html "<url>"), then publishes or updates exactly as ' +
      'artifact_publish / artifact_update would, with the same version guard and permission checks. The ticket is ' +
      'scoped to one artifact and one operation, expires in minutes, and is capped at the page size limit.',
    inputSchema: {
      type: 'object',
      required: ['operation'],
      properties: {
        operation: { type: 'string', enum: ['publish', 'update'] },
        title: { type: 'string', description: 'Required for publish; optional new title for update' },
        id: { type: 'string', description: 'Required for update: the artifact id' },
        expectedVersion: { type: 'number', description: 'Required for update: the version you read' },
        description: { type: 'string' },
        capabilities: { type: 'object', description: 'As artifact_publish; fixed now, not by the uploader', additionalProperties: true },
        contract: { type: 'string' },
        normalize: { type: 'boolean', description: 'Wrap an HTML fragment into a complete document on arrival' },
        ttlSeconds: { type: 'number', description: 'Default 300, max 900' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'artifact_get',
    title: 'Read an artifact',
    description: 'Return an artifact’s metadata and its HTML (current version, or a named one).',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: { id: ARTIFACT_ID, version: { type: 'number', description: 'Defaults to current' } },
      additionalProperties: false,
    },
  },
  {
    name: 'artifact_list',
    title: 'List artifacts',
    description: 'List the artifacts you own, newest first.',
    inputSchema: {
      type: 'object',
      properties: { limit: { type: 'number', description: 'Default 20, max 100' } },
      additionalProperties: false,
    },
  },
  {
    name: 'artifact_search',
    title: 'Search artifact versions',
    description:
      'Search the text of every version you own, including versions that are no longer current. ' +
      'Every whitespace-separated term must appear, case-insensitively; one result per matching version, ' +
      'with a plain-text snippet. Pass artifactId to search one artifact: the answer then also carries a ' +
      'history summary (which versions said this, ascending, and whether the current one does). Matching ' +
      'is linear and exact text search; regex is not available. Bounded: at most 50 artifacts, 200 ' +
      'versions, 4 MB of HTML and 50 matches per call — 200 matches when artifactId names one artifact — ' +
      'and a truncated flag says a bound stopped the walk.',
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['query'],
      properties: {
        query: { type: 'string', description: 'Text to find; every whitespace-separated term must appear' },
        artifactId: { type: 'string', description: 'Search one artifact instead of everything you own' },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: SEARCH_BOUNDS.maxVersions,
          description: 'Matches to return. Default and max 50 across artifacts, or 200 when artifactId names one',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'artifact_review',
    title: 'Preview an artifact',
    description: 'Show an owned artifact version as a private static snapshot in clients that support MCP Apps.',
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: { ...ID_FIELDS, properties: { id: ARTIFACT_ID, version: POSITIVE_INTEGER } },
  },
  {
    name: 'artifact_comments',
    title: 'Read artifact comments',
    description: 'Read comment threads, anchored quotes, and recent replies. Pass threadId to page through all replies in one thread.',
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: { ...ID_FIELDS, properties: {
      id: ARTIFACT_ID, offset: CURSOR, threadId: { type: 'string' },
    } },
  },
  {
    name: 'artifact_comment_reply',
    title: 'Post a reply to a comment',
    description: 'Post a reply as the signed-in user. Use only when the user confirms the exact text to post.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: { ...ID_FIELDS, required: ['id', 'threadId', 'body'], properties: {
      id: ARTIFACT_ID, threadId: { type: 'string' }, body: { type: 'string', minLength: 1, maxLength: 4000 },
    } },
  },
  {
    name: 'artifact_events',
    title: 'Read artifact events',
    description: 'Poll an owned artifact’s event log. Pass the returned cursor as after on the next call. A full page can have more events.',
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: { ...ID_FIELDS, properties: {
      id: ARTIFACT_ID, after: CURSOR, limit: { type: 'integer', minimum: 1, maximum: 100 },
    } },
  },
  {
    name: 'artifact_share',
    title: 'Share an artifact',
    description:
      'Return a public link that shows the current version to anyone, no login. Sharing twice returns the ' +
      'same link; rotate=true replaces it and kills the old one. Set password (4-128 characters) to require a ' +
      'passphrase as well: the link then shows a password page until it is entered, and the password is never ' +
      'returned by any tool. On an already-shared artifact, rotating keeps the passphrase, sending a new one ' +
      'replaces it, and password: "" removes it.',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: ARTIFACT_ID,
        rotate: { type: 'boolean' },
        password: {
          type: 'string',
          anyOf: [{ const: '' }, { minLength: 4, maxLength: 128 }],
          description: 'Passphrase required before the link serves the page. Omit to leave the current one alone; "" removes it.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'artifact_unshare',
    title: 'Revoke a share link',
    description: 'Kill the artifact’s public link.',
    inputSchema: { type: 'object', required: ['id'], properties: { id: ARTIFACT_ID }, additionalProperties: false },
  },
  {
    name: 'artifact_state_get',
    title: 'Read artifact state',
    description:
      'Read one state key a page keeps (the window.storage equivalent). shared=true reads the scope everyone ' +
      'who can see the artifact shares; the artifact must have a share link for that.',
    inputSchema: {
      type: 'object',
      required: ['id', 'key'],
      properties: { id: ARTIFACT_ID, key: { type: 'string' }, shared: { type: 'boolean' } },
      additionalProperties: false,
    },
  },
  {
    name: 'artifact_state_set',
    title: 'Write artifact state',
    description:
      'Write a state key. Values are strings (JSON-encode structured data). expectRev makes the write conditional: ' +
      'a number means compare-and-set, null means create only. Caps: 256 KB a value, 20 MB an artifact.',
    inputSchema: {
      type: 'object',
      required: ['id', 'key', 'value'],
      properties: {
        id: ARTIFACT_ID,
        key: { type: 'string' },
        value: { type: 'string' },
        shared: { type: 'boolean' },
        expectRev: { type: ['number', 'null'] },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'artifact_state_list',
    title: 'List artifact state keys',
    description: 'List the keys of one scope, optionally filtered by prefix.',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: { id: ARTIFACT_ID, prefix: { type: 'string' }, shared: { type: 'boolean' } },
      additionalProperties: false,
    },
  },
  {
    name: 'artifact_data',
    title: 'Read and write an artifact\'s database',
    description:
      'Read and write the documents a page keeps with its `db` capability, as you (the owner), under the same ' +
      'access rules the page sees. Paths alternate collection/doc: even segment count = document, odd = collection. ' +
      'Actions: get (collection + doc_id, or path), list (collection), query (collection + query {where, orderBy, ' +
      'limit, cursor}), set (replace), update (merge; {"__delete__": true} removes a field), str_replace (one literal ' +
      'in one string field, must match once), delete, batch (ops, at most 50; planned first so a bad op applies ' +
      'nothing). if_version pins a write to the version you read (null = create only); a stale pin is a conflict ' +
      'carrying the current version. as_level narrows what you can do (view, interact, admin) and never raises it. ' +
      '`data/users/<id>/` is private to that person even from you. out_dir saves a read\'s JSON to a file instead of returning it.',
    inputSchema: {
      type: 'object',
      required: ['id', 'action'],
      properties: {
        id: ARTIFACT_ID,
        action: { type: 'string', enum: ['get', 'list', 'query', 'set', 'update', 'str_replace', 'delete', 'batch'] },
        collection: { type: 'string', description: 'Collection path (odd segments), e.g. roles' },
        doc_id: { type: 'string', description: 'Document id within the collection' },
        path: { type: 'string', description: 'A full document path (even segments); instead of collection + doc_id' },
        data: { type: 'object', description: 'Document body for set / update' },
        query: { type: 'object', description: '{ where: [{field, op, value}], orderBy: {field, dir}, limit, cursor }' },
        if_version: { type: ['number', 'null'], description: 'Only write if the document is at this version; null means only if absent' },
        field: { type: 'string', description: 'str_replace: the string field (dotted path allowed)' },
        old_str: { type: 'string' },
        new_str: { type: 'string' },
        ops: {
          type: 'array',
          description: 'batch: [{ op: set|update|delete, path, data?, if_version? }], at most 50',
          items: { type: 'object' },
        },
        as_level: { type: 'string', enum: ['view', 'interact', 'admin', 'owner'], description: 'Act at a lower level to test what that viewer can do' },
        out_dir: { type: 'string', description: 'Write a get/list/query result to <out_dir>/<name>.json and return the path' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'webhook_subscribe',
    title: 'Subscribe to artifact events',
    description:
      'Create a webhook subscription for events on your artifacts. https only. The signing secret is returned ' +
      'once here and never again; rotate it with the API if it leaks.',
    inputSchema: {
      type: 'object',
      required: ['url'],
      properties: {
        url: { type: 'string' },
        kinds: { type: 'array', items: { type: 'string' } },
        artifactIds: { type: 'array', items: { type: 'string' } },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'webhook_list',
    title: 'List webhook subscriptions',
    description: 'List your webhook subscriptions, with their cursors and pending retries.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'webhook_delete',
    title: 'Remove a webhook subscription',
    description: 'Delete one of your webhook subscriptions.',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: { id: { type: 'string' } },
      additionalProperties: false,
    },
  },
  {
    name: 'artifact_delete',
    title: 'Delete an artifact',
    description: 'Delete an artifact, every version of it, and its share link. Irreversible.',
    inputSchema: { type: 'object', required: ['id'], properties: { id: ARTIFACT_ID }, additionalProperties: false },
  },
];

export function createArtifactTools(input: Deps, options: ToolOptions): ArtifactTools {
  const deps = withDefaultActivity(input);
  const base = (options.baseUrl ?? '').replace(/\/$/, '');
  const link = (path: string) => (base ? `${base}${path}` : path);

  const view = (meta: ArtifactMeta) => ({
    id: meta.id,
    title: meta.title,
    description: meta.description,
    version: meta.version,
    versions: meta.versions.map((v) => ({ version: v.version, bytes: v.bytes, createdAt: v.createdAt })),
    shareUrl: meta.shareToken ? link(`/s/${meta.shareToken}`) : null,
    passwordProtected: Boolean(meta.sharePasswordHash),
    url: link(`/v/${meta.id}`),
    capabilities: meta.capabilities ?? {},
    contract: meta.contract ?? null,
  });

  const handler = async (
    name: string,
    args: Record<string, unknown>,
    principal: Principal,
  ): Promise<unknown> => {
    switch (name) {
      case 'artifact_upgrade':
      case 'artifact_usage':
        if (!options.usage || Object.keys(args).length) throw new DomainError('invalid', 'Expected no arguments');
        try { return await readUsage(options.usage, principal.id); }
        catch { throw new DomainError('unsupported', 'Allowance unavailable'); }
      case 'artifact_restore':
        return restoreVersion(deps, str(args, 'id'), principal.id, num(args, 'version'), num(args, 'expectedVersion'));
      case 'artifact_comment_resolve':
        if (typeof args.resolved !== 'boolean') throw new DomainError('invalid', 'Pass a boolean resolved value');
        return resolveReviewThread(deps, str(args, 'id'), principal.id, str(args, 'threadId'), args.resolved);
      case 'artifact_publish': {
        const { meta } = await publishArtifact(deps, {
          title: str(args, 'title'),
          html: str(args, 'html'),
          ...(typeof args.description === 'string' ? { description: args.description } : {}),
          ...('capabilities' in args ? { capabilities: args.capabilities } : {}),
          ...('contract' in args ? { contract: args.contract } : {}),
          ...(args.normalize === true ? { normalize: true } : {}),
          owner: principal.id,
        });
        return view(meta);
      }
      case 'artifact_update': {
        const meta = await updateArtifact(deps, {
          id: str(args, 'id'),
          by: principal.id,
          expectedVersion: num(args, 'expectedVersion'),
          ...(typeof args.html === 'string' ? { html: args.html } : {}),
          ...(Array.isArray(args.edits) ? { edits: args.edits as { oldStr: string; newStr: string }[] } : {}),
          ...(typeof args.title === 'string' ? { title: args.title } : {}),
          ...(typeof args.description === 'string' ? { description: args.description } : {}),
          ...('capabilities' in args ? { capabilities: args.capabilities } : {}),
          ...('contract' in args ? { contract: args.contract } : {}),
          ...(args.normalize === true ? { normalize: true } : {}),
        });
        return view(meta);
      }
      case 'artifact_upload_url': {
        const minted = await mintUploadTicket(deps, {
          operation: str(args, 'operation') as 'publish' | 'update',
          by: principal.id,
          ...(typeof args.id === 'string' ? { id: args.id } : {}),
          ...(typeof args.title === 'string' ? { title: args.title } : {}),
          ...(typeof args.description === 'string' ? { description: args.description } : {}),
          ...('capabilities' in args ? { capabilities: args.capabilities } : {}),
          ...('contract' in args ? { contract: args.contract } : {}),
          ...(args.normalize === true ? { normalize: true } : {}),
          ...(typeof args.expectedVersion === 'number' ? { expectedVersion: args.expectedVersion } : {}),
          ...(typeof args.ttlSeconds === 'number' ? { ttlSeconds: args.ttlSeconds } : {}),
        });
        return {
          operation: args.operation,
          method: 'PUT',
          url: link(minted.path),
          expiresAt: new Date(minted.expiresAt * 1000).toISOString(),
          maxBytes: minted.maxBytes,
          singleUse: true,
          hint: 'curl -sS -X PUT -H "content-type: text/html" --data-binary @page.html "<url>"',
        };
      }
      case 'artifact_get': {
        const read = await getArtifact(deps, str(args, 'id'), typeof args.version === 'number' ? args.version : undefined);
        if (read.meta.owner !== principal.id) throw new DomainError('forbidden', 'That artifact belongs to someone else');
        return { ...view(read.meta), html: read.html };
      }
      case 'artifact_list': {
        const limit = Math.min(Math.max(typeof args.limit === 'number' ? args.limit : 20, 1), 100);
        return { artifacts: (await listArtifacts(deps, principal.id, limit)).map(view) };
      }
      case 'artifact_search': {
        // `mode` is no longer in the schema, but old clients may still send it. Refuse rather than
        // silently downgrade: a silent downgrade is exactly how the last surface divergence happened.
        if (args.mode !== undefined && args.mode !== 'text') {
          throw new DomainError('invalid', REGEX_UNSUPPORTED);
        }
        // Same application validators as REST, so the refusals carry the same words. The limit is
        // clamped against the ceiling that applies to this request: one artifact may return its whole
        // corpus, several artifacts stay at the cross-artifact match bound.
        const artifactId = args.artifactId === undefined ? undefined : validateArtifactId(args.artifactId);
        const ceiling = artifactId === undefined ? SEARCH_BOUNDS.maxMatches : SEARCH_BOUNDS.maxVersions;
        const limit = args.limit === undefined ? undefined : validateLimit(args.limit, ceiling);
        return searchVersions(deps, {
          owner: principal.id,
          query: validateQuery(args.query),
          ...(artifactId === undefined ? {} : { artifactId }),
          ...(limit === undefined ? {} : { limit }),
        });
      }
      case 'artifact_comments':
        return getReviewComments(deps, str(args, 'id'), principal.id, integer(args, 'offset', 0) ?? 0,
          args.threadId === undefined ? undefined : str(args, 'threadId'));
      case 'artifact_comment_reply':
        return postReviewReply(deps, str(args, 'id'), principal.id, principal.label || 'Artifact owner',
          str(args, 'threadId'), str(args, 'body'));
      case 'artifact_events':
        return pollReviewEvents(deps, str(args, 'id'), principal.id,
          integer(args, 'after', 0) ?? 0, integer(args, 'limit', 1, 100) ?? 25);
      case 'artifact_share': {
        const { token, passwordProtected } = await shareArtifact(deps, {
          id: str(args, 'id'),
          by: principal.id,
          ...(args.rotate === true ? { rotate: true } : {}),
          ...(args.password === undefined ? {} : { password: args.password as string | null }),
        });
        return { id: str(args, 'id'), shareUrl: link(`/s/${token}`), passwordProtected };
      }
      case 'artifact_unshare': {
        const meta = await unshareArtifact(deps, { id: str(args, 'id'), by: principal.id });
        return view(meta);
      }
      case 'artifact_state_get': {
        if (!deps.state) throw new DomainError('unsupported', 'This deployment has no artifact state store');
        const meta = await getArtifact(deps, str(args, 'id'));
        if (meta.meta.owner !== principal.id) throw new DomainError('forbidden', 'That artifact belongs to someone else');
        const scope = args.shared === true ? ({ kind: 'shared' } as const) : ({ kind: 'personal', principal: principal.id } as const);
        const entry = await createStateService({ state: deps.state, clock: deps.runtime }).read({
          artifactId: meta.meta.id,
          scope,
          key: str(args, 'key'),
          principal: principal.id,
          artifactShared: Boolean(meta.meta.shareToken),
        });
        return entry ?? { key: str(args, 'key'), value: null };
      }
      case 'artifact_state_set': {
        if (!deps.state) throw new DomainError('unsupported', 'This deployment has no artifact state store');
        const meta = await getArtifact(deps, str(args, 'id'));
        if (meta.meta.owner !== principal.id) throw new DomainError('forbidden', 'That artifact belongs to someone else');
        const scope = args.shared === true ? ({ kind: 'shared' } as const) : ({ kind: 'personal', principal: principal.id } as const);
        const written = await createStateService({ state: deps.state, clock: deps.runtime, events: deps.runtime.events }).write({
          artifactId: meta.meta.id,
          scope,
          key: str(args, 'key'),
          value: str(args, 'value'),
          principal: principal.id,
          artifactShared: Boolean(meta.meta.shareToken),
          ...('expectRev' in args ? { expectRev: args.expectRev === null ? null : Number(args.expectRev) } : {}),
        });
        return written;
      }
      case 'artifact_state_list': {
        if (!deps.state) throw new DomainError('unsupported', 'This deployment has no artifact state store');
        const meta = await getArtifact(deps, str(args, 'id'));
        if (meta.meta.owner !== principal.id) throw new DomainError('forbidden', 'That artifact belongs to someone else');
        const scope = args.shared === true ? ({ kind: 'shared' } as const) : ({ kind: 'personal', principal: principal.id } as const);
        return {
          keys: await createStateService({ state: deps.state, clock: deps.runtime }).list({
            artifactId: meta.meta.id,
            scope,
            prefix: typeof args.prefix === 'string' ? args.prefix : '',
            principal: principal.id,
            artifactShared: Boolean(meta.meta.shareToken),
          }),
        };
      }
      case 'artifact_data': {
        const caps = createCapabilityService(deps);
        const db = caps.db;
        if (!db) throw new DomainError('unsupported', 'This deployment has no document store wired for db');
        const asLevel = typeof args.as_level === 'string' ? args.as_level : undefined;
        if (asLevel !== undefined && !isLevel(asLevel)) throw new DomainError('invalid', 'as_level is view, interact, admin or owner');
        // The agent is the principal the auth policy resolved, at whatever level the owner or a grant gives it.
        const ctx = await caps.context({
          artifactId: str(args, 'id'),
          principal: { id: principal.id, guest: false },
          ...(asLevel ? { asLevel } : {}),
        });
        const actor = dbActorOf(ctx);
        const docPath = (): string =>
          typeof args.path === 'string' && args.path !== ''
            ? args.path
            : `${str(args, 'collection')}/${str(args, 'doc_id')}`;
        const pin = 'if_version' in args ? { ifVersion: args.if_version === null ? null : num(args, 'if_version') } : {};
        const action = str(args, 'action');
        let result: unknown;
        switch (action) {
          case 'get':
            result = await db.get(actor, docPath());
            break;
          case 'list':
            result = await db.query(actor, str(args, 'collection'));
            break;
          case 'query':
            result = await db.query(actor, str(args, 'collection'), args.query);
            break;
          case 'set':
            result = await db.set(actor, docPath(), args.data, pin);
            break;
          case 'update':
            result = await db.update(actor, docPath(), args.data, pin);
            break;
          case 'str_replace':
            result = await db.strReplace(actor, docPath(), { field: str(args, 'field'), oldStr: str(args, 'old_str'), newStr: typeof args.new_str === 'string' ? args.new_str : '' }, pin);
            break;
          case 'delete':
            result = await db.delete(actor, docPath(), typeof pin.ifVersion === 'number' ? { ifVersion: pin.ifVersion } : {});
            break;
          case 'batch': {
            if (!Array.isArray(args.ops)) throw new DomainError('invalid', 'ops is an array of { op, path, data?, if_version? }');
            result = await db.batch(
              actor,
              args.ops.map((raw) => {
                const o = raw as { op?: string; path?: string; data?: unknown; if_version?: unknown };
                if ((o.op !== 'set' && o.op !== 'update' && o.op !== 'delete') || typeof o.path !== 'string') {
                  throw new DomainError('invalid', 'Each op is { op: set|update|delete, path, data?, if_version? }');
                }
                const v = o.if_version;
                return o.op === 'delete'
                  ? { op: 'delete' as const, path: o.path, ...(typeof v === 'number' ? { ifVersion: v } : {}) }
                  : { op: o.op, path: o.path, data: o.data, ...(v === undefined ? {} : { ifVersion: v === null ? null : Number(v) }) };
              }),
            );
            break;
          }
          default:
            throw new DomainError('invalid', `Unknown action "${action}"; use get, list, query, set, update, str_replace, delete or batch`);
        }
        if (typeof args.out_dir === 'string' && (action === 'get' || action === 'list' || action === 'query')) {
          const { mkdir, writeFile } = await import('node:fs/promises');
          const { join } = await import('node:path');
          await mkdir(args.out_dir, { recursive: true });
          const name = (typeof args.collection === 'string' ? args.collection : docPath()).replace(/[^A-Za-z0-9._-]+/g, '_');
          const file = join(args.out_dir, `${name}.json`);
          await writeFile(file, JSON.stringify(result, null, 2), 'utf8');
          return { saved: file, count: Array.isArray((result as { docs?: unknown[] }).docs) ? (result as { docs: unknown[] }).docs.length : 1 };
        }
        return result;
      }
      case 'webhook_subscribe': {
        if (!deps.webhooks) throw new DomainError('unsupported', 'This deployment has no webhook delivery');
        return deps.webhooks.create({
          ownerId: principal.id,
          url: str(args, 'url'),
          ...('kinds' in args ? { kinds: args.kinds } : {}),
          ...('artifactIds' in args ? { artifactIds: args.artifactIds } : {}),
        });
      }
      case 'webhook_list': {
        if (!deps.webhooks) throw new DomainError('unsupported', 'This deployment has no webhook delivery');
        return { subscriptions: await deps.webhooks.list(principal.id) };
      }
      case 'webhook_delete': {
        if (!deps.webhooks) throw new DomainError('unsupported', 'This deployment has no webhook delivery');
        return { id: str(args, 'id'), deleted: await deps.webhooks.remove(str(args, 'id'), principal.id) };
      }
      case 'artifact_delete': {
        const result = await deleteArtifact(deps, { id: str(args, 'id'), by: principal.id });
        return { id: str(args, 'id'), deleted: true, ...result };
      }
      default:
        throw new DomainError('invalid', `Unknown tool: ${name}`);
    }
  };

  const specs = SPECS.filter(({ name }) =>
    (name !== 'artifact_events' || deps.events) &&
    (name !== 'artifact_usage' || options.usage) &&
    (name !== 'artifact_upgrade' || options.usage?.billingUrl) &&
    (name !== 'artifact_restore' || options.restore) &&
    (name !== 'artifact_comment_resolve' || options.resolveComments)).map((spec) =>
    options.reviewApp && spec.name === 'artifact_review'
      ? { ...spec, _meta: { ui: { resourceUri: ARTIFACT_REVIEW_URI } } }
      : spec);
  return {
    specs,
    async call(name, args, context = {}) {
      try {
        if (!specs.some((spec) => spec.name === name)) throw new DomainError('invalid', `Unknown tool: ${name}`);
        const principal = await options.auth.authenticate(context);
        if (name === 'artifact_review') {
          const { summary, html } = await getReviewSnapshot(deps, str(args, 'id'), principal.id,
            integer(args, 'version', 1), Boolean(options.reviewApp));
          return {
            content: [{ type: 'text', text: JSON.stringify(summary, null, 2) }],
            structuredContent: summary,
            ...(html !== null ? { _meta: { previewHtml: html } } : {}),
          };
        }
        const payload = await handler(name, args, principal);
        if (name === 'artifact_upgrade' || name === 'artifact_usage' || name === 'artifact_restore' || name === 'artifact_comment_resolve' ||
            name === 'artifact_comments' || name === 'artifact_comment_reply' || name === 'artifact_events') {
          return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
            structuredContent: payload as Record<string, unknown> };
        }
        return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] };
      } catch (error) {
        const code = toCode(error);
        const detail = error instanceof DomainError ? error.detail : {};
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: JSON.stringify({ error: code, message: messageOf(error), ...detail }, null, 2),
            },
          ],
        };
      }
    },
  };
}

/** Mount onto an existing MCP server, whichever SDK generation it uses. */
export interface ToolHost {
  /** `server.registerTool(name, meta, handler)` (SDK ≥1.10) */
  registerTool?(name: string, meta: Record<string, unknown>, handler: (args: never, extra?: never) => Promise<ToolResult>): unknown;
  /** `server.tool(name, description, schema, handler)` (older SDK) */
  tool?(name: string, description: string, schema: Record<string, unknown>, handler: (args: never, extra?: never) => Promise<ToolResult>): unknown;
}

export interface RegisterOptions extends ToolOptions {
  readonly principalFrom?: (extra: unknown) => AuthContext;
  /**
   * Convert each tool's JSON Schema into whatever the host SDK wants for `inputSchema`.
   * `McpServer.registerTool` in @modelcontextprotocol/sdk ≥1.x expects a Zod schema or raw
   * shape, not JSON Schema, so with it pass e.g. `(s) => z.fromJSONSchema(s).shape`.
   * Left unset, the raw JSON Schema is handed over (fine for hosts that accept it).
   */
  readonly schemaAdapter?: (jsonSchema: Record<string, unknown>) => unknown;
  /** Mount only these tool names; throws if one is unknown. Default: every tool. */
  readonly only?: readonly string[];
}

export function registerArtifactTools(host: ToolHost, deps: Deps, options: RegisterOptions): ArtifactTools {
  const tools = createArtifactTools(deps, { ...options, reviewApp: Boolean(options.reviewApp && host.registerTool) });
  const adapt = options.schemaAdapter ?? ((schema: Record<string, unknown>) => schema);
  const known = new Set(tools.specs.map((s) => s.name));
  const unknown = (options.only ?? []).filter((name) => !known.has(name));
  if (unknown.length > 0) throw new Error(`Unknown artifact tool(s): ${unknown.join(', ')}`);
  const wanted = options.only ? new Set(options.only) : undefined;
  const principalFrom = options.principalFrom ?? (() => ({ principal: { id: options.auth.name === 'anonymous' ? 'local' : 'auto' } }));

  for (const spec of tools.specs) {
    if (wanted && !wanted.has(spec.name)) continue;
    const handler = async (args: Record<string, unknown>, extra?: unknown) => tools.call(spec.name, args, principalFrom(extra));
    if (host.registerTool) {
      const { name, inputSchema, ...metadata } = spec;
      host.registerTool(name, { ...metadata, inputSchema: adapt(inputSchema) }, handler as never);
    } else if (host.tool) {
      host.tool(spec.name, spec.description, adapt(spec.inputSchema) as Record<string, unknown>, handler as never);
    } else {
      throw new Error('The MCP server exposes neither registerTool() nor tool()');
    }
  }
  return tools;
}

function str(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== 'string' || value.trim().length === 0) throw new DomainError('invalid', `${key} is required`);
  return value;
}

function num(args: Record<string, unknown>, key: string): number {
  const value = args[key];
  if (typeof value !== 'number' || !Number.isInteger(value)) throw new DomainError('invalid', `${key} must be an integer`);
  return value;
}

function integer(args: Record<string, unknown>, key: string, min: number, max = Number.MAX_SAFE_INTEGER) {
  if (args[key] === undefined) return undefined;
  const value = num(args, key);
  if (value < min || value > max) throw new DomainError('invalid', `${key} must be between ${min} and ${max}`);
  return value;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export { DEFAULT_LIMITS };
