---
"@artifactkitdev/core": minor
---

Approving an access request preserves the default viewer permission for current and future share links. An approval never creates a link or changes explicit restrictions. Hosts can use `withEmailGrant` from `@artifactkitdev/core/domain/access` to apply the same rule. The visitor form now limits on-demand codes to named recipients and verifies submitted codes without replacing them.

Email credentials now require a current grant or a live, unrestricted public link. The visitor page requires a named grant at redemption and offers a separate resend form when enabled.
