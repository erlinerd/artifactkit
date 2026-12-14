# Embed an artifact

An artifact owner can issue a read-only iframe link for specific sites. Use a latest-version link for a living briefing or pin a numbered version when a report needs to stay fixed. You can revoke a link without rotating other embed grants or the ordinary share link.

## Enable embeds on your host

Pass `embedGrants` in the dependencies for your artifact and API handlers. Use the same durable store in both handlers, including when the API and artifact viewer run on separate domains. Memory storage is useful in tests. Single-process hosts can use the Filesystem adapter. For PostgreSQL, apply the opt-in `EMBED_GRANT_SCHEMA_SQL` migration exported by `@artifactkitdev/core/adapters/postgres`, then use `createPostgresAdapter(pool).embeds`.

The PostgreSQL grant table has row-level security and no client policy. If the runtime database role differs from the schema owner, authorize that trusted role explicitly. Keep grants out of direct browser database access.

```ts
import { createFsAdapter } from '@artifactkitdev/core/adapters/fs';

const storage = createFsAdapter('./data');
const deps = {
  store: storage.store,
  bodies: storage.bodies,
  comments: storage.comments,
  embedGrants: storage.embeds,
  runtime,
};
```

Existing host authentication still controls who can issue, list or revoke grants. Keep the artifact host isolated from your console and API. When those hosts use separate handlers, give the API handler the same embed policy as the viewer. A host email gate disables iframe links. Setting a passphrase on a share link also pauses embeds, including previously issued URLs, until the passphrase is removed. Per-artifact restrictions that require authenticated access, verified email or lead capture also stop embed requests. Artifacts with private-only runtime capabilities cannot be embedded.

## Issue and use a link

Send an authenticated `POST /api/artifacts/{id}/embeds` as the artifact owner. Omit `version`, or use `null`, to follow the latest version. The default expiry is 30 days. The allowed duration is 1 second to 90 days.

```json
{
  "origins": ["https://docs.example.com"],
  "version": 2,
  "ttlSeconds": 604800
}
```

Choose one to ten exact HTTPS origins with DNS hostnames, including a port when needed. HTTP is available for local testing on `localhost` or `127.0.0.1`. Browsers' CSP matching can also allow an HTTPS upgrade of an HTTP loopback origin. If your iframe is nested inside another viewer, each ancestor origin must match the policy.

The response returns a grant ID, expiry, version selection and a one-time `path`. Prefix the path with your artifact host's origin. Replace `EMBED_PATH` below with that path.

```html
<iframe
  src="https://artifacts.example.com/EMBED_PATH"
  title="Quarterly briefing"
  loading="lazy"
  referrerpolicy="no-referrer"
  sandbox="allow-scripts"
></iframe>
```

The path contains a bearer credential. Redact `/e/` paths from your proxy, CDN and application access logs before enabling embeds. Keep them out of public repositories, analytics and support messages. The browser enforces the framing origins. Anyone holding the credential can request the HTML directly, and scripts within the iframe can see their own URL. Choose a destination whose readers may see the artifact, use scripts you trust, and keep sensitive content behind an authenticated viewer.

The iframe renders the artifact HTML and its local interaction. It does not install the comments picker or the capability bridge. It has no edit, state, comment or other API credential. Its independent sandbox blocks forms, popups and downloads.

## Manage links

Use `GET /api/artifacts/{id}/embeds` to see grants without their credentials. Use `DELETE /api/artifacts/{id}/embeds/{grantId}` to revoke one. If you lose the original path, revoke the grant and issue a replacement.

Expiry, revocation and artifact deletion stop future loads. A stricter audience setting pauses embeds for as long as the restriction applies. Revoke the grant to end access permanently. A page already delivered may stay visible until it reloads, and a recipient may keep a copy. Ordinary share links keep their own access rules and still deny framing.
