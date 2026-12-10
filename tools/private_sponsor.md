# Private batch sponsorship

The keeper can carry one operator-signed authorization for a sealed batch to its market. Each job is bound to a chain ID, market address, runtime hash, batch ID, ordered signed entries and operator signature. The keeper independently checks the deployment and batch digest before it can submit.

The ELY sponsor release reader uses chain 99901 and the ELY stock/USDC catalog. It is currently fail-closed by the deployment readiness gate: the market manifest is empty while actual ELY deployment and public acceptance are pending. The native private-only keeper is implemented and locally tested; public startup still requires an activated reviewed ELY release. Do not point Robinhood migration services or their persisted journals at ELY.

For local regression only, use the disposable manifests and loopback RPC. Sponsor state, operator state and keys must live outside served directories in owner-only directories. Never use live signer material in a fixture.

```sh
node --test tools/private_sponsor.test.mjs tools/agent_keeper.test.mjs
```
