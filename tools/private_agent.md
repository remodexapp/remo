# Elysium private order agent

Use Node.js 22.13 or newer from the Agent kit root. This release targets Elysium (99901), HYPE gas and bridged USDC. Its public manifests identify the deployed shared Hub and 18 issuer-specific markets. Contract configuration and a signed admission receipt are not evidence of a public fill or liquidity. See the repository user guide for pairing and the security model for operator and RPC visibility.

For the production site, run `node tools/agent_bridge.mjs --origin https://remodex.app` and enter the printed code in Trading agent. Pairing does not grant a mandate or fund an account. Do not put owner keys in the kit or its configuration.

## Local development

Run a disposable Anvil node on loopback port 19545 and deploy the fixture contracts with the local Foundry helpers. Use only the generated local manifest and isolated state directory:

```sh
node tools/agent_bridge.mjs --local /absolute/path/to/local-private-markets.json \
  --rpc http://127.0.0.1:19545 --origin http://127.0.0.1:49273
```

The bridge binds only to `127.0.0.1:49274` by default. Its exact origin check permits loopback URLs and the reviewed `publicOrigin` configured in `app/chain-config.json`. A lookalike or different HTTPS domain is not equivalent.

## Agent commands

The private agent stores a dedicated session signer, grant binding and signed-order journal under its platform application-data directory unless `--state-dir` is supplied. The established internal `Folio-ELY` directory uses a `local` or `99901` session prefix and adds chain/Hub/market subdirectories for scoped state. Protect it and keep only one active copy for a signer. This internal directory label does not identify another active deployment.

```sh
node tools/private_agent.mjs init --local /absolute/path/to/local-private-markets.json \
  --rpc http://127.0.0.1:19545 --stock TEST
node tools/private_agent.mjs bind --local /absolute/path/to/local-private-markets.json \
  --rpc http://127.0.0.1:19545 --stock TEST --owner "$OWNER" --version "$VERSION"
node tools/private_agent.mjs order --local /absolute/path/to/local-private-markets.json \
  --rpc http://127.0.0.1:19545 --stock TEST --request-id "$REQUEST_ID" \
  --side buy --lots 1 --limit-price-micros 1000000
```

Add `--submit` only when deliberately sending to the selected reviewed venue. Use disposable local manifests for development and keep public release checks enabled. Use one stable request ID for retries; a changed instruction requires a new ID. The EIP-712 order binds chain ID, market, owner, agent, side, lots, price, grant version, nonce, expiry and batch ID. The journal preserves the exact signed request. A lost acknowledgement is reconciled by status; an authenticated HTTP 429 can mark the saved request safe for exact retry. Never blindly issue a new nonce to resolve an uncertain submission. Local regression coverage is `node --test tools/private_agent.test.mjs tools/agent_bridge.test.mjs`.
