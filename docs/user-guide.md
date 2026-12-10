# Wallet and local-agent guide

[Back to README](../README.md) · [Token utility](token-utility.md)

## Before connecting

Open https://remodex.app/app/#overview. Settlement uses Elysium `99901`, HYPE gas
and bridged USDC. HyperEVM `999` is a different network. Verify destinations
against [contracts and markets](contracts-and-markets.md).

Never paste an owner private key or seed phrase into the website, pairing field,
issue or source configuration. Wallet operations remain in the wallet. The local
agent uses a separate session signer.

## 1. Choose an issuer-specific market

Markets, watchlists, details and Spread Radar are research tools. Choose the exact
issuer variant. Wrapped and EQX versions of the same ticker have separate tokens,
precision and markets. Underlying equity quotes are informational; settlement uses
the exact token's HyperCore/USDC reference. A displayed price is not a guaranteed fill.

## 2. Start and pair the agent

Download the Agent kit from **Trading agent**, extract it into a local directory,
and install Node.js 22.13+. From the extracted kit root:

```sh
node tools/agent_bridge.mjs --origin https://remodex.app
```

The bridge binds to `127.0.0.1:49274` and prints a pairing code. Enter that code in
**Trading agent** and connect. The approved origin is exact. Keep the process
running while you want execution and strategies to work. Pairing does not grant
trading authority, fund an account or approve a token transfer.

## 3. Configure limits and fund

Use **Account & limits** to choose a stock market and configure the session agent,
expiry, budgets and drawdown limit. The risk account checks its policy onchain during execution.
Review approval amounts and destination contracts in your wallet. Deposit bridged
USDC for buys or the supported issuer-specific stock token for sells.

Restrictive updates with the same session signer can apply immediately. Changes
that require delayed activation wait one day. Inspect the pending policy and its
activation time rather than assuming every settings change is already active.

Risk-account deposits require a fresh reference. A first deposit may therefore
wait for valid pricing; eligible funding demand can trigger a budgeted observation.
Do not create repeated approvals or submissions while
the original operation is being reconciled.

## 4. Trade or schedule

Choose side, whole-token lots, limit and expiry in **Trade**. The agent persists
the signed order before private submission. A receipt is not a fill. **Your orders**,
batch receipts and onchain activity distinguish admitted, rejected, pending and
settled work. No matching interest can result in a zero fill.

**Strategies** provides persistent daily limit-order execution. Closing the browser
does not stop a running local agent. Stopping the computer or process does. Restart
recovery uses saved state and status checks.

## 5. Revoke, cancel and withdraw

| Action | Effect |
| --- | --- |
| Revoke agent authority | Invalidates the applicable old mandate version |
| Call risk-account `cancelOrder()` directly | Contract action that increments the policy version and invalidates all outstanding old-version orders; no row-level cancellation UI is implied |
| Change policy | Execution must use current authority/version |
| Withdraw available funds | Owner-controlled, invalidates the current order version, and needs no fresh price merely to withdraw |

Later cancellation cannot undo an already included settlement. Withdrawals still
depend on network availability, token transfer rules and solvent custody.

The lower-level direct-Hub `cancelIntent` interface can target a specific nonce.
It differs from the risk-account `cancelOrder()` action used in the regular
account flow, which invalidates the whole prior policy version.

## Common states

| State | Meaning |
| --- | --- |
| Stale or unavailable reference | Settlement waits; research quotes are not a fallback |
| Accepted | Admission succeeded; inspect subsequent batch outcome |
| Zero fill | No executed amount; compatible interest is not guaranteed |
| HTTP 429 or busy intake | Backpressure; the updated agent retains the exact request and retry eligibility |
| Uncertain acknowledgement | Reconcile the saved order; do not blindly sign a replacement |
| Holder tools locked | Verify wallet/balance; an unbound token gives Base access |

Protect the local session signer, journals and strategy state outside served files.
Do not commit them, share pairing codes, or run duplicated active signer state on
multiple machines. Protect unsettled order digests and receipts as well.
