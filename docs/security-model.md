# Security model and trust boundaries

[Back to README](../README.md) · [Private reporting](../SECURITY.md)

This describes engineering boundaries, not an independent audit or a guarantee
against vulnerabilities. Review source and deployed runtime together. Reproduce
security findings only in disposable local environments.

## Authority and custody

| Component | Authority | Remaining boundary |
| --- | --- | --- |
| Owner wallet | Configure/revoke authority, fund and withdraw | Owner-key compromise is not recoverable by a UI safeguard |
| Local agent | Sign with the current scoped mandate | Compromise can consume remaining authorized budget |
| Operator | See intake, admit/reject, include/order and authorize batches | Fair inclusion, confidentiality and availability are not guaranteed |
| Settlement payer | Carry an exact authorized batch and pay gas | Cannot alter signed order fields or operator-authorized content |
| Hub/risk account | Enforce domain, signature, version, funds and execution limits | External-token and reference availability |
| Relay/receiver owners | Append reviewed markets/stocks | New asset selection and economic price quality retain trust assumptions |

Existing market/operator bindings are append-only. There is no general operator
rotation function for an existing market in this version. Lost/compromised
operator identities can require migration even when user policy checks still hold.

## Meaning of private execution

Orders travel over certificate-pinned TLS and are not broadcast as public pending
orders before operator intake. Operators and settlement services see order data;
RPCs used for simulation/estimation can also see it. Settlement calldata/events
are public. This is not zero-knowledge execution, end-to-end secrecy from an
operator, hidden settlement or a post-quantum wallet.

Status lookup uses an order digest rather than wallet authentication. Protect
unsettled digests and receipts; do not assume they are anonymous public identifiers.

## References and external dependencies

The reference is a reviewed HyperCore token spot market, not the underlying
exchange price. Thin liquidity/manipulation can affect it. A clearing band limits
deviation from the reference, not the economic error of the reference itself.

Canonical Inbox alias checks authenticate the sender. Domains, monotonic sequence,
source block and original timestamps reject invalid observations. Stale/missing
references pause settlement. Sequencer, RPC, rollup, bridge and issuer availability
remain dependencies.

Upgradeable tokens, gateways and beacons retain implementation-storage and issuer
risk. Proxy runtime hashes alone do not pin every upgrade. Reviewed mappings are
not proof of reserves or legal title. Token freezes/transfer restrictions can
interrupt funding or withdrawals. Withdrawals avoid a fresh-price dependency but
still need valid transfers and solvent escrow.

## Abuse controls and HYPE

Admission has shared request/concurrency budgets, reserved status capacity,
principal limits, bounded rejection storage and ephemeral empty windows. Intake
storage thresholds preserve settlement headroom; accepted history is retained.
These controls reduce abuse but do not guarantee resistance to every distributed
traffic attack or remove the need for monitoring/backups.

Reference spending requires authenticated eligible demand and is bounded per
transaction and rolling day. A valid user can still consume the approved service
budget without guaranteeing a fill. Exhaustion stops updates. Public idle queries
must not authorize a new payment.

## Public versus private material

| Public verification data | Private operational data |
| --- | --- |
| Source, contract addresses, bytecode hashes and chain IDs | Owner/operator/agent/payer/TLS private keys |
| TLS certificates and fingerprints | Pairing codes, bearer/session secrets, cookies and access tokens |
| Policy/signature formats and disposable regression fixtures | Live signed orders, raw pending signed transactions and sealed jobs |
| Already published ingress verification metadata | Production databases, backups, logs and server access files |

Hiding validation code is not an authorization boundary. Keep mechanisms reviewable
and credentials/live data private. No independent audit, funded bug bounty or
security certification is claimed. Read [SECURITY.md](../SECURITY.md) before reporting.
