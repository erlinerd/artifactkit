# Optional MCP tools for hosted installations

Pass the capabilities you want to `createArtifactTools` or `registerArtifactTools` from
`@artifactkitdev/core/mcp`. All four tools are off by default.

```ts
const tools = createArtifactTools(deps, {
  auth,
  restore: true,
  resolveComments: true,
  usage: {
    billingUrl: 'https://your.example/account#billing',
    async usageFor(owner) {
      const { remaining, limit } = await accounts.readAllowance(owner);
      return { remaining, limit };
    },
  },
});
```

Use authenticated owners and enforce permissions on each tool. Reserve `artifact_restore`
for editors with owner approval. It copies an earlier HTML body into a new revision using
`id`, `version`, and `expectedVersion`. Existing share links follow the new revision.
Authorize `artifact_comment_resolve` separately from replies. Send `id`, `threadId` and a
boolean `resolved`. False reopens the thread.

`artifact_usage` accepts no arguments. The server supplies the owner. Omit the URL for
usage-only installations. A static HTTPS account page enables `artifact_upgrade`.
Never put checkout credentials or personal information in this URL. The host may offer
URL elicitation for an explicit upgrade request. Authenticate the account again on that
page and verify settlement with the provider before increasing the allowance. Never
infer payment from the agent, a redirect, or acceptance of an elicitation.
Keep payment processing, webhooks and atomic quota enforcement in the host.
