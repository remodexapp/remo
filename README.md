<p align="center"><img src="assets/remo-mark.png" width="96" alt="REMO mark"></p>

# REMO

**Private execution for tokenized equities on Elysium.**

Research issuer-specific stock tokens, authorize a local agent with explicit limits,
submit signed private orders, and verify batch outcomes onchain.

[Website](https://remodex.app) · [Application](https://remodex.app/app/#overview) ·
[User documentation](https://remodex.app/app/#docs) · [X](https://x.com/Remoelysium) · [Security](SECURITY.md)

| Network | Settlement asset | Gas | Market catalog | Core contracts |
| --- | --- | --- | --- | --- |
| Elysium · `99901` | Bridged USDC · 6 decimals | HYPE | 18 issuer-specific markets | 1 relay + 1 receiver + 1 shared Hub |

![REMO production workspace](docs/images/workspace.png)

## Start here

| I want to… | Read |
| --- | --- |
| Understand how an order becomes a fill | [Architecture and execution](docs/architecture.md) |
| Connect a wallet and pair an agent | [User and agent guide](docs/user-guide.md) |
| Run a local preview or the tests | [Development](docs/development.md) |
| Inspect deployed contracts and supported assets | [Contracts and markets](docs/contracts-and-markets.md) |
| Understand holder access | [Token utility](docs/token-utility.md) |
| Review trust assumptions and remaining risks | [Security model](docs/security-model.md) |
| See what this release includes and excludes | [Open-source scope](docs/open-source-scope.md) |

## The execution model

```mermaid
flowchart TB
    W[Owner wallet] -->|Configure and fund| R[Stock-scoped risk account]
    W -->|Pair| A[Local agent]
    A -->|EIP-712 order over pinned TLS| O[Admission operator]
    O -->|Signed decision and sealed batch| K[Settlement keeper]
    K -->|Operator-authorized batch| H[Elysium shared Hub]
    R <-->|Escrow and policy checks| H
    P[HyperCore spot reference] --> X[HyperEVM relay]
    X -->|Canonical Inbox| Q[Elysium receiver]
    Q -->|Freshness and price band| H
    H --> V[Onchain fills and verifiable history]
```

An operator receipt proves an admission decision, not a fill. Settlement rechecks
signatures, nonces, mandate versions, funding, asset profiles and the reference onchain.

## What is included

| Component | Behavior | Implementation |
| --- | --- | --- |
| Research workspace | Markets, watchlists, stock details and Spread Radar | [Browser workspace](app/) |
| Local agent | Browser pairing, persistent signing journal and daily strategies | [Local agent](tools/private_agent.mjs) |
| Scoped authority | Market/session scope, expiry, spending limits, drawdown and revocation | [Risk account](protocol/src/ElysiumStockRiskAccount.sol) |
| Private admission | Pinned TLS, signed batch windows and accept/reject receipts | [Admission](tools/admission_private.mjs) |
| Uniform batch clearing | Shared Hub, partial fills and zero fills | [Settlement Hub](protocol/src/ElysiumStockHub.sol) |
| Reference delivery | Native HyperCore spot reads and authenticated cross-chain delivery | [Reference path](docs/architecture.md#reference-path) |
| Demand-based sponsorship | No new paid price update during idle operation; active demand remains budget-limited | [Reference service](tools/elysium_reference_service.mjs) |
| Holder tools | Wallet verification, balance checks, filters, alerts, CSV and API quotas | [Holder service](tools/holder_radar.mjs) |
| Launch binding | Five-second checks for a verified creator launch through reviewed ELYS HYPE factories | [Launch watcher](tools/holder_launch_watch.mjs) |

## Product views

<details>
<summary>Homepage</summary>

![REMO homepage](docs/images/home.png)

</details>

<details>
<summary>Market workspace</summary>

![REMO market workspace](docs/images/markets.png)

</details>

Screenshots show the production interface with an unconnected wallet. They are
illustrations, not evidence of user volume, current price freshness or fills.
Selected third-party image and animation binaries are omitted from this source
distribution; its existing text/static fallbacks differ from these screenshots.

## Elysium-specific design

- **18 markets, one settlement Hub.** Issuer variants remain separate tokens. Existing equity tokens are not redeployed by REMO.
- **Native token-market references.** HyperCore stock-token/USDC spot state is observed on HyperEVM `999` and delivered to Elysium `99901`. It is not a U.S. exchange quote and does not import HyperCore liquidity.
- **HYPE for gas, USDC for settlement.** USDC/USD display conversion is informational and cannot set the clearing price.
- **Demand-based updates.** Browsing does not authorize payment. Eligible pending orders or verified funding demand can wake only the relevant markets. Gas can be spent even if no fill results.

## Current release and evidence

| Item | Evidence boundary |
| --- | --- |
| Core deployments | Relay on HyperEVM; receiver and Hub on Elysium. See [addresses and transactions](docs/contracts-and-markets.md). |
| Reference delivery | Initial canonical parent-to-child delivery was observed. This is distinct from user trading acceptance. |
| Regression snapshot · 2026-12-11 | 101 Solidity tests and 130 Node tests passed in isolated validation environments. |
| Production admission | All 18 signed read-only ingress checks passed after admission hardening. |
| Public trading evidence | No owner test trade was submitted; the first public trade remains for users. No public fill or volume is claimed here. |
| Holder token | The source binding is initially unconfigured. The watcher publishes the verified binding after the reviewed launch. |
| Fee discounts | Planned for a later release; current contracts do not collect the proposed holder-tier trading fees. |
| Independent audit | No independent third-party audit is claimed. Tests and deployment checks are not an audit certificate. |

The reference expires after **600 seconds**. Settlement uses a **100-basis-point band**
around the eligible reference. A fresh reference does not guarantee liquidity, a fill,
or manipulation resistance.

## Local development

Requires **Node.js 22.13+**, **Python 3**, **OpenSSL**, and **Foundry** (`forge`, `anvil`).
Solidity is pinned to **0.8.37**. Tools use Node built-ins and vendored ethers;
there is no root npm dependency installation step.

```sh
# Static preview using checked-in public deployment manifests.
python3 -m http.server 49273 --bind 127.0.0.1

# In a separate terminal: isolated contract tests.
(cd protocol && forge test --offline)

# Integration tests spawn disposable local Anvil instances.
node --test --test-concurrency=2 tools/*.test.mjs

# Build the static site and local-agent kit.
python3 tools/package_site.py
```

Open `http://127.0.0.1:49273/` or `http://127.0.0.1:49273/app/#overview`.
Install the compiler before an offline test run. Do not fund or approve production
contracts as part of a local test. See [development](docs/development.md) for isolation.

## Repository map

```text
app/                  Browser workspace and public verification manifests
assets/               Styling, REMO marks, fonts and retained licensed media
docs/                 Architecture, guides, security and release scope
ops/ely-dev/          Deployment templates without credentials or live state
protocol/src/         Contracts and shared regression dependencies
protocol/test/        Contract and local integration fixtures
tools/                Agent, admission, keeper, references and holder tools
```

Historical generic contracts remain as test dependencies. They are not additional
REMO deployments or evidence of another chain's activity. The deployment table
identifies the three REMO core contracts. Deployment acceptance JSON records are
historical snapshots; their old activation checklists do not describe current service state.

## Security and disclosure

Validation code is public so custody, signatures, references and limits can be
reviewed. Keys, credentials, live orders, sealed payloads, databases and operational
signing journals are excluded. See the [source scope](docs/open-source-scope.md).

Private intake is **not** end-to-end confidentiality from the operator. Operators,
settlement services and RPCs used for simulation can see submitted order data;
settlement calldata becomes public. See the [security model](docs/security-model.md).

Report vulnerabilities privately through [SECURITY.md](SECURITY.md). Reproduce
findings locally; do not test traffic abuse or transactions against production.

## Contributing and licensing

Read [CONTRIBUTING.md](CONTRIBUTING.md). REMO-authored code is [MIT](LICENSE).
Third-party components, fonts, artwork and integrated footage retain upstream terms;
the whole archive must not be described as exclusively MIT. REMO marks retain
trademark rights. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
