/**
 * The OpenAPI document, written by hand because it is also the product's documentation. Scalar
 * renders it at /docs; `npm run openapi` writes it to disk for SDK generators and editors.
 */

import { MAX_EMBED_TTL_SECONDS } from '../domain/artifact/embed.ts';

export function buildDocument(base: string, { embeds = true }: { embeds?: boolean } = {}): Record<string, unknown> {
  const artifact = {
    type: 'object',
    properties: {
      id: { type: 'string', example: 'art_1kqp2bqzrq3kcpqu' },
      title: { type: 'string', example: 'Q1 plan' },
      description: { type: 'string' },
      version: { type: 'integer', example: 3 },
      versions: {
        type: 'array',
        items: {
          type: 'object',
          properties: { version: { type: 'integer' }, bytes: { type: 'integer' }, createdAt: { type: 'string', format: 'date-time' } },
        },
      },
      url: { type: 'string', example: `${base}/v/art_1kqp2bqzrq3kcpqu` },
      shareUrl: { type: 'string', nullable: true, example: `${base}/s/…` },
    },
  };

  const error = {
    type: 'object',
    required: ['error', 'message'],
    properties: {
      error: { type: 'string', example: 'conflict' },
      message: { type: 'string' },
      currentVersion: { type: 'integer', description: 'Present on 409: the version you should re-read' },
    },
  };

  const replies = () => ({
    '400': { description: 'Invalid request', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
    '401': { description: 'Missing or invalid token', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
    '403': { description: 'Not your artifact', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
    '409': { description: 'Version conflict — re-read and retry', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
  });

  const embedGrant = {
    type: 'object',
    required: ['artifactId', 'id', 'createdAt', 'expiresAt', 'origins', 'version'],
    properties: {
      artifactId: { type: 'string' },
      id: { type: 'string' },
      createdAt: { type: 'string', format: 'date-time' },
      expiresAt: { type: 'string', format: 'date-time' },
      origins: { type: 'array', items: { type: 'string', format: 'uri' } },
      version: { type: ['integer', 'null'], minimum: 1, description: 'A fixed version, or null to render the latest version.' },
    },
  };
  const embedRef = { $ref: '#/components/schemas/EmbedGrant' };
  const embedPathParameter = (name: string) => ({ name, in: 'path', required: true, schema: { type: 'string' } });
  const embedNotFound = { description: 'No such artifact or active embed grant' };
  // A read cannot conflict: a GET search inherits 400/401/403 but not the write-only 409.
  const readReplies = () => {
    const { '409': _conflict, ...rest } = replies();
    return rest;
  };

  return {
    openapi: '3.1.0',
    info: {
      title: 'Artifact Kit API',
      version: '0.1.0',
      summary: 'Publish, version, share and comment on HTML artifacts.',
      description:
        'One page in, one versioned URL out. Artifacts are served sandboxed with no network access, so a page ' +
        'cannot exfiltrate anything. Every mutating call is scoped to the token owner; an update must name the ' +
        'version it was based on, and a stale write is refused with the current version.\n\n' +
        'This is the same surface the MCP tools expose — pick whichever your agent speaks.',
      license: { name: 'MIT', url: 'https://github.com/lefthookhq/artifactkit/blob/main/LICENSE' },
    },
    servers: [{ url: base }],
    security: [{ bearerAuth: [] }],
    tags: [
      { name: 'artifacts', description: 'Publish, read, version, share, delete' },
      { name: 'comments', description: 'Threads anchored to a block, not to pixels' },
      { name: 'capabilities', description: 'The runtime a page reaches through claude.use: what a viewer can run, and one call' },
      { name: 'data', description: 'A page\'s db documents, as the authenticated principal at its level' },
    ],
    paths: {
      '/api/contract': {
        get: {
          tags: ['artifacts'], summary: 'Read effective publishing limits and upload-ticket support',
          responses: { '200': { description: 'The configured page cap (bytes) and ticket support', content: { 'application/json': { schema: {
            type: 'object', required: ['limits', 'uploadTickets'], properties: {
              limits: { type: 'object', required: ['maxBytes'], properties: { maxBytes: { type: 'integer', minimum: 1 } } },
              uploadTickets: { type: 'boolean' },
            },
          } } } }, ...replies() },
        },
        head: { tags: ['artifacts'], summary: 'Check publishing contract access', responses: { '200': { description: 'Same headers as GET, empty body' }, ...replies() } },
      },
      '/api/artifacts': {
        post: {
          tags: ['artifacts'],
          summary: 'Publish an artifact',
          description: 'One complete HTML document, inline everything, 512 KB by default. Returns the id and URLs.',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['title', 'html'],
                  properties: {
                    title: { type: 'string', maxLength: 120 },
                    html: { type: 'string' },
                    description: { type: 'string', maxLength: 500 },
                    capabilities: { type: 'object', description: 'Runtime capabilities the page uses, e.g. {"db":{}}' },
                    contract: { type: 'string', example: 'claude-0.2.75' },
                    normalize: { type: 'boolean', description: 'Opt in: wrap an HTML fragment into a complete document' },
                  },
                },
                example: { title: 'Q1 plan', html: '<!doctype html><html><body><h1>Q1</h1></body></html>' },
              },
            },
          },
          responses: {
            '201': { description: 'Published', content: { 'application/json': { schema: { $ref: '#/components/schemas/Artifact' } } } },
            ...replies(),
          },
        },
        get: {
          tags: ['artifacts'],
          summary: 'List your artifacts',
          parameters: [{ name: 'limit', in: 'query', schema: { type: 'integer', default: 20, maximum: 100 } }],
          responses: {
            '200': {
              description: 'Newest first',
              content: {
                'application/json': {
                  schema: { type: 'object', properties: { artifacts: { type: 'array', items: { $ref: '#/components/schemas/Artifact' } } } },
                },
              },
            },
            ...replies(),
          },
        },
      },
      '/api/artifacts/search': {
        get: {
          tags: ['artifacts'],
          summary: 'Search the text of every version you own',
          description:
            'Walks your artifacts and reads every version, newest version first within each artifact — matches are ' +
            'grouped per artifact, not globally sorted. Matches the readable text of each page; script, style, ' +
            'template, noscript and svg contents are never searched. Every whitespace-separated term must appear, ' +
            'case-insensitively, and matching is linear and exact. Regex mode is not available: a user-supplied ' +
            'pattern cannot be bounded in this runtime, so a non-"text" mode parameter is refused. Bounded to 50 ' +
            'artifacts, 200 versions, 4 MB of HTML and 50 matches — or 200 matches when artifactId names one ' +
            'artifact, whose whole corpus is bounded anyway; truncated says a bound stopped the walk. One ' +
            'result per matching version, with a plain-text snippet of at most 160 characters. No ranking.',
          parameters: [
            { name: 'q', in: 'query', required: true, schema: { type: 'string', maxLength: 200 }, description: 'Text to find' },
            { name: 'artifactId', in: 'query', schema: { type: 'string' }, description: 'Search one artifact; it must be yours' },
            {
              name: 'limit',
              in: 'query',
              schema: { type: 'integer', minimum: 1, maximum: 200, default: 50 },
              description: 'Matches to return. Default and max 50 across artifacts, or 200 when artifactId names one',
            },
          ],
          responses: {
            '200': {
              description: 'One entry per matching version; grouped per artifact, newest version first within each',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['matches', 'scanned'],
                    properties: {
                      matches: {
                        type: 'array',
                        items: {
                          type: 'object',
                          required: ['artifactId', 'title', 'version', 'createdAt', 'snippet'],
                          properties: {
                            artifactId: { type: 'string', example: 'art_1kqp2bqzrq3kcpqu' },
                            title: { type: 'string', example: 'Q1 plan' },
                            version: { type: 'integer', example: 2 },
                            createdAt: { type: 'string', format: 'date-time' },
                            snippet: { type: 'string', description: 'Plain text around the first match, never HTML' },
                          },
                        },
                      },
                      scanned: {
                        type: 'object',
                        required: ['artifacts', 'versions', 'truncated'],
                        properties: {
                          artifacts: { type: 'integer' },
                          versions: { type: 'integer' },
                          truncated: { type: 'boolean', description: 'A bound stopped the walk before the store ended' },
                        },
                      },
                      history: {
                        type: 'object',
                        description:
                          'Present only when artifactId named one artifact that matched: which of its versions said ' +
                          'this. Absent for a cross-artifact search, and absent when nothing matched.',
                        required: ['firstVersion', 'lastVersion', 'versions', 'presentInLatest'],
                        properties: {
                          firstVersion: { type: 'integer', description: 'Oldest matching version' },
                          lastVersion: { type: 'integer', description: 'Newest matching version' },
                          versions: { type: 'array', items: { type: 'integer' }, description: 'Every matching version, ascending' },
                          presentInLatest: { type: 'boolean', description: 'Whether the artifact’s current version is one of them' },
                        },
                      },
                    },
                  },
                },
              },
            },
            '404': { description: 'No artifact with that artifactId', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
            '405': { description: 'Method not allowed — search is GET only', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
            ...readReplies(),
          },
        },
      },
      '/api/artifacts/{id}': {
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        get: {
          tags: ['artifacts'],
          summary: 'Read an artifact',
          parameters: [{ name: 'version', in: 'query', schema: { type: 'integer' } }],
          responses: {
            '200': {
              description: 'Metadata plus HTML',
              content: {
                'application/json': { schema: { allOf: [{ $ref: '#/components/schemas/Artifact' }, { type: 'object', properties: { html: { type: 'string' } } }] } },
              },
            },
            ...replies(),
          },
        },
        patch: {
          tags: ['artifacts'],
          summary: 'Add a version',
          description:
            'Send the whole new html, or ordered literal edits. expectedVersion is required: an update based on a ' +
            'version that no longer exists is refused with the current version, never silently applied.',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['expectedVersion'],
                  properties: {
                    expectedVersion: { type: 'integer' },
                    html: { type: 'string' },
                    edits: {
                      type: 'array',
                      items: { type: 'object', required: ['oldStr', 'newStr'], properties: { oldStr: { type: 'string' }, newStr: { type: 'string' } } },
                    },
                    title: { type: 'string' },
                    description: { type: 'string' },
                  },
                },
                example: { expectedVersion: 2, edits: [{ oldStr: 'TBD', newStr: 'March 14' }] },
              },
            },
          },
          responses: {
            '200': { description: 'New version', content: { 'application/json': { schema: { $ref: '#/components/schemas/Artifact' } } } },
            ...replies(),
          },
        },
        delete: {
          tags: ['artifacts'],
          summary: 'Delete an artifact',
          responses: {
            '200': {
              description: 'Deleted, with the number of bodies removed',
              content: { 'application/json': { schema: { type: 'object', properties: { id: { type: 'string' }, deleted: { type: 'boolean' }, bodiesDeleted: { type: 'integer' } } } } },
            },
            ...replies(),
          },
        },
      },
      '/api/artifacts/{id}/share': {
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        post: {
          tags: ['artifacts'],
          summary: 'Create or rotate a share link',
          description: 'Idempotent: sharing twice returns the same link. rotate=true replaces it and kills the old one.',
          requestBody: { content: { 'application/json': { schema: { type: 'object', properties: { rotate: { type: 'boolean' } } } } } },
          responses: {
            '200': {
              description: 'The public link',
              content: { 'application/json': { schema: { type: 'object', properties: { id: { type: 'string' }, shareUrl: { type: 'string' } } } } },
            },
            ...replies(),
          },
        },
        delete: {
          tags: ['artifacts'],
          summary: 'Revoke the share link',
          responses: { '200': { description: 'Revoked', content: { 'application/json': { schema: { $ref: '#/components/schemas/Artifact' } } } }, ...replies() },
        },
      },
      '/api/artifacts/{id}/access': {
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        get: {
          tags: ['artifacts'],
          summary: 'Read the access settings',
          description:
            'Who may read this artifact and at what role: a link role (or null to close the link to named people only), and up to 100 per-email roles. `canIdentifyVisitors` says whether a link role above viewer can be honoured here.',
          responses: {
            '200': {
              description: 'Settings and revision',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      settings: { type: 'object', additionalProperties: true },
                      rev: { type: 'integer', nullable: true },
                      canIdentifyVisitors: { type: 'boolean' },
                    },
                  },
                },
              },
            },
            ...replies(),
          },
        },
        put: {
          tags: ['artifacts'],
          summary: 'Set the access settings',
          description:
            'Replaces the whole settings document. `expectRev` is the revision you read; a stale one answers 409. A link role above viewer is refused unless the deployment can identify visitors.',
          requestBody: {
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    expectRev: { type: 'integer', nullable: true },
                    settings: { type: 'object', additionalProperties: true },
                  },
                  required: ['settings'],
                },
              },
            },
          },
          responses: {
            '200': { description: 'Saved', content: { 'application/json': { schema: { type: 'object', additionalProperties: true } } } },
            ...replies(),
          },
        },
      },
      '/api/artifacts/{id}/access/codes': {
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        post: {
          tags: ['artifacts'],
          summary: 'Send a single-use access code',
          description:
            'Mints a code for an address that already has a grant (or an open link) and fires the provider flow named by `transaction`. The code is never returned in the response.',
          requestBody: {
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    email: { type: 'string' },
                    transaction: { type: 'string', description: 'Provider template or automation trigger id' },
                    artifactTitle: { type: 'string' },
                    artifactUrl: { type: 'string' },
                    ttlSeconds: { type: 'integer', minimum: 60, maximum: 3600 },
                  },
                  required: ['email', 'transaction'],
                },
              },
            },
          },
          responses: {
            '202': {
              description: 'Issued; `delivery` says whether the provider accepted it',
              content: { 'application/json': { schema: { type: 'object', additionalProperties: true } } },
            },
            ...replies(),
          },
        },
      },
      '/api/artifacts/{id}/invites': {
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        get: {
          tags: ['artifacts'],
          summary: 'Who was invited, and what happened to it',
          description:
            'Newest first. Each row carries the address, the role, when the mail was sent, whether a provider reported an open or a click, and how many reads have been attributed to that credential. `?email=` narrows it to one person. Owner only — the list names who was written to.',
          parameters: [
            { name: 'email', in: 'query', schema: { type: 'string' } },
            { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 200 } },
          ],
          responses: {
            '200': { description: 'Invites', content: { 'application/json': { schema: { type: 'object', additionalProperties: true } } } },
            ...replies(),
          },
        },
        post: {
          tags: ['artifacts'],
          summary: 'Invite one person, with an optional note',
          description:
            'Mints a view credential, records the invite, then fires the provider flow named by `transaction`. The grant is checked first: an invite never widens access, it only reaches an address the artifact already admits. Twenty-four hours is the default lifetime; the credential is never returned, because the mail is the only place it belongs.',
          requestBody: {
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    email: { type: 'string' },
                    transaction: { type: 'string', description: 'Provider template or automation trigger id' },
                    role: { type: 'string', enum: ['viewer', 'commenter', 'contributor', 'editor'] },
                    message: { type: 'string', description: 'The sharer\'s own words, if the flow renders them' },
                    sharerName: { type: 'string', description: 'How the recipient should see who sent it' },
                    artifactTitle: { type: 'string' },
                    artifactUrl: { type: 'string' },
                    ttlSeconds: { type: 'integer', minimum: 3600, maximum: 2592000 },
                  },
                  required: ['email', 'transaction'],
                },
              },
            },
          },
          responses: {
            '202': {
              description: 'Invited and sent; `delivery` says whether the provider accepted it',
              content: { 'application/json': { schema: { type: 'object', additionalProperties: true } } },
            },
            ...replies(),
          },
        },
      },
      '/api/inbound/engagement/{provider}': {
        parameters: [{ name: 'provider', in: 'path', required: true, schema: { type: 'string' } }],
        post: {
          tags: ['artifacts'],
          summary: 'Provider callback: an invite was opened or clicked',
          description:
            'Called by the mail provider, not by a person, so it carries no bearer token: the credential is the delivery\'s own signature, verified before the body is parsed. Answers 200 to a delivery it does not recognise (a bounce, a ping, an open for a mail we did not send) so the provider does not retry it, and 403 when the signature does not verify.',
          responses: {
            '200': { description: 'Accepted; `matched` says whether an invite was found', content: { 'application/json': { schema: { type: 'object', additionalProperties: true } } } },
            ...replies(),
          },
        },
      },
      '/api/artifacts/{id}/access/requests': {
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        get: {
          tags: ['artifacts'],
          summary: 'Access requests for an artifact',
          description: 'Newest first. `?status=pending|approved|denied` narrows it. Owner only — the list names who asked.',
          parameters: [{ name: 'status', in: 'query', schema: { type: 'string', enum: ['pending', 'approved', 'denied'] } }],
          responses: {
            '200': { description: 'Requests', content: { 'application/json': { schema: { type: 'object', additionalProperties: true } } } },
            ...replies(),
          },
        },
      },
      '/api/artifacts/{id}/access/requests/approve': {
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        post: {
          tags: ['artifacts'],
          summary: 'Approve a request',
          description:
            'Adds the grant through the same AccessSettings document the API writes, marks the request approved, and tells the requester when a `transaction` is supplied.',
          requestBody: {
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    email: { type: 'string' },
                    role: { type: 'string', enum: ['viewer', 'commenter', 'contributor', 'editor'] },
                    transaction: { type: 'string' },
                    artifactTitle: { type: 'string' },
                    artifactUrl: { type: 'string' },
                  },
                  required: ['email'],
                },
              },
            },
          },
          responses: {
            '200': { description: 'Approved', content: { 'application/json': { schema: { type: 'object', additionalProperties: true } } } },
            ...replies(),
          },
        },
      },
      '/api/artifacts/{id}/access/requests/deny': {
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        post: {
          tags: ['artifacts'],
          summary: 'Decline a request',
          description: 'Records the decision. Grants nothing, and tells nobody: a silent denial is the safer default.',
          requestBody: { content: { 'application/json': { schema: { type: 'object', properties: { email: { type: 'string' } }, required: ['email'] } } } },
          responses: {
            '200': { description: 'Denied', content: { 'application/json': { schema: { type: 'object', additionalProperties: true } } } },
            ...replies(),
          },
        },
      },
      ...(embeds ? {
        '/api/artifacts/{id}/embeds': {
          parameters: [embedPathParameter('id')],
          get: {
            tags: ['artifacts'],
            summary: 'List embed grants',
            responses: {
              '200': { description: 'Grant metadata without secret paths', content: { 'application/json': { schema: {
                type: 'object', required: ['grants'], properties: { grants: { type: 'array', items: embedRef } },
              } } } },
              '404': embedNotFound,
              ...replies(),
            },
          },
          post: {
            tags: ['artifacts'],
            summary: 'Create a read-only embed grant',
            description: 'Returns the embed path once. Treat it as a bearer credential and join it to the artifacts host URL. ' +
              'The browser limits framing to the listed origins. Anyone who obtains the full URL can open it directly until it expires or you revoke it.',
            requestBody: { required: true, content: { 'application/json': { schema: {
              type: 'object', required: ['origins'],
              properties: {
                origins: { type: 'array', minItems: 1, maxItems: 10, items: { type: 'string', format: 'uri' },
                  description: 'Exact HTTPS origins. Localhost and 127.0.0.1 may use HTTP.', example: ['https://partner.example'] },
                version: { type: ['integer', 'null'], minimum: 1, description: 'Use null or omit to keep up with the latest version.' },
                ttlSeconds: { type: 'integer', minimum: 1, maximum: MAX_EMBED_TTL_SECONDS, description: 'How long to allow new requests. Defaults to 30 days.' },
              },
            } } } },
            responses: {
              '201': { description: 'Grant metadata and its one-time-disclosed embed path', content: { 'application/json': { schema: {
                type: 'object', required: ['grant', 'path'], properties: { grant: embedRef, path: { type: 'string' } },
              } } } },
              '404': embedNotFound,
              ...replies(),
            },
          },
        },
        '/api/artifacts/{id}/embeds/{grantId}': {
          parameters: [embedPathParameter('id'), embedPathParameter('grantId')],
          delete: {
            tags: ['artifacts'],
            summary: 'Revoke an embed grant',
            responses: { '200': { description: 'Future requests through this grant will fail' }, '404': embedNotFound, ...replies() },
          },
        },
        '/e/{id}/{grantId}/{token}': {
          parameters: ['id', 'grantId', 'token'].map(embedPathParameter),
          get: {
            tags: ['artifacts'],
            summary: 'Read a sandboxed embed',
            security: [],
            responses: {
              '200': { description: 'Read-only HTML', content: { 'text/html': { schema: { type: 'string' } } } },
              '404': embedNotFound,
              '503': { description: 'Artifact storage temporarily unavailable' },
            },
          },
          head: {
            tags: ['artifacts'],
            summary: 'Read embed response headers',
            security: [],
            responses: { '200': { description: 'Same headers as GET, empty body' }, '404': embedNotFound, '503': { description: 'Artifact storage temporarily unavailable' } },
          },
        },
      } : {}),
      '/api/artifacts/{id}/comments': {
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        get: {
          tags: ['comments'],
          summary: 'Threads for an artifact',
          description:
            'Pass the anchors the page reported (`?anchors=[{id,kind,text}]`) and each thread comes back bound, ' +
            'rebound or orphaned. Without anchors every anchored thread reports as orphaned rather than guessing.',
          parameters: [{ name: 'anchors', in: 'query', schema: { type: 'string' }, description: 'JSON array of anchor refs' }],
          responses: { '200': { description: 'Threads with bindings' }, ...replies() },
        },
        post: {
          tags: ['comments'],
          summary: 'Open a comment thread',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['body'],
                  properties: {
                    body: { type: 'string', maxLength: 4000 },
                    anchorId: { type: 'string', nullable: true },
                    anchorText: { type: 'string', nullable: true },
                    version: { type: 'integer' },
                  },
                },
              },
            },
          },
          responses: { '201': { description: 'Thread opened' }, ...replies() },
        },
      },
      '/api/webhooks': {
        get: {
          tags: ['webhooks'],
          summary: 'List your webhook subscriptions',
          responses: { '200': { description: '{ subscriptions }' }, ...replies() },
        },
        post: {
          tags: ['webhooks'],
          summary: 'Subscribe to events',
          description:
            'https only, no private addresses. `kinds` empty means every kind; `artifactIds` empty means every ' +
            'artifact of yours. The signing secret is returned once, here, and never again.',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['url'],
                  properties: {
                    url: { type: 'string', format: 'uri' },
                    kinds: { type: 'array', items: { type: 'string' } },
                    artifactIds: { type: 'array', items: { type: 'string' } },
                  },
                },
              },
            },
          },
          responses: { '201': { description: '{ subscription } — includes the secret' }, ...replies() },
        },
      },
      '/api/webhooks/drain': {
        post: {
          tags: ['webhooks'],
          summary: 'Deliver what is due (cron or queue)',
          description:
            'Bounded work per call: read the outbox, send what matches, record retries and dead letters. Scoped to ' +
            'the caller unless `{ all: true }` is sent by a deployment-level token.',
          responses: { '200': { description: '{ delivered, retrying, deadLettered, subscriptions }' }, ...replies() },
        },
      },
      '/api/webhooks/{id}': {
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        delete: {
          tags: ['webhooks'],
          summary: 'Remove a subscription',
          responses: { '200': { description: 'Removed' }, '404': { description: 'No such subscription' }, ...replies() },
        },
      },
      '/api/webhooks/{id}/rotate': {
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        post: {
          tags: ['webhooks'],
          summary: 'Rotate a signing secret',
          responses: { '201': { description: '{ subscription } with the new secret' }, ...replies() },
        },
      },
      '/api/webhooks/{id}/dead-letters': {
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        get: {
          tags: ['webhooks'],
          summary: 'Deliveries that gave up',
          responses: { '200': { description: '{ deadLetters }' }, ...replies() },
        },
      },
      '/api/artifacts/{id}/events': {
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'after', in: 'query', schema: { type: 'integer' }, description: 'Last seq the caller has seen' },
          { name: 'limit', in: 'query', schema: { type: 'integer', maximum: 500 } },
          { name: 'wait', in: 'query', schema: { type: 'integer', maximum: 25 }, description: 'Seconds to hold the request open' },
        ],
        get: {
          tags: ['activity'],
          summary: 'Activity since a cursor (long-poll)',
          description:
            'Every mutation is recorded with a global, monotonically increasing seq: artifact CRUD, share changes, ' +
            'version publishes, state changes and comments. `after` is the cursor; `wait` holds the request until ' +
            'something arrives or the budget runs out. No websocket — a page or a shelling session polls this.',
          responses: { '200': { description: '{ events, cursor }' }, ...replies() },
        },
      },
      '/api/artifacts/{id}/state': {
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'scope', in: 'query', schema: { type: 'string', enum: ['personal', 'shared'] }, description: 'Defaults to personal' },
          { name: 'prefix', in: 'query', schema: { type: 'string' }, description: 'List keys starting with this' },
        ],
        get: {
          tags: ['state'],
          summary: 'List state keys (scope, prefix)',
          description:
            'The small key-value store an artifact keeps its own data in. A page never calls this directly: it asks ' +
            'the viewer chrome over postMessage, and the chrome makes this call with the session. `shared` needs the ' +
            'artifact to have a share link.',
          responses: { '200': { description: 'Keys with rev, bytes and updatedAt' }, ...replies() },
        },
      },
      '/api/uploads': {
        post: {
          tags: ['artifacts'],
          summary: 'Mint a one-time upload ticket',
          description:
            'For a page too large to pass through an agent\'s context. Body: `{ operation: "publish"|"update", title?, id?, ' +
            'expectedVersion?, description?, capabilities?, contract?, normalize?, ttlSeconds? }`. Returns a single-use URL scoped ' +
            'to one artifact and one operation, valid for minutes. Everything the ticket may do is fixed here, not by the uploader.',
          requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['operation'], properties: { operation: { type: 'string', enum: ['publish', 'update'] } }, additionalProperties: true } } } },
          responses: { '201': { description: 'ticket, url, method (PUT), expiresAt, maxBytes' }, ...replies() },
        },
      },
      '/api/artifacts/{id}/upload/{ticket}': {
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string' }, description: 'The artifact id, or `new` for a publish' },
          { name: 'ticket', in: 'path', required: true, schema: { type: 'string' } },
        ],
        put: {
          tags: ['artifacts'],
          summary: 'Upload a page with a one-time ticket',
          description:
            'The body is the HTML. No Authorization header: the ticket is the credential, and it works once. 413 past the page ' +
            'size limit, 403 for an expired, spent, forged or wrong-artifact ticket, 409 for a stale version.',
          security: [],
          requestBody: { required: true, content: { 'text/html': { schema: { type: 'string' } } } },
          responses: { '200': { description: 'Updated' }, '201': { description: 'Published' }, '413': { description: 'Over the size limit' }, ...replies() },
        },
      },
      '/api/artifacts/{id}/cap': {
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        get: {
          tags: ['capabilities'],
          summary: 'Capabilities this viewer can run',
          description:
            'The manifest the viewer chrome hands to the page: every capability that is declared (or always served), ' +
            'served by this kit and permitted at the viewer\'s level. A name absent here is `null` to `claude.use`.',
          responses: { '200': { description: 'contract, level, version and manifest' }, ...replies() },
        },
      },
      '/api/artifacts/{id}/cap/events': {
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'after', in: 'query', schema: { type: 'integer' }, description: 'Last seq the caller has seen' },
          { name: 'limit', in: 'query', schema: { type: 'integer', maximum: 500 } },
          { name: 'wait', in: 'query', schema: { type: 'integer', maximum: 25 }, description: 'Seconds to hold the request open' },
        ],
        get: {
          tags: ['capabilities'],
          summary: 'Activity since a cursor, as this viewer may see it',
          description:
            'What the viewer chrome polls to refresh `db` snapshots and reload on a newer version. Authenticated like the other ' +
            '`/cap` routes (the viewer\'s session or share token), not by the API policy. Carries only `artifact.published`, ' +
            '`artifact.updated` and `artifact.data.changed` for paths this viewer may read, without actor ids; `cursor` ' +
            'advances past events held back. `events` is therefore not usable as a capability name.',
          responses: { '200': { description: '{ events, cursor }' }, ...replies() },
        },
      },
      '/api/artifacts/{id}/cap/{cap}': {
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'cap', in: 'path', required: true, schema: { type: 'string' } },
        ],
        post: {
          tags: ['capabilities'],
          summary: 'Call one capability',
          description: 'Body `{ op, args }`. The reply is `{ result }`; an error carries the kit\'s code and the detail an agent can act on.',
          requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['op'], properties: { op: { type: 'string' }, args: { type: 'object' } } } } } },
          responses: { '200': { description: 'The operation\'s result' }, ...replies() },
        },
      },
      '/api/artifacts/{id}/data': {
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        post: {
          tags: ['data'],
          summary: 'Apply a batch of up to 50 writes',
          description: 'Planned against the current documents first, so an invalid operation applies nothing. Atomic only where the store says `atomicBatch`.',
          requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['ops'], properties: { ops: { type: 'array', maxItems: 50 } } } } } },
          responses: { '200': { description: 'applied count and per-path versions' }, ...replies() },
        },
      },
      '/api/artifacts/{id}/data/{path}': {
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'path', in: 'path', required: true, description: 'Even segments name a document, odd a collection', schema: { type: 'string' } },
        ],
        get: { tags: ['data'], summary: 'Read a document or query a collection', responses: { '200': { description: 'A document, or { docs, nextCursor? }' }, ...replies() } },
        put: { tags: ['data'], summary: 'Set (replace) a document', responses: { '200': { description: '{ path, version }' }, ...replies() } },
        patch: { tags: ['data'], summary: 'Update (merge into) a document', responses: { '200': { description: '{ path, version }' }, ...replies() } },
        delete: { tags: ['data'], summary: 'Delete a document', responses: { '200': { description: '{ path, deleted }' }, ...replies() } },
      },
      '/api/artifacts/{id}/state/{key}': {
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'key', in: 'path', required: true, schema: { type: 'string', maxLength: 256 } },
          { name: 'scope', in: 'query', schema: { type: 'string', enum: ['personal', 'shared'] } },
        ],
        get: {
          tags: ['state'],
          summary: 'Read one state value',
          responses: { '200': { description: '{ key, value, rev, bytes, updatedAt }' }, '404': { description: 'No such key' }, ...replies() },
        },
        put: {
          tags: ['state'],
          summary: 'Write a state value',
          description:
            'Last write wins unless `expectRev` is supplied: a number means compare-and-set, `null` means create only. ' +
            'A lost compare-and-set is 409 with the current rev in `detail`.',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['value'],
                  properties: {
                    value: { type: 'string', maxLength: 262144 },
                    expectRev: { type: ['integer', 'null'], description: 'Compare-and-set; null = create only' },
                  },
                },
              },
            },
          },
          responses: { '201': { description: 'Written entry' }, ...replies() },
        },
        delete: {
          tags: ['state'],
          summary: 'Delete a state value',
          responses: { '200': { description: 'Deleted' }, '404': { description: 'No such key' }, ...replies() },
        },
      },
      '/api/comments/{threadId}/replies': {
        parameters: [{ name: 'threadId', in: 'path', required: true, schema: { type: 'string' } }],
        post: {
          tags: ['comments'],
          summary: 'Reply to a thread',
          requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['body'], properties: { body: { type: 'string' } } } } } },
          responses: { '201': { description: 'Reply added' }, ...replies() },
        },
      },
      '/api/comments/{threadId}': {
        parameters: [{ name: 'threadId', in: 'path', required: true, schema: { type: 'string' } }],
        patch: {
          tags: ['comments'],
          summary: 'Resolve or reopen a thread',
          requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['status'], properties: { status: { type: 'string', enum: ['open', 'resolved'] } } } } } },
          responses: { '200': { description: 'Updated thread' }, ...replies() },
        },
      },
    },
    components: {
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          description: 'The token the deployment issued you. Ownership is the token, not an argument you pass.',
        },
      },
      schemas: { Artifact: artifact, Error: error, ...(embeds ? { EmbedGrant: embedGrant } : {}) },
    },
  };
}
