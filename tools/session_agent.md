# Retired public session agent

This legacy public-transaction CLI is retained only for local mechanism regression on Anvil 31337/31338. It is not an Elysium trading entry point and is not in the downloadable private Agent kit. Elysium users pair `tools/agent_bridge.mjs` and use `tools/private_agent.mjs`, stock-scoped risk accounts and persistent private daily strategies. Quote amounts are USDC; native gas is HYPE.

The ELY runtime does not deploy the legacy public market or onchain instruction adapter. Use Account & limits for current funded risk accounts and withdrawals. RH funds and legacy records remain in the separate RH application.

Run `node --test tools/session_agent.test.mjs` only for isolated local regressions. The CLI refuses public RPCs and foreign deployments. Signing state stays outside served directories.
