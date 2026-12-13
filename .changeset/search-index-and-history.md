---
'@artifactkitdev/core': minor
---

Search gains a bring-your-own index, a per-artifact history summary, and a higher single-artifact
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
