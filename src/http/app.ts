/**
 * The composition root for a single deployment: one fetch handler that serves the API, the docs, the
 * demand signal, and the artifacts themselves. Workers, Node and tests all mount this.
 */

import { createArtifactHandler, type HandlerOptions } from './handler.ts';
import { createApiHandler, type ApiOptions } from './api.ts';
import { createInterest, type InterestService } from '../interest/index.ts';

export interface AppOptions extends Omit<HandlerOptions, 'deps'> {
  readonly deps: ApiOptions['deps'];
  readonly auth: ApiOptions['auth'];
  readonly baseUrl?: string;
  /** Omitted deployments simply have no /api/interest route. */
  readonly interest?: InterestService;
}

export function createApp(options: AppOptions): (request: Request) => Promise<Response> {
  const api = createApiHandler({
    deps: options.deps,
    auth: options.auth,
    embeds: options.gate?.enabled !== true,
    ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}),
  });
  const artifacts = createArtifactHandler(options);

  return async (request) => {
    const url = new URL(request.url);
    const path = url.pathname;

    if (options.interest && path.startsWith('/api/interest')) {
      const interest = options.interest;
      if (request.method === 'POST') {
        const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
        try {
          const result = await interest.vote({ verdict: body.verdict, note: body.note, source: body.source });
          return json({ ok: true, counts: result.counts }, 201);
        } catch (error) {
          return json({ ok: false, message: error instanceof Error ? error.message : 'bad vote' }, 400);
        }
      }
      if (request.method === 'GET') return json({ counts: await interest.counts() });
      return json({ message: 'POST a verdict of yes, maybe or no' }, 405);
    }

    if (path === '/api' || path.startsWith('/api/') || path === '/openapi.json' || path === '/docs') {
      return api(request);
    }

    return artifacts(request);
  };
}

export function interestFor(store: Parameters<typeof createInterest>[0]): InterestService {
  return createInterest(store);
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
