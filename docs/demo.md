# The public demo

> **Status: code, not a running service.** `demo.artifactkit.dev` is not serving today — DNS for that
> hostname points at an unrelated host and its certificate does not cover the name, so every request
> fails before reaching a worker. The worker below (`examples/demo-worker.ts`, `wrangler.demo.jsonc`)
> is in the repo and deployable; the curl snippets assume you have deployed it to that hostname.

`demo.artifactkit.dev` is a trial, not a tier: a stranger (or their agent) can get a token, publish
one artifact, and look at it. Everything about it is chosen to make abuse boring rather than to be
generous.

## The flow

```bash
# 1. sign up — a Turnstile challenge, no email, no password
curl -X POST https://demo.artifactkit.dev/api/demo/token \
  -H 'content-type: application/json' -d '{"turnstileToken":"<widget response>"}'
# → { token, owner, expiresAt, limits: { artifacts: 1, versionsPerArtifact: 5, maxKb: 256, ttlDays: 7 } }

# 2. publish (or point an MCP client at /mcp with the token as a bearer credential)
curl -X POST https://demo.artifactkit.dev/api/demo/publish \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"title":"Hello","html":"<!doctype html><html><body><h1>Hi</h1></body></html>"}'
# → { id, url, shareUrl, expiresAt }
```

The token *is* the account: `owner = demo_<token prefix>`, hashed at rest, dead after seven days.

## Limits, and why each one exists

| Limit | Value | The abuse it removes |
|---|---|---|
| artifacts per token | 1 | free static hosting, link farms, phishing campaigns at scale |
| versions per artifact | 5 | rotating payloads under one URL |
| page size | 256 KB | cheap bulk storage; large media |
| token lifetime | 7 days | anything permanent, and unbounded storage growth |
| tokens per address per day | 2 | scripted signup; the limit is per hashed IP, salted |
| Turnstile at signup | on | automated token farming (disabled only in `wrangler dev`) |

## What the platform already removes for free

These are properties of artifactkit itself, not of the demo, and they are why a public artifact
server is defensible at all:

- **No network from the page** (`connect-src 'none'`, opaque origin): no exfiltration, no C2, no
  crypto-mining script that can reach a pool.
- **No cookies or storage**: there is nothing to steal, and a fake login form has nowhere to send
  credentials (`form-action 'none'`).
- **Sandboxed, no top navigation**: a demo page cannot repaint `artifactkit.dev` as something else.
- **Separate host** (`demo-artifacts.artifactkit.dev`): anything a stranger publishes never sits on
  the canonical domain's reputation, and the namespace can be dropped wholesale.

What remains is **abusive content** — a page that *displays* a scam, a slur, a trademark. That is
moderation, not architecture. Minimum viable answer:

1. `noindex` on every demo page (`X-Robots-Tag: noindex`), so demo pages never rank.
2. `POST /api/demo/report` writing to a queue key, with the artifact id.
3. A kill switch: `DEMO_ENABLED=false` (already wired — returns 503 with the self-host link) and a
   per-artifact ability to delete the KV keys.
4. Review the report queue daily. If that ever becomes a chore, the answer is to close the demo, not
   to build a moderation pipeline.

## Cost

One KV namespace, one Worker, one Turnstile widget. At the free tier: 100k reads/day and 1k
writes/day, which is thousands of demo pages. The dominant cost is attention on the report queue.

## Attaching MCP to the same worker

`/mcp` on the demo worker is the same tool surface as the self-hosted build, with `bearerAuth`
backed by the demo token table:

```ts
const tokens = createDemoTokens(kvTokenStore(env.DEMO, dayKey), { salt: env.DEMO_SALT });
const tools = createArtifactTools(deps, {
  auth: { name: 'bearer', authenticate: async ({ authorization }) => {
    const raw = /^Bearer\s+(.+)$/i.exec(authorization ?? '')?.[1];
    const record = await tokens.authenticate(raw ?? '', new Date());
    return { id: record.owner };
  } },
});
// then hand `tools.call` to your MCP transport of choice
```

The quotas are enforced in `canPublish` / `canUpdate` before the use case runs, so an agent that
tries a second artifact gets a message naming the limit and the way out (self-host), not a generic 4xx.
