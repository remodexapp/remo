# Elysium settlement integration

## Supported assets and reference

The owner approved HyperCore wrapped-stock spot prices as the settlement basis. The initial catalog is six wrapped xStocks and twelve EQX instruments on Elysium 99901, quoted in bridged USDC. The reviewed assets are recorded in `app/private-stock-catalog.json`; the public deployments are recorded in `app/deployment.json`. Source observations use the reviewed Core spot pairs against USDC index 0. Each whole token is one lot: xStocks use 18 decimals and EQX uses 8. Issuer-specific tokens and prices remain distinct; all 18 markets share one settlement Hub. Do not apply an ERC4626 share conversion a second time to its spot price.

HyperEVM 999 and Elysium 99901 are different networks. The spot price is read on HyperEVM through native read precompiles and delivered to Elysium through its canonical Inbox. It is not an underlying U.S. exchange quote. Website research quotes and informational USDC/USD conversion cannot set contract settlement prices.

## Contract roles

- `HyperCorePriceRelay.sol`: native spot observations, exact token/market identity checks, Core USDC deposit-token checks, source gateway mapping and funded canonical retryables. Any payer can request an observation; it cannot supply a price. Owner registration is append-only and validates the same source metadata.
- `ElysiumReferenceReceiver.sol`: immutable relay alias and quote token, explicit domains, source timestamps/blocks/sequences and maximum delivery delay. Supported stocks are append-only. The owner has no price-setting function.
- `ElysiumStockHub.sol`: stock-scoped escrow and private auctions, exact EIP-712 domain, mandates and batch authorizations, partial and zero fills, exact token transfers and shared-USDC liability checks. Runtime/profile drift stops funding and settlement. Withdrawals remain independent of reference freshness.
- `ElysiumBridgedAssets.sol`: validates reviewed token runtime, decimals, parent asset, gateway reverse mapping and token beacon implementation. It is inlined and needs no separate library deployment.
- `ElysiumStockRiskAccount.sol`: the ELY-only per-user risk account with token-specific base units. Per-order, daily, lifetime, drawdown, expiry, policy-version and revocation controls are checked onchain at execution.

There are three core deployments: one parent relay, one child receiver and one shared Hub. User risk accounts are created on demand. A new 18-market relay deployment needs a fresh gas estimate and the appropriate HyperEVM block size. Healthy sources can update independently through a validated registered-market subset while unavailable sources keep their original observation age.

The initial reference age and maximum delivery delay are both 600 seconds. The Hub band is 100 basis points around the delivered USDC reference. The original source timestamp is preserved; delayed delivery never makes old state fresh. Measure actual delivery latency before activating these parameters.

## Verification and tooling

`node tools/elysium_reference_preflight.mjs` records pinned-block asset/bridge/token/precompile checks. `node tools/elysium_constructor_check.mjs` simulates compiled constructors through public read-only `eth_call`; it never creates persistent contracts.

`node tools/elysium_deployment_plan.mjs --deployer PUBLIC_ADDRESS --operator PUBLIC_ADDRESS` generates unsigned constructor data and predicted CREATE addresses from separate network nonces. Keep the deployment account free of unrelated transactions until the plan is used, or regenerate it. Use `--operators OPERATOR_MAP_JSON` instead of `--operator` when each stock service has its own initialized signing key. The owner must supply that public deployment address before deployment work proceeds.

Run `forge test --offline` in `protocol` for contract checks. `node --test tools/elysium_desk_acceptance.test.mjs tools/elysium_reference.test.mjs tools/elysium_reference_keeper.test.mjs tools/elysium_deployment_plan.test.mjs` exercises the new SDK path and tools locally. The Anvil Inbox delivery is simulated and the local tokens are fixtures.

`tools/elysium_reference_keeper.mjs` builds unsigned updates and estimates child execution and message submission fees. The reference service additionally reserves parent transaction gas inside its reviewed transaction and rolling-day HYPE caps. Signing requires the protected release digest, dedicated payer and authenticated demand. Pending signed orders with a missing reference, or a fresh verified funding approval blocked by the same reference, can wake only their relevant markets. Browsing, public challenges and idle checks cannot authorize payment. Parent inclusion and child delivery are verified separately; see `tools/elysium_reference_service.md`.

## Public activation acceptance

1. Verify the three actual deployed addresses, linked immutables and current runtime hashes against the reviewed plan. No source-chain release can be reused.
2. Execute a real bounded reference update. Verify the source event, canonical Inbox ticket and child receiver event; record delivery time and paid fees. Verify late/replayed delivery cannot refresh state and an expired reference resumes only after a valid new observation.
3. Activate a dedicated ELY operator, HTTPS ingress, relay signer budget, monitoring and reviewed market manifest. Exercise public wallet/Agent access without submitting the first user trade on the owner's behalf.
4. Verify actual asset funding/transfer availability, sponsor submission and price freshness before enabling user orders. Do not represent simulation as mainnet acceptance.
5. Bind the separate ELYS holder token only after its factory/event and owner creator identity are verified.

## Trust and availability

The native timestamp is the time current Core state was observed, not the last spot trade time. Single-market spot prices and a clearing band do not establish manipulation resistance or sufficient depth. The bridge, issuer, gateways, Inbox and token implementations retain their respective trust and upgrade risks. Code hashes of proxies alone cannot detect every implementation-storage change. There is no claim of a bridge audit or proof of underlying equity reserves.

Freshness checks pause settlement on missing or late observations, RPC/sequencer faults and unfunded or failed retryables. This does not guarantee uninterrupted 24-hour settlement. Owner withdrawals avoid the oracle dependency but still depend on the token's transfer rules and custody solvency.

## Primary references

- Hyperliquid native read precompiles: https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/hyperevm/interacting-with-hypercore
- xStocks wrapped asset metadata: https://api.xstocks.fi/api/v2/public/assets/NVDAx (also SPYx and QQQx)
- xStocks on Hyperliquid: https://xstocks.com/news/xstocks-goes-live-on-hyperliquid-bringing-the-markets-deepest-tokenized-equities-framework-to-traders
- Circle HyperCore deposit contracts: https://developers.circle.com/cctp/references/hypercore-contract-addresses
- Canonical alias and retryables: https://docs.arbitrum.io/how-arbitrum-works/deep-dives/l1-to-l2-messaging
- Informational conversion API: https://docs.coingecko.com/reference/simple-price

## Operating-stack completion

The actual native batch payer runs through `agent_keeper.mjs --private-only`, without requiring a legacy public batch contract. The reference update service runs through `elysium_reference_service.mjs`, with persistent submission/delivery recovery and complete HYPE value/gas budgeting. Operations templates are in `ops/ely-dev`; deployments must provision their own protected state, signers, approved release digests and origins. Holder access remains separate from the unimplemented future trading-fee collection.
