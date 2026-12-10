# Contracts and markets

[Back to README](../README.md) · [Integration details](../protocol/ELYSIUM.md)

## Network identity

| Role | Chain | Chain ID | Native gas |
| --- | --- | ---: | --- |
| Settlement | Elysium | 99901 | HYPE |
| Reference source | HyperEVM | 999 | HYPE |

Quote asset on Elysium: bridged USDC, 6 decimals,
[`0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65`](https://elyscan.live/address/0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65).

## Core deployments

| Contract | Chain ID | Address | Deployment |
| --- | ---: | --- | --- |
| ElysiumReferenceReceiver | 99901 | [`0xB7D247f7F6ce75cc72927560633fB5bE89F3e71C`](https://elyscan.live/address/0xB7D247f7F6ce75cc72927560633fB5bE89F3e71C) | [Transaction](https://elyscan.live/tx/0xebf7e678f481fa54c64fd6e2a59d54ab8bdb5f13fb416a6ffb58c1082f0246b0) |
| HyperCorePriceRelay | 999 | [`0x4141efec06821Db0ea8D824A608dB698DbD111cA`](https://hyperevmscan.io/address/0x4141efec06821Db0ea8D824A608dB698DbD111cA) | [Transaction](https://hyperevmscan.io/tx/0xd255ee984bef48425ab51531da0864973db92b093d431aed312f6e17d5f45e8a) |
| ElysiumStockHub | 99901 | [`0xd8E3684197B81Add193526B9C31b86e311263e7F`](https://elyscan.live/address/0xd8E3684197B81Add193526B9C31b86e311263e7F) | [Transaction](https://elyscan.live/tx/0x5672dcdb1101fb4eb1b8ee5e2e4133fb651f1830011261537c119e85b1bd5609) |

Runtime hashes, source delivery evidence and original deployment blocks are in
`app/deployment.json`. That file is a historical acceptance record: old `remaining`
and activation checklist fields do not describe present service availability.
Current runtime market identity is defined by `app/chain-config.json` and
`app/private-markets.json`. Neither a checked-in manifest nor a block explorer
link is proof of a recent user fill.

The shared Hub serves all listed stocks. Risk accounts are created per user/stock
as needed. Stock tokens belong to their issuers and are not new REMO deployments.

## Reviewed market catalog

The catalog has 18 issuer-specific markets across 13 underlyings. Two issuer
versions of an underlying remain separate tokens; liquidity is not combined.
Addresses below are Elysium token contracts, not HyperCore spot pair indices.

| Market ID | Token | Underlying | Issuer | Decimals | Elysium token |
| --- | --- | --- | --- | ---: | --- |
| `NVDA` | wNVDAx | NVDA | xStocks | 18 | [`0x112650…C1dF44`](https://elyscan.live/address/0x11265018bF2d5a99fb71EFaE73aD670203C1dF44) |
| `SPY` | wSPYx | SPY | xStocks | 18 | [`0x437c84…ad93b4`](https://elyscan.live/address/0x437c847644ff22Cbcf0eA56896aA25504Aad93b4) |
| `QQQ` | wQQQx | QQQ | xStocks | 18 | [`0x9039Eb…95872C`](https://elyscan.live/address/0x9039Ebd84eE2a0e198EB265E692390762995872C) |
| `SKHY` | wSKHYx | SKHY | xStocks | 18 | [`0x455dD9…456603`](https://elyscan.live/address/0x455dD9857DfC2CD599DA185bE0203ba8Bb456603) |
| `MU` | wMUx | MU | xStocks | 18 | [`0xD4012d…617079`](https://elyscan.live/address/0xD4012d8b8095345cF3a83a7C118BbCf58F617079) |
| `ANT` | wANTx | ANT | xStocks | 18 | [`0xd7d028…929334`](https://elyscan.live/address/0xd7d0288Cef796cCc5752B4352f80b74aD2929334) |
| `EQQQQ` | EQQQQ | QQQ | EQX | 8 | [`0x6c4a8a…3aE1b7`](https://elyscan.live/address/0x6c4a8a4712c8dEB7d14b97A35c6e96d2e83aE1b7) |
| `EQSPY` | EQSPY | SPY | EQX | 8 | [`0xacC830…f90b87`](https://elyscan.live/address/0xacC8303c19a7D686339304405E0519fC14f90b87) |
| `EQNVDA` | EQNVDA | NVDA | EQX | 8 | [`0x5CeFf5…0A558A`](https://elyscan.live/address/0x5CeFf5C7316067b81B537a9aE011d6882f0A558A) |
| `EQTSLA` | EQTSLA | TSLA | EQX | 8 | [`0x755919…C6579F`](https://elyscan.live/address/0x7559191F12413d122493Fe43dE6d0B4544C6579F) |
| `EQAAPL` | EQAAPL | AAPL | EQX | 8 | [`0x60F8bf…35f004`](https://elyscan.live/address/0x60F8bf68d4B85CB9079FE68742edAd328d35f004) |
| `EQGOOG` | EQGOOG | GOOGL | EQX | 8 | [`0x3ADb8e…880f51`](https://elyscan.live/address/0x3ADb8e7a4EDa0A1581b59AA168Aa5dbCB2880f51) |
| `EQMETA` | EQMETA | META | EQX | 8 | [`0x6a62E2…E9991B`](https://elyscan.live/address/0x6a62E27ea23a933990e3B444cC23809314E9991B) |
| `EQMSFT` | EQMSFT | MSFT | EQX | 8 | [`0x05a297…E32026`](https://elyscan.live/address/0x05a297057bC92CeA0259D87901a65284E2E32026) |
| `EQAMZN` | EQAMZN | AMZN | EQX | 8 | [`0xA98485…Cef0bC`](https://elyscan.live/address/0xA98485140Bc6d87C74B5fd59D11F086221Cef0bC) |
| `EQMU` | EQMU | MU | EQX | 8 | [`0x85854E…42018a`](https://elyscan.live/address/0x85854E22a602FFF395240d0739D42E51f542018a) |
| `EQSPCX` | EQSPCX | SPCX | EQX | 8 | [`0x8264c9…6B1898`](https://elyscan.live/address/0x8264c91CedFE6CC078116083d5a3e198c16B1898) |
| `EQANT` | EQANT | ANT | EQX | 8 | [`0x529F5B…C65652`](https://elyscan.live/address/0x529F5B123D6782f0A09f59587Bc87D86aDC65652) |

`app/private-stock-catalog.json` is discovery metadata and retains historical
readiness labels. Inclusion does not guarantee a current price, an active market
maker, an exchange listing or underlying-asset redemption. The active verified
market manifest, reference state and asset health must all agree at execution.

## Parameters and units

| Parameter | Current release |
| --- | --- |
| Quote decimals | 6 |
| Wrapped xStocks decimals | 18 |
| EQX decimals | 8 |
| One order lot | One whole supported token |
| Price unit | USDC micros per whole token |
| Reference maximum age | 600 seconds from original source observation |
| Maximum delivery delay | 600 seconds |
| Clearing band | 100 basis points around the eligible reference |

## Verification boundary

Initial cross-chain delivery was observed. Local fixtures simulate Inbox delivery
and stock-token funding; those tests do not establish public-user liquidity,
future bridge timing, issuer reserves or an independent security audit. REMO imports
reference state, not HyperCore order-book liquidity. The first public trade has
not been submitted by the owner as a release test.
