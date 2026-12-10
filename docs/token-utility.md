# Project-token utility

[Back to README](../README.md) · [User guide](user-guide.md)

The project token unlocks offchain research tools. It does not replace HYPE gas,
USDC/stock funding, or the signed authority needed to execute an order.

## Access tiers

| Feature | Base | Mid · 1M | Core · 5M |
| --- | --- | --- | --- |
| Public application and research views | Yes | Yes | Yes |
| Holder-only advanced Radar filters | No | Yes | Yes |
| Active price/spread alerts | 0 | 3 | 50 |
| Authenticated data requests/hour | 0 | 60 | 300 |
| Batch alert creation | No | No | Yes |
| CSV export | No | No | Yes |
| Holder-tier trading-fee discount | Not implemented | Not implemented | Not implemented |

Thresholds assume the reviewed 1-billion supply. Helpers proportionally scale
whole-token thresholds if another supply is explicitly configured. Balances use
actual token decimals.

Alerts are price/spread conditions, not trade instructions. The server checks them
every 30 seconds using sufficiently fresh sources. They trigger once. The allowance
counts active alerts, not lifetime notifications; remove/recreate to rearm. Browser
notifications need the page open. Recorded triggers remain available on return.

## Verification

```mermaid
flowchart LR
    W[Wallet] -->|Sign challenge| S[Short-lived authenticated session]
    S --> B[Read token balance on Elysium]
    B --> T[Compute holder tier]
    T --> G[Server-enforced features and quotas]
```

Connection alone is not identity verification. The backend checks the signed
challenge and current balance. UI button visibility is not authorization. An
invalid/unavailable binding cannot establish higher access.

## Automatic CA binding

The watcher checks reviewed ELYS HYPE-pool factories every five seconds for a
successful direct launch by the configured creator on Elysium `99901`. It verifies
factory identity, event/receipt attribution, code, decimals and supply. It can bind
from the latest chain head without waiting for finality; a later successful scan
invalidates a binding orphaned by a reorg.

The polling interval is not a guaranteed binding latency. RPC/receipt availability
can delay checks. Multiple matching launches or unsupported routes fail closed.
`app/holder-utility.json` starts unbound in source; the running watcher publishes
verified metadata separately. A token merely sent to the creator is not a project launch.

## Fees and non-promises

Fee collection and holder-tier fee reductions are planned for a later release.
Fee helper values do not make them active contract charges. This release does not
promise dividends, revenue share, token-price support or returns. Holding the
project token grants no ownership of the equity tokens or their issuer reserves.
