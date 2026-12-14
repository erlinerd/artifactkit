/**
 * All-in-one Cloudflare Worker deployment of ArtifactKit:
 * artifact serving (`/v/:id?t=`, `/s/:token`) plus an MCP Streamable HTTP
 * endpoint (`/mcp`) backed by the same KV namespace.
 *
 *   wrangler kv namespace create ARTIFACTS     # put the id in wrangler.jsonc
 *   wrangler secret put VIEW_SECRET            # >= 16 characters
 *   wrangler secret put ARTIFACTKIT_TOKENS     # "tok_lei=lei" - MCP bearer tokens
 *   wrangler deploy
 *
 * MCP clients connect with `Authorization: Bearer <token>` to POST /mcp.
 * The serve routes stay public: a share link is itself the capability.
 */

import { createKvAdapter, type KVNamespaceLike } from '../src/adapters/cloudflare/kv.ts';
import { webCryptoSigner, webIds } from '../src/adapters/runtime/web.ts';
import { createArtifactHandler } from '../src/http/handler.ts';
import { createArtifactTools, type ArtifactTools } from '../src/mcp/tools.ts';
import { authFromEnv } from '../src/mcp/auth.ts';
import type { AuthContext } from '../src/mcp/auth.ts';
import type { Deps } from '../src/application/artifacts.ts';

export interface Env {
  readonly ARTIFACTS: KVNamespaceLike;
  readonly VIEW_SECRET: string;
  readonly ARTIFACTS_HOST?: string;
  readonly ARTIFACTKIT_AUTH?: string;
  readonly ARTIFACTKIT_TOKENS?: string;
}

const PROTOCOL_VERSION = '2025-06-18';

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: number | string | null;
  method: string;
  params?: Record<string, unknown>;
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers },
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === '/' || url.pathname === '/health') {
      return json({
        ok: true,
        service: 'artifactkit',
        routes: ['/v/:id?t=', '/s/:token', '/mcp'],
        host: env.ARTIFACTS_HOST ?? null,
      });
    }

    if (!env.VIEW_SECRET || env.VIEW_SECRET.length < 16) {
      return new Response('VIEW_SECRET is not set (needs 16+ characters): `wrangler secret put VIEW_SECRET`\n', {
        status: 503,
        headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
      });
    }

    const kv = createKvAdapter(env.ARTIFACTS);
    const deps: Deps = {
      store: kv.store,
      bodies: kv.bodies,
      comments: kv.comments,
      runtime: {
        now: () => new Date(),
        ids: webIds,
        signer: await webCryptoSigner(env.VIEW_SECRET),
        events: { publish: async () => {} },
      },
    };

    if (url.pathname === '/mcp') {
      if (request.method !== 'POST') {
        return json({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'MCP endpoint requires POST' } }, 405, { allow: 'POST' });
      }
      const auth = authFromEnv({ ARTIFACTKIT_AUTH: env.ARTIFACTKIT_AUTH, ARTIFACTKIT_TOKENS: env.ARTIFACTKIT_TOKENS });
      const authorization = request.headers.get('authorization');
      const context: AuthContext = authorization === null ? {} : { authorization };
      const tools = createArtifactTools(deps, { auth, baseUrl: env.ARTIFACTS_HOST ? `https://${env.ARTIFACTS_HOST}` : '' });
      return handleMcpPost(request, env, tools, context);
    }

    const handler = createArtifactHandler({
      deps,
      artifactsHost: env.ARTIFACTS_HOST ?? '',
      frameAncestors: [],
    });
    return handler(request);
  },
};

async function handleMcpPost(request: Request, env: Env, tools: ArtifactTools, context: AuthContext): Promise<Response> {
  let body: JsonRpcRequest;
  try {
    body = await request.json() as JsonRpcRequest;
  } catch {
    return json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400);
  }
  if (body?.jsonrpc !== '2.0' || typeof body.method !== 'string') {
    return json({ jsonrpc: '2.0', id: body?.id ?? null, error: { code: -32600, message: 'Invalid Request' } }, 400);
  }

  const isNotification = body.id === undefined || body.id === null;

  switch (body.method) {
    case 'initialize': {
      const requested = typeof body.params?.protocolVersion === 'string' ? body.params.protocolVersion : PROTOCOL_VERSION;
      const result = {
        protocolVersion: requested,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'artifactkit', title: 'ArtifactKit', version: '1.0.0' },
        instructions: 'Publish, version, share and review HTML artifacts. A share link is a public capability URL.',
      };
      const sessionId = env.VIEW_SECRET.length.toString(36) + '-' + crypto.randomUUID();
      if (isNotification) return new Response(null, { status: 202 });
      return json({ jsonrpc: '2.0', id: body.id, result }, 200, { 'mcp-session-id': sessionId });
    }
    case 'notifications/initialized':
    case 'notifications/cancelled':
      return new Response(null, { status: 202 });
    case 'tools/list': {
      const result = {
        tools: tools.specs.map((s) => ({
          name: s.name,
          title: s.title,
          description: s.description,
          inputSchema: s.inputSchema,
          ...(s.annotations ? { annotations: s.annotations } : {}),
          ...(s._meta ? { _meta: s._meta } : {}),
        })),
      };
      if (isNotification) return new Response(null, { status: 202 });
      return json({ jsonrpc: '2.0', id: body.id, result });
    }
    case 'tools/call': {
      const name = typeof body.params?.name === 'string' ? body.params.name : '';
      const args = (body.params?.arguments && typeof body.params.arguments === 'object')
        ? body.params.arguments as Record<string, unknown>
        : {};
      let result: unknown;
      try {
        result = await tools.call(name, args, context);
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Tool execution failed';
        if (isNotification) return new Response(null, { status: 202 });
        return json({ jsonrpc: '2.0', id: body.id, error: { code: -32000, message } });
      }
      if (isNotification) return new Response(null, { status: 202 });
      return json({ jsonrpc: '2.0', id: body.id, result });
    }
    default:
      if (isNotification) return new Response(null, { status: 202 });
      return json({ jsonrpc: '2.0', id: body.id, error: { code: -32601, message: `Method not found: ${body.method}` } });
  }
}
