# ADR 0005 (draft): Identity, the signed-in console, and per-artifact metrics

- Status: proposed
- Date: 2026-12-01
- Owners: Sean (product) / artifactkit maintainers
- Supersedes: nothing. Extends ADR 0001 (hexagonal core) and 0002 (store capabilities).

## Reading this proposal

This is the original December 1 design. The proposed routes and ports below describe a plan.
For the current access model, see [ADR 0006](0006-access-roles-and-levels.md) and
[ADR 0009](0009-invites-and-engagement.md). For hosting and metrics, see the
[hosting guide](../hosting.md) and [analytics guide](../analytics.md).

## Context on December 1

ArtifactKit today has no accounts. A publisher gets a bearer token; the token *is* the
account (`owner = demo_<prefix>` on the demo host, a hashed token elsewhere). Sharing is a
capability URL (256-bit token), not a grant. Comments exist only as a prototype in the viewer
chrome, never in the core. Views are emitted as events
but nothing aggregates them into a number a person can read.

The next thing people ask for after "publish a page and give me a link" is "show me what I
have, who can see it, and what happened to it". That is a console, and a console needs a
subject — an identity — before it can have a list.

## Decision

Add identity to the core as a port, keep token publishers working unchanged, and make every
existing capability (publish, version, share, comment, view) hang off a principal.

### 1. Principal, not user

A `Principal` is `{ id, kind: 'human' | 'token' | 'service', email?, displayName? }`.

- Today's token owners become principals of kind `token` with the same id they already have
  (`tok_…`, `demo_…`). No data migration on the artifact side: `owner` stays the same string,
  now interpreted as a principal id.
- A signed-in person is a principal of kind `human`. Linking a token to a human is an explicit
  `redeem` step, so an agent's token can be claimed by its owner without rewriting artifacts.

### 2. Ports (hexagonal, matching ADR 0001)

| Port | Responsibility | Adapters |
|---|---|---|
| `IdentityStore` | principals, credentials (magic-link token hash, passkey), sessions | sqlite, postgres, supabase |
| `GrantStore` | `(artifactId, principalId, role: viewer\|commenter\|editor)` | sqlite, postgres, supabase |
| `SessionStore` | opaque session ids, 30-day sliding expiry, revocable per device | memory, sqlite, postgres, supabase |
| `MetricsStore` | append-only `view`/`comment` events + daily rollups | memory, sqlite, postgres, supabase |

Storage is an adapter decision, not an identity one. Workers + KV stays the zero-ops default for a
single-node deploy; Supabase Postgres is the hosted profile. The core must not assume either.

Everything else (artifact bodies, versions, share tokens) does not move.

### 3. Auth for the OSS project

- **Email magic link** as the default: no password, no vendor. Sender is pluggable (`MailPort`:
  console sender for local dev, Resend/SES/Postmark adapters for production).
- **GitHub OAuth** as the second provider, because the audience already has it and it gives a
  usable display name and avatar with no extra profile screen.
- Passkeys are a later slice; the session model does not change when they arrive.
- Self-host stays single-binary: if `MailPort` is unset, the console prints the sign-in link to
  stdout — that is the "no email configured" story, not an error.
- **Hosted profile uses Supabase Auth**, the same way lefthook.com and seanspeaks.me already do:
  Supabase owns users, email verification, OAuth providers and sessions; the kit's `IdentityStore`
  adapter reads that session and maps `auth.users.id` to a principal. Self-host keeps our own
  magic-link implementation, so the kit never requires Supabase.
- **Plans, entitlements and metering are Schematic**, not kit code: `Schematic` decides what a
  principal may do (artifact count, analytics retention, lead-gen integrations) and the kit only
  reports usage events. That keeps pricing in the private app repo where it belongs.

### 4. The console (signed-in page)

Routes, all server-rendered, no client framework:

- `GET /login` — email or GitHub.
- `GET /console` — **Your artifacts**: title, version, last change, views (7d / 30d), unique
  viewers, comments, share state. Newest change first.
- `GET /console/shared` — **Shared with you**: artifacts granted to your principal or your
  email, with the grantor and your role.
- `GET /console/a/:id` — one artifact: versions, share links (mint/rotate/revoke), grants
  (invite by email, change role, remove), comments inline with anchor + author + resolve state,
  and a metrics panel (views, unique viewers, comments, referrers).
- `GET /console/settings` — devices/sessions, API tokens, sign out everywhere.

Unauthenticated access to any `/console/*` route redirects to `/login` and back.

### 5. Metrics

- `view` event: `{ artifactId, version, principalId? , viewerHash, ts, referrerHost, country? }`.
  `viewerHash` is `HMAC-SHA256(salt, ip + ua)`, truncated — unique viewers without storing an IP.
  Two artifacts from the same person are not linkable outside the artifact's own rollup.
- Rollups nightly: `views_daily(artifactId, day, views, unique_viewers)`.
- Anti-inflation: one view per (artifactId, viewerHash, 30 minutes); crawler UAs excluded by a
  small allowlist, and the exclusion is reported in the panel rather than hidden.
- Comments counted from the comment aggregate; a comment event is a metric *and* a row.

### 6. MCP and API surface

- `Authorization: Bearer <api key>` resolves to a principal; every existing tool keeps its
  signature. New tools: `artifact_list_shared`, `artifact_grant`, `artifact_revoke_grant`,
  `artifact_comment`, `artifact_metrics`.
- Human sessions and API keys share the same authorization function, so a grant works for both.

## What this explicitly does not do

- No organizations/teams, no roles above `editor`. Team scope is the hosted tier's problem.
- No billing, no plan limits in the core: Schematic owns entitlements and the hosted app enforces
  them. The kit emits usage, it does not price.
- No real-time comment sync (poll on load is enough at this size).
- No public profiles or discovery: an artifact is reachable only by share link or grant.

## Acceptance criteria

1. `npm run demo` still works with no account: local file store, token principal, no login.
2. Sign in with a magic link on a fresh database; publish via CLI with an API key; the artifact
   appears under "Your artifacts" with 1 version.
3. Grant viewer to a second account by email; the second account sees it under "Shared with you";
   revoking the grant makes it disappear on next load.
4. A view from a signed-out reader increments views once and unique viewers once; a second view
   within 30 minutes increments neither; the numbers match the `view` rows in the store.
5. Comment written from the console renders anchored on the artifact page for anyone with view
   access, and is counted in the console.
6. Two tenants (two databases) cannot read each other's artifact by id — proven by a test.
7. `artifact_list` through MCP returns only the calling principal's artifacts and grants.

## Slices (one PR each)

1. Principal + `IdentityStore` + magic-link auth + sessions; token owners mapped to principals.
2. Console shell: `/console` and `/console/shared`, read-only.
3. Grants: `GrantStore`, invite/revoke, share-with-me listing.
4. Comments moved into core + console comment panel.
5. Metrics: view events, rollups, console panel.
6. API keys + MCP tools (`artifact_grant`, `artifact_metrics`), docs and OpenAPI.
