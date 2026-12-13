---
"@artifactkitdev/core": minor
---

Approving an access request now preserves an existing share link, including its password requirement. Private artifacts and explicit restrictions stay private. Hosts can use `withEmailGrant` from `@artifactkitdev/core/domain/access` to apply the same rule when inviting a reader.
