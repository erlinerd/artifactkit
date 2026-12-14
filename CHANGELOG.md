# @artifactkitdev/core

## 0.10.0

### Minor Changes

- c28a81d: Opt into MCP version restore, comment resolution and a provider-neutral allowance lookup. Hosts retain control over authorization and billing. Existing tool mounts stay unchanged.

## 0.9.0

### Minor Changes

- d7b305d: Add opt-in, revocable iframe grants for self-hosted artifacts. Artifact owners can restrict framing to exact origins, pin a version or follow the latest, and expire or revoke individual links. Embed routes serve isolated read-only HTML with no runtime or editing credentials.

### Patch Changes

- 3ce3411: Allow MCP clients that validate tool schemas to remove an existing share passphrase with an empty string. Non-empty passphrases still require 4 to 128 characters.

## 0.8.0

### Minor Changes

- 55c3a53: Approving an access request preserves the default viewer permission for current and future share links. An approval never creates a link or changes explicit restrictions. Hosts can use `withEmailGrant` from `@artifactkitdev/core/domain/access` to apply the same rule. The visitor form now limits on-demand codes to named recipients and verifies submitted codes without replacing them.
  
  Email credentials now require a current grant or a live, unrestricted public link. The visitor page requires a named grant at redemption and offers a separate resend form when enabled.

## 0.7.0

### Minor Changes

- 4c5c1c0: Invites and engagement (ADR 0009): record who was invited with a keyed digest of the mailed credential,
  attribute reads to that invite from the credential itself, and receive a provider's opened/clicked events
  through a verified `EngagementSource` rather than a bespoke webhook handler.
  
  - `InviteStore` port, with memory and Postgres implementations; `invites` on `Deps`.
  - `POST /api/artifacts/{id}/invites` invites one person with an optional note (24h default TTL, grant
    checked first), `GET` lists who was invited and what happened.
  - `POST /api/inbound/engagement/{provider}` accepts a signed provider callback before authentication.
  - `createBrewWebhookClient` (register/list/remove the endpoint) and `createBrewEngagementSource` (verify
    HMAC-SHA256 over the raw body, normalise `email.opened` / `email.clicked`) in
    `@artifactkitdev/core/adapters/message`.
  - The reference HTTP host records a read on every `GET /v/` when `deps.invites` is present, best-effort.
- a43f60b: Search gains a bring-your-own index, a per-artifact history summary, and a higher single-artifact
  ceiling. All additive: no tool, argument, route or existing response field changed shape.
  
  - `SearchIndex` (`Deps.search`) lets a host supply its own algorithm. The adapter is asked for
    candidate `{ artifactId, version }` pairs only; the use case still reads the bodies, enforces
    ownership and every bound, matches the text and cuts the snippet, so "a snippet is never markup"
    has one implementation. `null` means "fall back to the store scan", and `createScanSearchIndex()`
    is that default path, exported alongside the other adapters. The corpus stays the store's — never a
    second copy.
  - A single-artifact search now returns `history: { firstVersion, lastVersion, versions,
    presentInLatest }`, computed from matches already found (no extra reads). Absent for a
    cross-artifact search and absent when nothing matched.
  - The match ceiling is 200 instead of 50 when `artifactId` names one artifact, because
    `DEFAULT_LIMITS` caps an artifact at 64 edits and 64 versions is its whole corpus. The declared
    `limit` maximum rises to 200 on both surfaces; across artifacts 51 still clamps to 50.
  - New `npm run test:mutation` gate: an explicit table of deliberate breaks applied to a temp copy of
    the tree and run against `tests/search.test.ts`, reported KILLED/SURVIVED, non-zero if any survives.
- c256333: Share links can take a passphrase. `artifact_share({ password })`, `POST /api/artifacts/{id}/share { password }`
  and `artifactkit share <id> --password …` set 4-128 characters; the link then serves a password page until
  the visitor enters it and carries an `?k=` proof (12 h, re-keyed when the password changes) instead of a
  cookie. Only a PBKDF2-SHA256 hash is stored (`artifact_meta.share_password_hash`), `""` removes the
  passphrase, a rotation keeps it, and `unshare` drops it. Setting or clearing it emits
  `artifact.share.protected`; metadata responses report `passwordProtected`. Postgres and Supabase needed a
  column and Supabase a schema version bump (`artifactkit_schema_version()` is now 3), because an older
  write function would store the share without the passphrase and leave the link open.
- ca65e48: Search across every version you own: the `artifact_search` MCP tool and `GET /api/artifacts/search`.
  
  Loose text is the whole contract — every whitespace-separated term must appear, case-insensitively,
  and matching is linear and exact. One result per matching version with a plain-text snippet, and hard
  bounds (50 artifacts, 200 versions, 4 MB of HTML, 50 matches) reported through `scanned.truncated`.
  There is no regex mode: a user-supplied pattern cannot be bounded in this runtime, so a `mode` other
  than `"text"` is refused rather than silently downgraded. Additive: no existing tool, argument or
  response shape changed.

### Patch Changes

- a5c783d: Serving reads one body, not the whole version history.
  
  `serveArtifact` rebuilt the `Artifact` aggregate before rendering, so `load()` fetched every version
  body: a page with twenty versions cost twenty body reads per view — on every share link, staff view
  token and rendered route, including the hosted tier. A serve is a projection, not a mutation: it now
  reads the metadata and then exactly the body for the version being served. Behaviour is unchanged —
  share-token revocation, expired view tokens, `accessRev` matching, `?v=` selection, `artifact.viewed`,
  cache headers and the review preview are all untouched — and the unknown-version (`not_found`) and
  missing-body (`Artifact body is missing`) refusals still fire before anything is recorded.
  
  Downstream hosts patching the built `dist/` to do this (lefthook.com's
  `@artifactkitdev__core@0.6.0.patch`) can delete that patch.

## 0.6.1

### Patch Changes

- 29fb96e: docs: the npm README catches up with the repository
  
  The README published with 0.6.0 still said "65 tests" and omitted `nvm use`, the
  conformance command and the two minimal mounts. Three documentation merges landed
  after the release (#57, #58, #59); npm only carries a new README when a version is
  published, so this patch exists to carry it.

## 0.6.0

### Minor Changes

- 60a15e7: A message port with a Brew adapter, and the access surface a host needs to share privately.
  
  **`MessageSender`** — one method, two outcomes. The caller names a transaction the provider already
  knows (template id, automation trigger id, named flow) and passes data; it never builds HTML. `skipped`
  covers no credential, no published flow or a host that suppressed the address; everything else throws,
  because a failure that looks like a send is the bug this port exists to prevent. Adapters:
  `adapters/message/brew` (trigger fire, 422 NO_PUBLISHED_AUTOMATION → skipped), `adapters/message/http`
  (a host's own notification endpoint, so the provider key stays in the service that owns it) and
  `adapters/message/memory` (tests, including a scripted skip).
  
  **Access settings over HTTP** — `GET`/`PUT /api/artifacts/{id}/access`. A link role above `viewer` on a
  deployment without a principal directory is refused with the reason rather than downgraded silently.
  
  **Single-use codes** — `VerificationCodeStore` (`adapters/memory/verification` ships) and
  `POST /api/artifacts/{id}/access/codes`. Six digits from a CSPRNG, hashed at rest, single use, five
  attempts, TTL owned by the store, one live code per (artifact, address), and the plaintext never
  appears in an idempotency key. A code is only issued for an address that already has a grant, so the
  route cannot be used to email strangers or to probe which artifacts exist.
  
  **Access requests** — `AccessRequestStore` (`adapters/memory/access-requests` ships) plus
  `GET /api/artifacts/{id}/access/requests`, `POST …/requests/approve` and `POST …/requests/deny`. Asking
  records a row and notifies the owner; it never grants anything. Approval writes the grant through the
  same `AccessSettings` document the API reads, so an approval cannot create a permission a later read
  would not find. One live request per (artifact, address): a re-ask replaces the row.
  
  Also lands ADR 0008: artifactkit as an app you install and an API you mount — four packages, one
  process, the API merged into the host's unified API, privacy expressed as routing.

## 0.5.1

### Patch Changes

- 7d44048: Fix Postgres event writes when the driver automatically serializes JSON-typed parameters.

## 0.5.0

### Minor Changes

- ee72380: Publish local files in one command with automatic current-version lookup via --id, effective host limits, automatic raw upload on capable hosts and safe older-host fallback.

## 0.4.0

### Minor Changes

- Add an opt-in artifact-host homepage with deployment branding, sign-in and dashboard links.
- 6a1751e: Add a durable activity cursor to Supabase-backed hosts. Viewers receive document and comment updates across server instances, and pages can check `db.live` to offer manual refresh on hosts without a cursor. Apply the updated Supabase adapter schema before enabling live updates.

## 0.3.0

### Minor Changes

- 2e128ee: Compact comment chrome and keyboard shortcuts: the panel is a small floating card instead of a
  full-height sidebar, `c` starts element selection, `m` comments on the whole page, and Esc cancels.
  The shortcut hints sit in the panel footer. The picker already switched the cursor to a crosshair;
  that behaviour is unchanged and now documented next to the shortcuts.
- 2e128ee: Add `@artifactkitdev/core/adapters/http`: `createHttpCommentStore`, a `CommentStore` that keeps
  comment threads in a deployment which owns Postgres, over the documented comment routes
  (`GET/POST /api/artifacts/:id/comments`, `POST /api/comments/:threadId/replies`,
  `PATCH /api/comments/:threadId`). `putThread` is expressed as create/reply/PATCH rather than an
  upsert, so it is not atomic; see `docs/http-comment-store.md`.
- bc01934: Inline comment composer: picking an element opens a thin, translucent box next to it, almost all
  textarea, instead of putting the composer in the corner panel. The picker now reports the element's
  viewport rectangle (optional field, older hosts unaffected), and `commentInline(anchor, rect)` lets a
  host that draws its own picker open the same composer.
- 218e47f: Add owner-scoped MCP tools for previewing artifact versions, reading anchored comments, posting replies and polling event history. Ship a mountable MCP App review panel and an agent skill for the same workflow.

## 0.2.3

### Patch Changes

- 877b117: Prepare the first public npm prerelease of ArtifactKit, including the capability runtime, durable Supabase upload tickets, adapters, browser bridges, and CLI.
- c84c3c1: Prepare a follow-up preview to verify the protected GitHub Actions release workflow and npm provenance after the initial local bootstrap publication. Runtime behavior is unchanged.

## 0.2.3-next.1

### Patch Changes

- Prepare a follow-up preview to verify the protected GitHub Actions release workflow and npm provenance after the initial local bootstrap publication. Runtime behavior is unchanged.

## 0.2.3-next.0

### Patch Changes

- Prepare the first public npm prerelease of ArtifactKit, including the capability runtime, durable Supabase upload tickets, adapters, browser bridges, and CLI.

## 0.2.2

### Patch Changes

- 89ae769: Add a shared upload-ticket ledger to the Postgres and Supabase adapters (`adapter.tickets`). One-time upload tickets now work on serverless and multi-instance hosts: `take` is a single atomic `DELETE ... RETURNING`, `put` admits one mint at a time and sweeps expired rows without a cron. Additive migration: `UPLOAD_TICKET_SCHEMA_SQL` (Postgres) and `SUPABASE_UPLOAD_TICKETS_SCHEMA_SQL` (Supabase, new `artifactkit_upload_ticket` RPC, RLS on); `artifactkit_schema_version()` is unchanged.

## 0.2.1

### Patch Changes

- 2bd3216: Close two server-side authorization gaps in the capability runtime.
  
  - `storage` (the built-in capability, also reached by the legacy `artifactkit.storage` channel) let any principal who could use it write or delete SHARED state. Setting or deleting a shared key now needs the `admin` level (the editor role) or above, as ADR 0006 and `docs/collaboration.md` already said; `as_level` narrows it like every other check. Personal state, and reading or listing shared state, are unchanged.
  - `comments.reply` and `comments.resolve` accepted any thread id, so the right to comment on one artifact reached the threads of another. A thread of a different artifact is now the same `not_found` as one that does not exist.
  - `artifact.publish` re-asserts the `admin` level inside the module instead of relying only on the service gate in front of it.

## 0.2.0

### Minor Changes

- 93e9169: Activity cursor: every mutation is recorded with a global sequence, and
  `GET /api/artifacts/{id}/events?after=<seq>` reads from it — long-polling with `wait`, no websocket.
  Memory, filesystem and Postgres logs; telemetry is a downstream side channel that cannot fail a
  publish.
- d32e3d3: Add an optional AnalyticsStore with memory and Supabase adapters, idempotent audience visits,
  unique viewer and live comment summaries. Exclude owner previews, HEAD and failed requests,
  and support signed visit identities so host iframe renewals do not inflate counts.
- a807314: Export browser storage bridges; add optional access policies and a Supabase state, access and lead adapter. Bind guest frame tokens to link/policy revisions, support authorized editor versions, and check ownership on REST state/comment routes. Existing deployments retain viewer-only public links unless configured otherwise.
- 3aac98f: Artifact state: a `window.storage`-style key-value store a published page can use without network
  access, written by the viewer chrome over `postMessage` and served from `/api/artifacts/{id}/state`.
  Memory and Postgres adapters (with compare-and-set), Cloudflare KV without it, and the caps —
  256 KB a value, 20 MB an artifact — enforced in one place.
- d1d88ab: Webhook subscriptions: signed, filtered, at-least-once deliveries of artifact and state events, with
  backoff, dead letters and auto-disable. Delivery is a port — in-process sender by default, Svix
  adapter for hosted retries and replay.
- 1741595: Capability runtime (ADR 0007, steps 1-3): a page written for Claude's published-artifact runtime
  (`claude.use('db' | 'user' | 'artifact' | 'comments' | 'permissions' | 'downloads')`) runs on artifactkit.
  Publishers declare `capabilities` and a `contract` pin (omit keeps, `{}` clears, non-empty is the full set;
  unknown names and bad config are refused with a reason). Access is graded `view` < `interact` < `admin` < `owner`
  through new `GrantStore` and `PrincipalDirectory` ports, and a new `DocStore` port backs `db` (documents,
  queries, rules, live snapshots driven by `artifact.data.changed`). Every capability rides one postMessage
  channel (`artifactkit.cap`) through the viewer chrome; `artifactkit.storage` stays as an alias. New REST
  `/api/artifacts/{id}/cap` and `/data`, and an `artifact_data` MCP tool. Single-owner deployments are unchanged
  by default. Postgres and Supabase refuse capability declarations until their native adapters land.
- 1fcd6e9: Land the collaboration work on top of element comments: `browser/comments` now also exports the artifact-side
  component bridge (`installCommentBridge`, `isCommentMessage`, `commentAnchorId`, `bindAnchor`; its geometry anchor is
  `ComponentAnchor` / `isComponentAnchor` so the picker's `CommentAnchor` is unchanged). The analytics cookie and the
  injected comment picker compose on the audience route. Adds the `browser/protocol`, `application/state` and
  `domain/access` entry points, and `application/access` and `adapters/posthog` entry points for hosts that consume them.
- 4cde021: Collaboration roles now map onto capability levels (ADR 0006). New `contributor` role (level `interact`) between
  `commenter` and `editor`: signed in, may write where a page's `db` rules allow, may not republish. `domain/access` gains
  `levelFor` (returns `{ level, comment }`), `levelOfRole`, `readAccess` and `ACCESS_ROLES`; `accessFor` keeps its four booleans
  and is derived from `levelFor`. The capability service resolves level and the new `comment` permission from an artifact's
  access settings when it has them (link role capped at `view` for visitors without a verified email; highest of link and
  email grant wins), otherwise as before. `comments.create|reply|resolve` need `comment`; `user.can('comment')` and the `/cap`
  manifest's `comment` report it. New `grantStoreOverAccess` (`artifactkit/adapters/grants`) projects the settings as a
  `GrantStore` read model. `setAccessSettings` refuses a link role above `viewer` when the deployment cannot identify
  visitors (wire a `PrincipalDirectory` or set `Deps.verifiesVisitors`), and `getAccessSettings` returns
  `canIdentifyVisitors`. No SQL migration: `contributor` is a new value in an existing jsonb document. Before rolling back to a
  build without it, set any `contributor` grant back to `commenter`. The capability-runtime ADR is renumbered 0007.
- 1a3fa13: Serving and publishing for the capability runtime: the serving handler installs the `claude.use` shim into pages that
  declare capabilities (a build-time, self-contained script; pages that declare none are unchanged and the CSP is
  unchanged), `mountCapabilities` mounts the viewer-side broker in one call, `normalizeFragment` and a `normalize`
  option wrap an HTML fragment into the complete document the contract requires, and the CLI gains
  `publish`/`update` options (`--normalize`, `--capabilities`, `--contract`, `--expected-version`, `--upload`).
  New `artifact_upload_url` MCP tool and `POST /api/uploads` mint one-time upload tickets; `PUT
  /api/artifacts/{id|new}/upload/{ticket}` accepts the page without it passing through an agent's context.
- f5e280a: Native Postgres and Supabase stores for the capability runtime (ADR 0007, step 5): `GrantStore` and
  `DocStore` (`adapter.grants`, `adapter.docs`) with SQL where/order/limit/cursor pushdown, atomic batches and
  conditional writes, and the artifact store now keeps a page's runtime `capabilities` and `contract`, so
  publishing a declaration is no longer refused there. The schema is additive and idempotent; run `adapter.schema`
  (Postgres) or `SUPABASE_SCHEMA_SQL` before deploying, see `docs/native-stores.md` for order, upgrade and rollback.
  `DocStore` gains an optional `countIn`.
- 77432a4: New `artifactkit/adapters/supabase`: store, bodies and comments over the Supabase Data API with an
  injected service-role client and narrow, service_role-only RPCs (atomic expected-version writes, bodies
  committed with metadata). Installing from git now builds `dist/` (`prepare` script), and
  `registerArtifactTools` gains `schemaAdapter` (McpServer needs Zod, not JSON Schema) and `only`.
  
  The optional `ArtifactStore.putWithBodies` commit keeps concurrent Supabase updates paired with their
  operation-owned HTML; metadata-only writes cannot flush staged content, and reads expose committed bodies only.
  
  Unsharing now persists the cleared share token, allowing a subsequent ordinary share to mint a working link.
- f45eb76: View events, a PostHog exemplar deployment, and an optional email gate in front of share links, so a
  published artifact can be handed out as a lead magnet.
- c254e7f: Add an optional PostHog audience adapter with stable visit identities, a parameterized saved endpoint,
  bounded caching and request deadlines. Allow unavailable audience counts to be represented as null,
  so deployments can still show live database comment counts when their analytics provider is down.
- 24c478d: Add optional, customizable browser comment chrome with automatic element selection, a quiet comment button and an on-demand discussion drawer. Include framework-independent clients/protocol helpers, host-enabled picker injection for framed views, and experience presets. Enforce owner isolation and displayed-version existence on HTTP comment routes.
- 11422e9: Adopt the @artifactkitdev/core package name while preserving the artifactkit CLI. Repair the domain entry point, ship sources for declaration maps, and verify public exports from an installed tarball. Releases use Changesets, approved GitHub Actions OIDC publishing with provenance, and separate latest/next channels.
  
  Align the supported toolchain with Node 22.22.2+, Node 24.15+ or Node 26+, and npm 12.2.3+. Export the documented browser bridge, web runtime and Svix adapter entry points.
- 008d834: Capability runtime, Tier 2 (ADR 0007): `assets` and `files`. `assets` stores images, SVG (sanitised through a
  strict allowlist on upload), video, PDF, fonts and text files for an artifact (20 MiB, CSS/JS 16 MiB, SVG 2 MiB,
  per-artifact quota with `usage`), writer-only, served at `/_blob/<id>` with `nosniff`, a sandboxing CSP and
  SVG-as-image-only, behind a new `AssetStore` port (memory and filesystem adapters). `files` gives a page
  read-only `list`/`read`/`download` of a host-registered source as the viewer, behind a new `FileSource` port and
  a `FileAuthorizer` (local directory with a symlink-safe jail, git at a ref, memory), with `asSampleTools()`;
  an unauthorised viewer gets `not_found`, never a prompt. A page that declares `assets`, `files`, `mcp` or
  `sample` can no longer be shared by public link. View tokens now verify their prefix.
- 2e54edd: Capability runtime, Tier 3: `room`, `sample`, `mcp` and `dictation` are served (ADR 0007 §7, claude-0.2.75).
  `room` is realtime moments and presence over a long-polled `RoomHub` (in-process adapter), with topic sends
  gated by the viewer's current level; `sample` streams a model answer with page-supplied tools through a
  `Sampler` (Anthropic Messages adapter, host key, per-viewer consent, rate limits and the contract's cache);
  `mcp` calls tools on host-registered servers through a `ToolGateway` (streamable-HTTP client) under the page's
  manifest allowlist, with host-held credentials, so a page that declares it can never be public; `dictation` is
  chrome-only with a pluggable recognizer. New adapter exports `adapters/room`, `adapters/anthropic`,
  `adapters/mcp`. A capability whose port is not wired is not served and resolves `null`.
- 8c8edeb: Adapter authors: `StateStore.put` now returns the `StateEntry` it committed, and the store assigns
  `rev` (previous rev + 1) atomically with the write; the `rev` on the argument is ignored.
  `putIfRev` is unchanged. `StateService.write` returns that entry instead of re-reading, so concurrent
  writers can no longer be handed each other's value or revision. Memory and filesystem serialise per
  key in-process, Postgres and Supabase bump `rev` inside the write statement, and Cloudflare KV keeps
  its documented last-write-wins limit. Redeploy the Supabase collaboration schema: `artifactkit_state`
  now returns the committed row on a put.

### Patch Changes

- a2445d0: Adopt the Bracketed Overprint identity for project artwork, the standalone site, and the default comment and email-gate colors. Existing comment theme properties continue to work.
- 090e555: Capability runtime review fixes, round 4. The `room` chrome provider keeps its poll cursor across a transient
  poll failure (it rewound to 0 and re-delivered what the page already had); the cursor resets only when the hub
  no longer knows the peer or the label changed. The SVG sanitiser declares `xmlns:xlink` on the root whenever any
  retained descendant uses an `xlink:` attribute (a `<use xlink:href>` otherwise came out as invalid XML). The
  Anthropic sampler treats a stream that closes cleanly before `message_stop` as an interrupted answer
  (`upstream_error` with the partial text) instead of a successful, cacheable one, and reads a final SSE frame that
  has no trailing blank line. `db` watches also re-read on `artifact.updated` and `artifact.published`, so a rules
  change that makes a path private is reported instead of leaving a stale snapshot.
- 438550e: Capability runtime review fixes. `db` writes commit against the version they read and retry on a lost race
  (bounded; a pinned write still conflicts), so parallel writers no longer lose a merge or reuse a version; a store
  without compare-and-set is serialised with the runtime lock (`createDbService({ lock })`). A `db` query cursor is the
  last row's sort tuple (`{ id, value }` or `{ id, missing: true }`) and resumes strictly after it, so deleting or
  editing the cursor's document, or ties on the ordered value, no longer repeat or skip rows; a native `DocStore.query`
  must start strictly after that tuple. File-listing cursors are UTF-8 safe. The viewer chrome (`mountCapabilities`)
  polls the new `GET /api/artifacts/{id}/cap/events` with the viewer's own credential (events limited to what that
  viewer may see), reports a refused poll through `onActivityError` and `activity.state()`, wraps `assets`, `mcp` and
  `room` in their converting providers, and advertises chrome-only capabilities (`downloads`, `dictation`, `sample`)
  only when a provider was supplied.
- a0ffe7a: Review fixes for the capability runtime. `db.acquire()` now stores the new lease, so a renewal extends the expiry and a
  rival is refused until it ends (previously the old lease was restored and several holders could win in a row). A `db`
  query on a native `DocStore` that has to hide unreadable documents asks the store for a wider window until the page is
  full, so a limit no longer loses readable rows behind unreadable ones; a `DocStore.query` may therefore be called again
  with a larger `limit` and the same cursor, and must keep its ordering. A batch is checked against
  `maxDocsPerCollection` per collection (net of its own deletes), and a conditional delete that loses mid-batch on a
  non-atomic store is a `conflict` carrying the `applied` count. The browser `sample` provider ends every subscription
  when a run finishes, joins one, or answers from cache, so a page no longer runs out of its 64 host subscription slots.
- cd2c46f: Viewer chrome: an artifact page can no longer reach what it was not given. `createCapabilityHost` now enforces the
  manifest on every request (a capability absent from it is refused with `not_granted`, with no provider call, and
  lookups ignore `Object.prototype`), accepts only the operations a page's own namespace defines (`PAGE_OPS`; `ops`
  extends it for a custom capability), and refuses cyclic, over-deep or over-large arguments. `mountCapabilities`
  registers a chrome-supplied provider only when the server's manifest lists it for the viewer, so a guest cannot
  start member-only dictation. A page can no longer send `permissions.record` to fabricate a consent (the chrome's own
  dialog writes it), overlapping `permissions.request` calls ask once, `artifact.publish` never takes the page's
  `loadedVersion`, and the comments provider validates what it hands to the shell's UI. Subscriptions: a provider that
  refuses synchronously frees its slot and answers, a reused subscription id is refused instead of orphaning the first
  stream, and `unsubscribe` is scoped to its capability. `mcp` cache identities cannot collide through crafted server or
  tool names. A `db` batch's artifact-wide document cap counts net growth, so deleting one document to create another
  at the limit is allowed.
