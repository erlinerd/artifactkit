# 0009 — Invites and engagement evidence

Status: proposed

## Context

The kit can already send mail (`MessageSender`, a named provider transaction) and can already decide who
may read a page (ADRs 0004 and 0006). What it could not do was connect the two.

Two facts were being dropped on the floor:

1. **The offer.** A credential was mailed to an address at a moment in time. Without that record, a read
   is anonymous, and there is nothing to attach a later "opened"/"clicked" to.
2. **The evidence.** Whether the mail was opened, and whether the link in it was clicked, is known only to
   the provider, and reaches a host only as an inbound delivery. Nothing in the kit could receive one.

The awkward part is that these two facts are *not* the same fact, and hosts conflate them constantly. An
opened mail is not a read. A read is not an open. A person can do either without the other, and one number
standing in for both is a number that cannot answer "did Jay actually look at it?".

## Decision

**An invite is a first-class record, and the credential is stored only as a keyed digest.**

`InviteStore` keeps `(artifact, email, role, digest, sent, expires, opened, clicked, viewCount)`. The
digest is produced by `runtime.signer`, the same signer the access code path uses, so:

- rows are safe to list, export and back up — a dump is not a set of working links;
- someone holding the database but not the secret cannot confirm a guessed link.

Recording is idempotent **by digest**: re-sending the same link is the same invite. A newly minted link
(a resend after expiry) is a new invite, which is what it is.

**A read is attributed by looking the digest up, not by a cookie.**

The serving path has the credential and nothing else. `recordView` turns it into a digest, looks up the
invite, appends a view row and bumps the counter in one statement. A read with no credential — the owner
looking at their own page — is recorded as `staff` and names nobody. Attribution therefore needs no
identity, no cookie, and no query string the caller did not already have.

**Inbound provider events are a port, not a webhook handler.**

`EngagementSource` is "a verified source of engagement facts", not "our route". The adapter verifies
before it parses (`read` receives the raw bytes, because a signature covers bytes), and returns one shape:
`{kind, email, at, provider}`. Everything else a provider sends — bounces, deliveries, its own pings — is a
null, answered with 200 so it is not retried.

The first of each kind wins. Providers retry, people reopen mail; `openedAt` is set only when it is null,
so a retry cannot move history later. An event that matches no invite is acknowledged and dropped: it is a
fact about a mail we did not send, not an error.

**Brew is the reference provider, not the interface.** `createBrewWebhookClient` registers the endpoint
and returns the signing secret Brew mints; `createBrewEngagementSource` verifies HMAC-SHA256 over the raw
body with that secret. A URL key is supported as a documented fallback for hosts that cannot provision a
second secret — weaker, because URLs end up in logs, and it is not the default.

## Consequences

- A host wires three optional things: `deps.invites`, `options.engagement.brew`, and a call to
  `recordView` from its serving path. Missing any of them degrades to "invites are sent but not
  attributed", never to a broken page: a ledger that throws costs a row, not a reader.
- `POST /api/artifacts/{id}/invites` mints a view token (the same `v1.` credential the access page mints
  after a code), records the invite, then sends the mail. The grant is checked *first*: an invite never
  widens access, it only reaches an address the artifact already admits.
- The default lifetime is 24 hours and configurable per call: a link in a mailbox is a bearer token.
- The route is unauthenticated by design and runs before the auth policy, like the upload ticket route.
  Its credential is the signature, and a deployment with no verification configured refuses every delivery
  rather than trusting callers.
- Storage: memory and Postgres implementations are in the box; a host on Supabase or Blobs implements the
  port. The digest column is unique and indexed because it is on the serving path.
- Out of scope: rewriting links to track clicks at our own domain. Providers already count clicks at their
  redirect; doing it ourselves would put a tracking hop inside transactional mail.
