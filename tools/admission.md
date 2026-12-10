# ELY private admission operator

The TLS admission service verifies EIP-712 private orders, signed batch windows and market state before persisting signed decisions. Public startup is gated by `app/chain-config.js::requireDeploymentReady()`. This release includes the deployed Elysium market identities; an independent installation must provision its own protected signing state and reviewed release. An admission receipt is not a fill. The operator sees orders, and status lookup by digest is not wallet-authenticated.

## Local development

Initialize an isolated operator directory, then run it against a loopback fixture manifest and disposable Anvil RPC:

```sh
node tools/admission_private.mjs init --state-dir "$ELY_LOCAL_OPERATOR_STATE"
node tools/admission_private.mjs serve --state-dir "$ELY_LOCAL_OPERATOR_STATE" \
  --local "$ELY_LOCAL_MARKET_RELEASE" --rpc http://127.0.0.1:19545 \
  --port 19443 --settle-local
```

The service binds to loopback TLS. `--settle-local` is only for a local development chain. The default state path must be a private owner-only directory outside served files.

Deployment templates are not production credentials or automatic activation instructions. Operators submit exact sealed jobs to the private-only keeper through the protected spool. Separate stock TLS identities and endpoint verification are provided. The ELYS watcher publishes common holder metadata consumed by the site, admission and Radar; creator identity and scan start remain explicit deployment inputs.

Shared request/concurrency budgets preserve status capacity. Agent and validated-owner quotas apply after their relevant authentication checks. Empty batch windows are ephemeral; unknown/closed-batch rejections do not create durable unbounded rows. Retained legitimate rejection receipts have bounded caches and TTL storage. Accepted receipts remain durable. Pending-work limits and a database intake high-water preserve settlement headroom rather than deleting accepted history. Limits are defined in `tools/admission_limits.mjs`; these controls do not guarantee resistance to every distributed traffic attack.

Run focused local coverage with `node --test tools/admission_private.test.mjs tools/private_agent.test.mjs` in a development checkout with Foundry available.
