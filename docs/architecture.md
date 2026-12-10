# Architecture and execution

[Back to README](../README.md) · [Security model](security-model.md)

## Authority boundaries

| Boundary | What crosses it | What authorizes it |
| --- | --- | --- |
| Wallet to agent | Pairing and a stock-scoped mandate | Owner transactions and local pairing |
| Agent to operator | Signed limit orders over pinned TLS | Agent signature, market identity and current mandate |
| HyperEVM to Elysium | Token spot observations | Canonical Inbox alias, chain domains, source time/block and sequence |

The browser is a user interface. The settlement and risk-account contracts enforce
execution rules; displaying a limit does not make it enforceable.

## Order lifecycle

```mermaid
sequenceDiagram
    actor Owner
    participant Agent as Local agent
    participant Operator as Admission operator
    participant Keeper as Gas-paying keeper
    participant Hub as Elysium Hub and risk account
    Owner->>Hub: Configure mandate and fund account
    Owner->>Agent: Pair browser with local bridge
    Agent->>Operator: Request signed batch window
    Operator-->>Agent: Signed window and market identity
    Agent->>Agent: Persist exact EIP-712 order
    Agent->>Operator: Submit signed order over pinned TLS
    Operator-->>Agent: Signed acceptance or rejection
    Operator->>Keeper: Exact operator-authorized batch
    Keeper->>Hub: Submit batch
    Hub->>Hub: Check signature, policy, funds and reference
    Hub-->>Owner: Full, partial or zero fill recorded onchain
```

The EIP-712 domain binds the chain, Hub and stock market through a 32-byte
stock-address salt. The signed order binds owner, agent, side, lots, limit
price, policy version, nonce, expiry and batch ID.
Orders from different chains, markets or policy versions are not interchangeable.
Admission does not guarantee execution or counterparties.

## Clearing and custody

One Hub serves all registered issuer-specific markets. Each batch clears at a
uniform price inside the delivered reference band, respecting signed limits.
Without compatible interest, an order can finish with zero execution.

Stock balances use reviewed precision: 18 decimals for wrapped xStocks and 8 for
EQX. USDC has 6 decimals. Prices are USDC micros per whole token; one lot is one
whole token in the current format. Issuer variants remain distinct.

Shared USDC liabilities are checked against custody. The risk account adds
per-order, daily, lifetime, drawdown, expiry and session controls. Changing or
revoking authority invalidates the applicable old version at execution.

## Reference path

```mermaid
flowchart TB
    C[Reviewed HyperCore stock-token / USDC spot pair]
    R[HyperCorePriceRelay on HyperEVM 999]
    I[Canonical Inbox and retryable message]
    Q[ElysiumReferenceReceiver on 99901]
    H[ElysiumStockHub]
    C -->|Native read precompiles| R
    R -->|Source observation| I
    I -->|Authenticated parent-contract alias| Q
    Q -->|Original timestamp and 600-second age| H
```

Callers pay for an observation; they cannot supply an arbitrary price. Source time
survives delivery. Parent inclusion is not child delivery, and delivery does not
make old state fresh. The Hub rejects stale/missing references and uses a
100-basis-point band. The reference is not a U.S. exchange quote.

## Paid updates and recovery

| State | Paid update behavior |
| --- | --- |
| No eligible demand | No new reference transaction |
| Browsing, challenge or quote read | Does not authorize payment |
| Valid pending order needing a reference | Only demanded markets are eligible |
| Fresh verified funding approval blocked by a missing reference | May wake the relevant reference for a first deposit |
| Previously signed transaction unresolved | Reconcile the original transaction rather than invent a second payment |
| Budget or balance insufficient | Do not begin an unaffordable update |

Gas and retryable submission can cost HYPE even if no fill results. Budget caps
are deployment settings, not a fixed per-trade price promise.

The agent journals orders before transmission. Lost acknowledgements are reconciled
by status instead of a replacement signature. An authenticated HTTP 429 can permit
an exact saved-request retry. Admission uses shared budgets, reserved status
capacity, agent/authorized-owner quotas and bounded rejection retention. Empty
windows are ephemeral; accepted receipts remain durable. The database high-water
is an intake threshold with settlement headroom, not a hard SQLite size ceiling.
