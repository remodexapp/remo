# Elysium native reference service

The service prepares HyperEVM 999 relay transactions from registered HyperCore spots, the canonical Inbox and the Elysium receiver. HyperEVM confirmation and observation on Elysium 99901 are checked separately. The systemd unit and CLI use the independent approval at `/etc/remo/enable-reference-service`. Serving a website or reading a quote does not authorize a paid update.

## Release attachment

1. With Node 22 and the dedicated service account, run `node tools/elysium_reference_service.mjs --init --state-dir /var/lib/remo-reference`. Initialization is offline and prints the new public payer address. It creates `reference-payer.key` in mode `0600` inside a mode `0700` state directory. The signer pays parent gas and locks the HYPE needed for the Inbox retryable.
2. After deployment, prepare `/etc/remo/reference-release.json` with the exact verified contracts and a reviewed HYPE budget. Put the independently reviewed lowercase SHA-256 digest of the file in `NEWLEAF_ELY_REFERENCE_RELEASE_SHA256` in `/etc/remo/reference.env`. The service preserves this digest and payer in its state. Review a release change and reconcile its outstanding journal before switching state or signer.
3. Run `node tools/elysium_reference_service.mjs --once --release /etc/remo/reference-release.json --release-sha256 DIGEST` to inspect the unsigned parent transaction and fee ceiling. The preview never reads the signer key. It depends on the deployed contracts and the configured payer's balance and nonce.
4. After reviewing the funded payer, immutable routing, runtime hashes, release file and caps, have an administrator place the exact approved lowercase SHA-256 in `/etc/remo/enable-reference-service` as a root-owned regular file readable by the service and writable only by root. The service checks the digest before signing or resuming work. Both `--once --broadcast` and `--watch --broadcast` require `--state-dir`, `--release`, `--demand-dir` and `--market-release`. The watch loop checks demand every five seconds; it does not pay on each check. Keep order admission gated until live cross-chain delivery, cost and freshness recovery are measured.

## Authenticated demand

The demand directory is private to the operator and readable by the reference
service. In the REMO templates its owner is `remo-operator`, group is
`remo-reference`, directory mode is `2750`, and signed hint files use `0640`.
It must remain outside the website root. The hints contain only sealed orders
and expire within thirty seconds unless a pending batch renews them.

Before any new signature, the payer verifies the operator certificate,
original order signatures, market/runtime binding, current grants, recognized
risk-account code, collateral, unused nonce/batch and expiry. Full valuation,
drawdown and settlement simulation still run after an authenticated fresh
reference reaches Elysium. A fresh direct token approval can also request a
reference for an actual owner-funded risk-account deposit; historical,
revoked, consumed, unfunded or unrelated approvals cannot keep it active.

There is no public refresh endpoint. Empty challenges, rejected requests,
browser polling and idle service checks cannot request payment. Only the
relevant reviewed markets are relayed. An already signed transaction journal
continues recovery independently of new demand so its nonce is not abandoned.

The release uses these fields.

| Field | Reviewed value |
| --- | --- |
| `format`, `status` | `newleaf-ely-reference-release-v1`, `verified` |
| `sourceChainId`, `targetChainId` | `999`, `99901` |
| `relay`, `inbox`, `receiver` | HyperEVM relay, canonical HyperEVM Inbox and Elysium receiver addresses |
| `relayRuntimeHash`, `inboxRuntimeHash`, `receiverRuntimeHash` | Lowercase `0x`-prefixed keccak256 runtime bytecode hashes |
| `quote`, `stocks` | Elysium USDC and the ordered Elysium stock token list returned by the relay |
| `payer` | Dedicated address created by the offline initialization command |
| `maxDeliveryDelay`, `refreshAfter` | Reviewed delivery window, currently `600`, and positive refresh interval below `600`, in seconds |
| `maxTransactionWei`, `maxDailyWei` | Decimal strings in HYPE wei covering retryable value plus maximum parent gas for a transaction and the rolling 24-hour window |

## Restart and recovery

`--status --state-dir /var/lib/remo-reference` reads the journal offline and shows the hash, nonce, reserve and latest reconciled status. The SQLite journal commits the raw transaction, hash, nonce and worst-case reserve before the first RPC send. A lost RPC acknowledgement can trigger a retry using the same signed transaction at most once per minute. Every fresh transaction must fit both reviewed caps and the current payer balance. Successful parent receipts charge their full retryable value and actual parent gas against the rolling cap. Reverted receipts charge parent gas.

The relay samples every registered spot independently and returns zero for an unavailable market. Each paid message updates the healthy markets selected from that sample, with prices read again on chain when the transaction executes. Shared Inbox or USDC route failures stop publication. Unavailable markets keep their last authenticated observation, which expires under the Hub freshness limit. If every spot is unavailable, the service issues no update.

After six parent confirmations, the service obtains the actual ticket sequence and source timestamp from the canonical `ReferenceTicket` event. It checks the stocks selected in the signed transaction against a canonical Elysium block. An observation with the sequence, source block and source timestamp proves delivery through the receiver. Observations after that sequence can supersede it. An undelivered ticket blocks another payment until the receiver's maximum delivery delay has elapsed. The latest receipt and child observation are reconciled again before a new job, including after restart.

A signed parent transaction with no canonical receipt remains unresolved after expiry. The service holds its reserve and refrains from signing a replacement or reusing its nonce. Resolve an outstanding nonce or a persistent chain reorganization with the dedicated signer and its retained journal. Runtime hashes cannot establish the implementation behind an upgradeable Inbox. Live delivery and cost require deployment acceptance.
