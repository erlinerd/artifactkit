---
"@artifactkitdev/core": patch
---

Serving reads one body, not the whole version history.

`serveArtifact` rebuilt the `Artifact` aggregate before rendering, so `load()` fetched every version
body: a page with twenty versions cost twenty body reads per view — on every share link, staff view
token and rendered route, including the hosted tier. A serve is a projection, not a mutation: it now
reads the metadata and then exactly the body for the version being served. Behaviour is unchanged —
share-token revocation, expired view tokens, `accessRev` matching, `?v=` selection, `artifact.viewed`,
cache headers and the review preview are all untouched — and the unknown-version (`not_found`) and
missing-body (`Artifact body is missing`) refusals still fire before anything is recorded.

Downstream hosts patching the built `dist/` to do this (lefthook.com's
`@artifactkitdev__core@0.6.0.patch`) can delete that patch.
