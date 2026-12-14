<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/wordmark-reverse.svg">
    <img src="assets/wordmark.svg" alt="ArtifactKit" width="300">
  </picture>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@artifactkitdev/core"><img alt="npm" src="https://img.shields.io/npm/v/@artifactkitdev/core?color=81184F&labelColor=421238"></a>
  <a href="https://github.com/lefthookhq/artifactkit/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/lefthookhq/artifactkit/actions/workflows/ci.yml/badge.svg"></a>
  <img alt="license" src="https://img.shields.io/badge/license-MIT-655767?labelColor=421238">
</p>

**Your artifacts. Bring your own AI.** Give the pages you make with AI a home on your own domain.
Connect an agent through MCP, HTTP, or the CLI to publish HTML, then let another agent update
the same artifact. You control the share link, the stored versions, and the policy that serves the page.

Left Hook runs this shape in production for its staff. `artifactkit` is the same idea, rebuilt as a
hexagonal core you can extend: swap the store, the signer, the event sink, or the comment backend
without touching the domain.

```
nvm use           # Node from .nvmrc (^22.22.2 || ^24.15.0 || >=26); Node 23 crashes jsdom before tests run
npm install
npm test          # 1000+ tests: domain, policies, MCP surface, http, and a conformance suite
npm run demo      # serves on :8788, prints a share link — publish, share, serve, no cloud account
```

## What it guarantees

- **The artifact cannot talk to the network.** It is served with
  `Content-Security-Policy: … connect-src 'none'; sandbox allow-scripts …` and an opaque origin, so
  no fetch, no WebSocket, no cookies, no storage of a real origin. The validator refuses a page that
  would need any of it, and says why in words an agent can act on.
- **A page is one file.** CSS, JS, images, everything inline; libraries only from an allowlist of
  CDNs. Under 512 KB by default.
- **Versions are append-only.** Every update is a new version, and an update carries the version it
  was based on. A stale write is refused with the current version — never a silent overwrite.
- **A share link is a capability, not a login.** 43 random characters, revocable, rotatable, and it
  serves the current version without cookies.
- **A share link can also take a passphrase.** `artifact_share { password }` / `POST /share { password }` /
  `artifactkit share <id> --password …`: 4-128 characters, stored only as a PBKDF2-SHA256 hash and
  dropped when the link is revoked. The form is throttled (10 tries / 10 min per reader, 60 / hour per
  link) before any hashing runs. The visitor gets a password page, then a `?k=` proof signed by that
  hash (12 h, re-keyed whenever the password changes) — still no cookie, still nothing to revoke one
  person at a time. `password: ""` removes it; a rotation keeps it. It is a speed bump for someone who
  has the link, not an account credential — see [`docs/share-password.md`](docs/share-password.md).
- **Staff views are short-lived.** An HMAC view token scoped to one artifact id, valid for minutes.
- **`GET /` can be a lost-and-found page.** Opt in with `home: { signInUrl }`: it tells a reader
  what this host is, how a share link works, and where to sign in. Off by default — see
  [`docs/home.md`](docs/home.md).

## Layout

```
src/
  domain/          pure: no I/O, no framework, no imports from anywhere else in src/
    artifact/      the Artifact aggregate: versions, ownership, the update guard
    anchor/        how a comment finds its block again after a re-publish
    comment/       the CommentThread aggregate
    policy/        page contract + CSP, built from the same limits
  ports/           the interfaces the core needs (and StoreCapabilities)
  application/     use cases: publish, update, get, list, share, unshare, delete, serve, comments
  adapters/        implementations: memory, fs, node runtime (clock, ids, HMAC, lock)
  http/            driving adapter: a framework-free fetch handler
tests/             domain, policy, anchor, comments, http + a store conformance suite
docs/              architecture, ADRs
```

Dependencies point inward. `domain/` imports nothing but itself; `application/` imports `domain/`
and `ports/`; only `adapters/` and `http/` know that a filesystem or `node:crypto` exists. If you
can see an `import` crossing that boundary the other way, it is a bug.

## Ports

| Port | What the core needs | Reference implementations |
|---|---|---|
| `ArtifactStore` | metadata + share index, with capabilities | memory, fs, Cloudflare KV, Postgres, Supabase |
| `GrantStore`, `DocStore` | grants and the `db` capability's documents (ADR 0007; [native stores](docs/native-stores.md)) | memory, fs, KV (docs, state-backed), Postgres, Supabase |
| `BodyStore` | version bodies, keyed `<id>/<version>` | memory, fs, KV, Postgres, Supabase |
| `CommentStore` | threads and comments | memory, fs, KV, Postgres, Supabase, HTTP (another deployment's REST API) |
| `Clock`, `IdSource` | time and ids, injectable | node runtime |
| `TokenSigner` | sign/verify a view token | HMAC (swap for KMS) |
| `EventSink` | `artifact.published` / `updated` / `shared` / `unshared` | console, collecting (tests) |
| `Lock` | optional per-key serialisation | in-process |

On Supabase without a direct connection, `artifactkit/adapters/supabase` does the same through service-role RPCs (see `docs/supabase.md`). Postgres is the one to reach for when more than one writer exists, or when comments need to join to
your users: `createPostgresAdapter({ query })` takes any pool-like client, carries its own
`SCHEMA_SQL`, and answers `atomicConditionalWrite: true, transactionalBodies: true`. The conformance
suite runs against it when `ARTIFACTKIT_PG_URL` is set:

```bash
docker run -d --name artifactkit-pg -e POSTGRES_PASSWORD=artifactkit -p 55444:5432 postgres:16-alpine
ARTIFACTKIT_PG_URL=postgres://postgres:artifactkit@127.0.0.1:55444/postgres npm test
```

### Comments when another app owns the database

`artifactkit/adapters/http` is a `CommentStore` that keeps threads in a deployment which already
owns Postgres, over that deployment's documented REST routes. Use it when the process you are
wiring has no database of its own (an MCP server, a CLI, a worker) but the app next to it does:

```ts
import { createHttpCommentStore } from '@artifactkitdev/core/adapters/http';

const comments = createHttpCommentStore({
  baseUrl: 'https://artifacts.example.com',
  headers: { authorization: `Bearer ${process.env.ARTIFACTKIT_TOKEN}` },
});
```

It speaks exactly four routes: `GET /api/artifacts/:id/comments` (optionally `?anchors=[…]`),
`POST /api/artifacts/:id/comments`, `POST /api/comments/:threadId/replies` and
`PATCH /api/comments/:threadId`. The list route answers `ThreadView` objects; the adapter unwraps
`thread` and returns `ThreadState[]`. Headers are the only credentials it sends — it never invents
a token — and any non-2xx throws with the status and the server's text, so a bad token never looks
like "no comments".

`putThread` is a reproduction, not an upsert: an unknown thread is opened with its first comment,
missing comments are posted as replies in order, and a status change is a PATCH. It is **not
atomic**: the core calls `putThread` with the full new state, so two concurrent writers can both
append the same reply and the app will store both. The owning app assigns thread ids and comment
authors from the authenticated principal, not from the local `ThreadState`. See
[`docs/http-comment-store.md`](docs/http-comment-store.md) for the full caveats.

### Behavioural differences are declared

Backends are not equivalent, so each `ArtifactStore` states what it can promise:

```ts
export interface StoreCapabilities {
  readonly atomicConditionalWrite: boolean;  // can it refuse a stale write atomically?
  readonly consistentListings: boolean;      // is list() immediately consistent?
  readonly transactionalBodies: boolean;     // are bodies all-or-nothing with metadata?
}
```

The reference fs adapter answers `false` to the first, so `updateArtifact` serialises through the
`Lock` port while the memory adapter relies on compare-and-set. Both pass the same conformance
suite; both are honest about what changes. See `docs/adr/0002-store-capabilities.md`.

## Adding an adapter

1. Implement the ports. Declare capabilities truthfully.
2. Copy `tests/conformance.test.ts`'s parameter list and add yours. If it fails, the adapter is not
   finished — do not add an exclusion.
3. If your backend cannot do compare-and-set, either provide `Lock` (single instance) or document
   the last-writer-wins window in your adapter's docstring. Silence here is how data gets lost.

Run the conformance suite locally before opening a PR. After `npm ci`, the whole suite runs on Node 22+
(CI pins 22.22.2 and 24.22.2) with:

```bash
node --import tsx --test tests/conformance.test.ts
```

That runs every parameterised scenario against five adapters on a plain checkout — in-memory,
filesystem, Cloudflare KV, Supabase, and PGlite-backed Postgres (73 tests). A sixth, real Postgres,
joins when `ARTIFACTKIT_PG_URL` is set. `npm test` runs the same suite alongside the rest, and CI's
`test` job runs `npm test` on 22.22.2 and 24.22.2 for every push to `main`.

An adapter is ~100 lines; the existing five are the reference implementations, and the schema for the
Postgres one is in `docs/architecture.md`.

## Try it

Two paths, neither of which needs an account. **In a checkout**, the example host runs on in-memory
storage and development auth (Node version in `.nvmrc`):

```bash
git clone https://github.com/lefthookhq/artifactkit.git && cd artifactkit
npm ci && npm run demo        # serves on :8788 and prints a share link; /docs is the live API reference
```

**With no checkout**, [`docs/minimal-mounts.md`](docs/minimal-mounts.md) has two complete hosts — a
Node service and a Python sidecar — that import the published package and run from an empty directory.

The hosted trial (`demo.artifactkit.dev`, one artifact, seven days, no account) is code in this repo —
`examples/demo-worker.ts` and `wrangler.demo.jsonc` — not a service we currently run: it is **not
serving at that hostname today**. Deploy your own with `npx wrangler deploy -c wrangler.demo.jsonc`;
`docs/demo.md` has the limits and the abuse model behind them.

## Minimal mounts

Two complete hosts, each under 40 lines, that run from an empty directory against the published
package — no checkout, no build step: a Node service and a Python sidecar that drives the HTTP API.
Copy-paste commands and both transcripts are in [`docs/minimal-mounts.md`](docs/minimal-mounts.md).

## Deploy

Canonical host: **artifactkit.dev**; artifactkit.io 301s to it. The reference deployment is a
Cloudflare Worker on KV — `wrangler.jsonc`, `examples/worker.ts`, `examples/redirect-worker.ts`.

```bash
npx wrangler kv namespace create ARTIFACTS   # id → wrangler.jsonc
npx wrangler secret put VIEW_SECRET
npx wrangler deploy && npx wrangler deploy -c wrangler.redirect.jsonc

npx wrangler dev --local                     # or: try it with no account (needs .dev.vars)
```

KV has no compare-and-set and eventually consistent listings; the adapter says so, and
`docs/hosting.md` says what that means (one writer: fine; concurrent agents: use Postgres).

## Artifact state

A published artifact cannot reach the network, so it cannot keep data anywhere by itself. `artifactkit`
gives it a small key-value store written by the viewer chrome on its behalf — the same shape as
`window.storage`, plus an optional compare-and-set:

```js
await artifactkit.storage.set('quiz:state', JSON.stringify(state));
const row = await artifactkit.storage.get('quiz:state');          // { value, rev, updatedAt } | null
await artifactkit.storage.set('doc', next, { expectRev: row.rev });  // throws { code: 'conflict' }
```

Personal by default, `{ shared: true }` for everyone who can see the artifact. 256 KB a value, 20 MB an
artifact. The page learns no URL and no credential: every call is a `postMessage` to the chrome, which
holds the session. Memory and Postgres do compare-and-set; Cloudflare KV refuses it rather than
pretending. See [`docs/state.md`](docs/state.md).

## Capabilities

A page written for Claude's published-artifact runtime (`claude.use('db')`, `claude.use('user')`, …) runs here
unchanged for the capabilities that are served: `user`, `db`, `artifact` (alias `self`), `comments`,
`permissions`, `downloads`, `assets` (uploads served at `/_blob/<id>`), `files` (read-only project files as the viewer). A publisher declares them (`capabilities: { db: {}, user: { scopes: ['profile'] } }`;
omit to keep, `{}` to clear, non-empty is the full set), access is graded `view` < `interact` < `admin` < `owner`,
and everything still travels one `postMessage` channel through the viewer chrome: the page learns no URL and no
credential. `db` has live snapshots, per-path rules and `data/users/<id>` private even from the owner; agents reach
the same documents through the `artifact_data` MCP tool and `/api/artifacts/{id}/data`. Anything not served
(`room`, `sample`, `mcp`, `dictation`) is refused at publish with the reason, never a silent `null`.
Every limit and every difference from Claude is stated in [`docs/capabilities.md`](docs/capabilities.md);
the design is [ADR 0007](docs/adr/0007-capability-runtime.md).

## Activity

Every mutation is recorded with a global `seq`, and `GET /api/artifacts/{id}/events?after=<seq>` reads
from a cursor — long-polling when you pass `wait`. That is how a page, a session shelling in, or a
webhook sender follows an artifact without a websocket:

```
GET /api/artifacts/art_…/events?after=812&wait=25
→ { "events": [{ "seq": 813, "event": { "type": "artifact.state.changed", … } }], "cursor": 813 }
```

`artifact.published` / `updated` / `shared` / `unshared`, `artifact.state.changed` (never with the
value), and comments. Memory, filesystem and Postgres adapters; Postgres is the only one safe across
processes. See [`docs/activity.md`](docs/activity.md).

## Search across versions

The current version is what a link shows, but the text you want is often in one that is no longer
current — the pricing paragraph you deleted, the date you changed. Search reads every version you own:

```
GET /api/artifacts/search?q=March
→ { "matches": [ { "artifactId": "art_…", "title": "Q1 plan", "version": 1,
                   "createdAt": "2026-02-03T11:04:00.000Z",
                   "snippet": "Q1 plan Three bets, one deadline. Why this matters now Renewal motion lands in March. What we ship Partner directory, then the migration guide." } ],
    "scanned": { "artifacts": 1, "versions": 2, "truncated": false } }
```

That is the demo's own call: `npm run demo` publishes v1, changes “March” to “April” in v2, and then
finds the old text in v1.

The same call is the `artifact_search` MCP tool (`{ query, artifactId?, limit? }`). Text search is
linear and exact: split the query on whitespace, and a version matches when every term appears in it,
case-insensitively. One result per matching version — the question is "which versions have this", not
"how many times". The snippet is the page reduced to readable text (no tags, no `script` or `style`
contents, entities decoded but angle brackets kept escaped), at most 160 characters around the first
match. Results are grouped per artifact, and versions are newest first within each artifact.

There is no regex mode: a user-supplied pattern cannot be bounded in V8, so a request that still sends
`mode` other than `"text"` is refused with `invalid` rather than silently downgraded. A host that wants
fancier matching brings its own adapter: the `SearchIndex` port (`Deps.search`) is asked for candidate
`{ artifactId, version }` pairs and nothing else. The use case still reads each candidate body, still
matches the text and still cuts the snippet, so ownership, the bounds and "a snippet is never markup"
stay in one implementation. `null` from the adapter means "I cannot answer this one" and the store
scan runs; `createScanSearchIndex()` is that default, stated explicitly.

Narrowing to one artifact also summarises the answer, so "which version said this" does not need 64
rows diffed by hand:

```
GET /api/artifacts/search?q=pricing&artifactId=art_…
→ { …, "history": { "firstVersion": 1, "lastVersion": 3, "versions": [1, 3],
                    "presentInLatest": false } }
```

`history.versions` is ascending and de-duplicated, computed from the matches already found (no extra
reads). It is absent for a cross-artifact search, which has no single "latest", and absent when
nothing matched.

Bounds are the same in both surfaces, and one artifact may return its whole corpus:

| Bound | Across artifacts | One artifact (`artifactId`) |
| --- | --- | --- |
| artifacts read | 50 | 1 |
| versions read | 200 | 200 |
| HTML reduced | 4 MB | 4 MB |
| matches returned | 50 | 200 |
| snippet length | 160 chars | 160 chars |

`DEFAULT_LIMITS` caps an artifact at 64 edits, so 200 matches is every version it can have; the raise
means the 51st matching version of one page is no longer refused for no reason. `scanned.truncated`
is true whenever a bound, not the store, ended the results. Narrow with `artifactId` (it must be
yours: an unknown id is `not_found`, another owner's is `forbidden`). No ranking and no embeddings: an
embedding needs an API key, and this kernel runs with no account and no secrets.

The search tests are gated by mutation, not by coverage: `npm run test:mutation` applies a table of
deliberate breaks (oldest-first walk, a dropped ownership check, an unclamped snippet, an ignored
index) to a temp copy and fails if any of them survives the suite. It is separate from `npm test`
because it runs the suite once per break.

## Webhooks

Subscribe to events and get a signed POST per delivery — or point the same subscription at Svix and
let them own retries and replay.

```
POST /api/webhooks  { "url": "https://example.com/hooks", "kinds": ["artifact.version.published"] }
POST /api/webhooks/drain      →  { "delivered": 3, "retrying": 0, "deadLettered": 0 }
```

`artifact.created/updated/deleted`, `version.published`, `share.created/revoked`,
`state.changed` (never the value), `comment.*`. HMAC over `${timestamp}.${body}` in
`x-artifactkit-signature`, retries with backoff, dead letters, and auto-disable after repeated
failures. Delivery is a port: `createInProcessSender()` by default,
`createSvixSender()` when a hosted sender fits better. See [`docs/webhooks.md`](docs/webhooks.md).

## Three surfaces

- **MCP** — twenty tools, mountable in any MCP server (below). A connection with `artifacts:read`
  can list, open and search artifacts your account can access.
- **REST** — the same use cases behind `/api/artifacts`, documented by an OpenAPI 3.1 document at
  `/openapi.json` and rendered with Scalar at `/docs`. `npm run openapi` writes `docs/openapi.json`.
- **CLI** — `npx --package=@artifactkitdev/core artifactkit publish ./q1.html --title "Q1 plan"`, plus `update`, `list`, `get`,
  `edit`, `share`, `unshare`, `rm`. `--normalize` wraps an HTML fragment into a complete document, `--capabilities '{"db":{}}'`
  declares the runtime a page uses. `publish file.html --id art_…` reads the current version and updates it.
  The CLI checks effective host limits and uses raw upload tickets when available; `--inline` retains JSON transport. Point it anywhere with
  `ARTIFACTKIT_URL` + `ARTIFACTKIT_TOKEN`.
- **Upload tickets** — for a page too large to pass through an agent's context: the `artifact_upload_url` MCP tool (or
  `POST /api/uploads`) returns a single-use, short-lived URL scoped to one artifact and one operation; `curl -T page.html`
  it and the page is published or updated with the same version guard and permission checks. See
  [docs/capabilities.md](docs/capabilities.md#publishing).

## MCP

### ArtifactKit Cloud

Connect your agent to `https://mcp.artifactkit.dev/mcp` over Streamable HTTP. When your client
opens the OAuth prompt, sign in to ArtifactKit Cloud, accept the Cloud terms, and review the
permissions requested.

**Claude Code**

```sh
claude mcp add --transport http artifactkit https://mcp.artifactkit.dev/mcp
claude mcp login artifactkit
```

**Codex CLI**

```sh
codex mcp add artifactkit --url https://mcp.artifactkit.dev/mcp
```

If Codex needs to sign in again, run `codex mcp login artifactkit`. From a remote terminal,
add `--no-browser` to either client's login command and follow its callback prompt.

A connection with `artifacts:read` can list and open artifacts your account can access.
Approve `artifacts:write` to publish or update them and `artifacts:share` to create share links.
You can revoke a connection under **Connected agents** in your Cloud workspace. See the
[Cloud connection guide](https://artifactkit.dev/docs/cloud/) for other clients and setup options.

### Self-hosting

Publish, list, version, and share artifacts from an MCP client. Open a private inline preview with
comments and replies in an MCP Apps client, or use the review tools in a text client. Mount the tools
on the official SDK or include them in an MCP server you already run.
See the [review tools and hosting guide](docs/hosting.md#artifact-review).

```ts
registerArtifactTools(server, deps, { auth: delegatedAuth(), baseUrl: 'https://artifactkit.dev' });
```

Auth is optional and is a policy: `anonymous` (local), `bearer` (token → owner), `delegated` (the
host server already authenticated). Ownership is always the authenticated principal, never a
model-supplied argument. Details in `docs/hosting.md`.

The Cursor plugin connects to ArtifactKit Cloud over Streamable HTTP and includes the
[artifact review skill](assets/skills/artifactkit-review/SKILL.md). Sign in to ArtifactKit when
Cursor prompts you to authorize the connection. You can also add the endpoint directly or
connect a self-hosted server. See the [MCP connection guide](https://artifactkit.dev/docs/cloud/).
Review and comment tools depend on the connected server. Check its tool list before requesting a review.

## Embeds

Self-hosted deployments can enable read-only iframe links for selected sites. The artifact owner chooses
the allowed origins, expiry and either a pinned version or the latest version. Each grant can be revoked
independently. See the [host setup and API guide](docs/embeds.md).

## Tracking

Events are already a port (`EventSink`), so analytics is an adapter, not an instrumentation pass:
`posthogTelemetry`, `otelTelemetry` (OTLP/HTTP logs) and `fanout` live in `adapters/telemetry`, with
`telemetryEventSink` mapping `artifact.published`, `artifact.viewed` and friends onto them. It sends
the event name, the actor, the artifact id, the version, the channel and a byte count — never the
HTML, the title, an IP, a user agent or anything a reader typed. [`docs/analytics.md`](docs/analytics.md)
has the event contract and a PostHog-wired Worker you can deploy: `examples/lead-magnet-worker.ts`.

## The public demo and the demand signal

`docs/demo.md` is the abuse model for a public instance: Turnstile at signup, one artifact per token,
five versions, 256 KB, seven-day TTL, a separate demo host, and a report queue. `POST /api/interest`
records "would you pay for hosted" votes from the landing page in `site/index.html`.

## Collaboration and access policy

Optional and off unless wired. `Deps.access` takes an `AccessStore` and `Deps.state` the shared-state store; the
Supabase adapter provides both (apply `SUPABASE_COLLABORATION_SCHEMA_SQL` after the base schema). `AccessSettings`
carries a **link role** (`viewer`, `commenter`, `contributor`, `editor`, or `null` for email-only access), **named email grants**
with the same roles, verified-email commenting and optional lead capture. The pure policy is in
`@artifactkitdev/core/domain/access` and its use cases in `application/access`: `accessFor` grants commenting and
editing to verified identities only, editors may update HTML and shared state but never change settings, ownership
or delete, and the owner always has full access. `levelFor` maps the stored roles onto the capability levels (viewer
and commenter `view`, contributor `interact`, editor `admin`, plus an orthogonal `comment` permission; the link
role is capped at `view` for visitors without a verified email; [ADR 0006](docs/adr/0006-access-roles-and-levels.md)), and
the capability service uses it whenever an artifact has settings. A link role above viewer is refused where the
deployment cannot identify visitors (wire a `PrincipalDirectory` or set `Deps.verifiesVisitors`). Hosts own identity verification, the viewer and every route
check; the built-in REST state and comment routes stay owner-only. See [`docs/collaboration.md`](docs/collaboration.md).

### Optional audience analytics (`adapters/posthog`, `Deps.analytics`)

`Deps.analytics` accepts an `AnalyticsStore`. Memory and Supabase adapters provide it; other
adapters can implement the port independently. Supabase deployments apply the exported
`SUPABASE_ANALYTICS_SCHEMA_SQL` after the base and collaboration schemas. No analytics are
collected unless the port is wired. The HTTP handler records successful audience HTML GETs,
excluding owner preview tokens, HEADs and errors. Signed guest claims may provide stable
`visitId` and opaque `viewerKey`; otherwise the handler uses a browser cookie and a new visit ID.
Duplicate visit IDs count once per artifact. Summaries return views, distinct viewers and live
comment counts including replies across versions. Metrics failures do not break page delivery.

These are estimated audience counts, without historical backfill or bot filtering. Hosts should
explain cookie/account identity limitations, authorize summary access and own the analytics UI.
The view table stores opaque identifiers, not raw emails or IPs; deletion cascades with the artifact.

### Component comment bridge (`browser/comments`, `browser/bridge`)

Two comment-targeting paths coexist. The host-injected picker (`comments: true`) needs no artifact code. The
artifact-side `installCommentBridge` reports ephemeral element geometry (`isCommentMessage`, `commentAnchorId`,
`bindAnchor` for exact/rebound/orphan status) for hosts that draw their own picker. Its anchor type and guard are
exported as `ComponentAnchor` / `isComponentAnchor` because `CommentAnchor` / `isCommentAnchor` belong to the
picker protocol. See [`docs/component-comments.md`](docs/component-comments.md).

## Releasing

The npm package is `@artifactkitdev/core`; its executable remains `artifactkit`.
Changesets opens version PRs. Publication is a separate manual GitHub Actions workflow using npm
trusted publishing (OIDC), provenance, and Sean's approval through the `npm-release` environment.
`main` releases to `latest`; Changesets prereleases on `next` release to `next`.

```bash
npm run changeset      # choose @artifactkitdev/core, bump and changelog note
npm run typecheck
npm test
npm run test:package   # actual packed install, public exports/types and CLI
```

Stable and prerelease versions of `@artifactkitdev/core` use npm trusted publishing with GitHub
Actions. A Changesets version PR prepares a release. Sean reviews the packed tarball and approves
the protected publishing job. See the [release runbook](docs/releases.md) and [agent instructions](AGENTS.md).

## Status

Working: domain, policies, use cases, memory + fs + Cloudflare KV + Postgres adapters, HTTP serving, REST API
with OpenAPI + Scalar docs, CLI, MCP tools with optional auth, PostHog/OTel telemetry adapters,
comment threads with anchor binding and drift resolution, interest votes, landing page and an
explainer artifact (`site/`).

Not yet: the React viewer chrome (prototype exists outside this repo), a Postgres adapter, realtime
fan-out for comments, notifications. Drafted and next, in that order.

## Element comments and viewer chrome

Enable automatic element selection with the host's `comments: true` serving option, then mount the optional framework-independent `@artifactkitdev/core/browser/comments` chrome in your trusted viewer. It provides a quiet top-right comment button, an on-demand drawer, replies/resolution, version-aware anchors and configurable document/mockup/presentation/sales-room defaults. No agent-authored instrumentation is needed. See [the integration guide](docs/comments.md) and run `npm run demo:comments` for a local example. Publishing permissions and credentials stay on the host.

A source-checkout [presentation starter](docs/presentation-template.md) extracts stable slides, reveal steps and separate presenter data from the supplied InSite reference. Build it with `npm run example:presentation`; publish only its public HTML if desired.

MIT · © Left Hook
