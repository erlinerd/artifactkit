---
'@artifactkitdev/core': minor
---

Search across every version you own: the `artifact_search` MCP tool and `GET /api/artifacts/search`.

Loose text is the whole contract — every whitespace-separated term must appear, case-insensitively,
and matching is linear and exact. One result per matching version with a plain-text snippet, and hard
bounds (50 artifacts, 200 versions, 4 MB of HTML, 50 matches) reported through `scanned.truncated`.
There is no regex mode: a user-supplied pattern cannot be bounded in this runtime, so a `mode` other
than `"text"` is refused rather than silently downgraded. Additive: no existing tool, argument or
response shape changed.
