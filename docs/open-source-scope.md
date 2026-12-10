# Open-source release scope

[Back to README](../README.md) · [Security model](security-model.md)

## Included

| Area | Why public |
| --- | --- |
| Hub, risk accounts, relay, receiver, asset validation | Review custody, authority, reference and clearing rules |
| Agent/browser bridge | Review origin checks, signing and recovery |
| Admission, keeper and reference service | Review batch authorization, abuse controls, demand and gas budgets |
| Holder watcher/Radar | Review launch attribution, balance-based access and quotas |
| Browser UI/documentation | Build and understand the product |
| Tests and templates | Reproduce isolated verification with disposable identities |
| Published contracts/runtime hashes/public TLS pins | Compare source with the publicly offered service |

Publishing source does not grant production administration or make operators,
asset registration and external bridges permissionless.

## Excluded

| Material | Treatment |
| --- | --- |
| Keys, seeds and recovery material | Never included |
| Environment files, API/SSH/access credentials | Never included |
| Live signing journals, raw pending transactions and sealed jobs | Kept outside source exports |
| User orders, session state, databases, logs, backups | Not published |
| Historical private workspaces and Git history | Not imported into the clean initial release |
| Live activation/configuration and monitoring state | Not required to reproduce source; not published |
| Selected issuer/wallet image and GSAP binaries | Omitted; existing fallback behavior and notices retained |

Public addresses/certificates are verification data, not private keys. Fixture
identities do not authorize production work. The public deployment JSON is
historical acceptance evidence; current service state is a separate observation.

## Risk of publishing core code

Source makes legitimate and malicious review easier. A discovered flaw must be
fixed or isolated; hiding the check is not a durable repair. Contracts and browser
logic are already inspectable in deployed form. Security-critical validation stays
public, while credentials and operational data stay private.

The admission-hardening release fixed reviewed unbounded rejection storage with
shared backpressure, bounded caches and intake safeguards. This is not proof that
all availability or authorization bugs are eliminated. No independent audit is claimed.

## Export and licenses

`tools/prepare_open_source.py` uses an explicit allowlist and emits
`.remo-export-manifest.json` with per-file SHA-256 digests. It refuses to overwrite
an edited managed export. Adding a local file does not automatically publish it.

Generic historical contracts remain only where test dependencies need them; active
REMO deployment identities are documented separately. REMO-authored code is MIT;
upstream components retain their own terms. This is not a standalone component
library or stock-media archive. See [third-party notices](../THIRD_PARTY_NOTICES.md).
