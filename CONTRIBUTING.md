# Contributing to REMO

Read the [architecture](docs/architecture.md), [development guide](docs/development.md)
and [security model](docs/security-model.md). Source comments, docs and UI text use English.

## Changes

1. Describe the concrete problem and expected behavior. Use [SECURITY.md](SECURITY.md)
   for vulnerabilities rather than a public issue.
2. Make a focused branch. Preserve chain/market identity, signature domains and
   existing behavior unless the requested change requires an adjustment.
3. Run relevant checks. Signing, authorization, custody and persistence changes need
   meaningful regression coverage.
4. Explain final behavior, tests and limits in the pull request.

Use disposable local fixtures. Do not stress production, manipulate its oracle,
submit test trades or extract user data. Never attach secrets, private databases,
raw signed live transactions or user orders to a patch or issue.

## Review checklist

- Keep Elysium 99901, HyperEVM 999, HYPE gas and USDC quote roles explicit.
- Include issuer/token precision in market identity.
- Fail closed on unavailable authority, reference or release identity.
- Preserve accepted receipts and exact signed-request recovery.
- Separate reads from explicit signing/broadcast operations.
- Update documentation when behavior/trust assumptions change.
- Preserve upstream notices; do not relicense third-party files as original code.

Original contributions use the applicable repository license; third-party files
keep upstream terms. Contributions do not grant use of REMO marks as endorsement.
