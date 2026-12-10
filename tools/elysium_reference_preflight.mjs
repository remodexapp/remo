// Read-only verification of the Elysium bridge and its HyperCore spot reference inputs.
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {AbiCoder, Interface, ZeroAddress, getAddress, keccak256} from '../app/vendor/ethers-6.17.0.js';

export const parentChainId = 999;
export const childChainId = 99901;
export const referenceMaxAge = 600;
export const maxDeliveryDelay = 600;
export const root = fileURLToPath(new URL('../', import.meta.url));
export const profilePath = path.join(root, 'output/verification/elysium-reference-profile.json');
const parentUrl = 'https://rpc.hyperliquid.xyz/evm';
const childUrl = 'https://rpc.elysium.kinetiq.xyz';
const addresses = {
    inbox:getAddress('0xce59f8b65ad41c9dae4c07a0571a39824bd92cff'),
    parentQuote:getAddress('0xb88339cb7199b77e23db6e890353e22632ba630f'),
    coreDepositWallet:getAddress('0x6b9e773128f453f5c2c60935ee2de2cbc5390a24'),
    spotPrice:'0x0000000000000000000000000000000000000808',
    spotInfo:'0x000000000000000000000000000000000000080b',
    tokenInfo:'0x000000000000000000000000000000000000080c'
};
const marketIndices = [
    {symbol:'NVDA', coreSymbol:'NVDAX', marketIndex:702, tokenIndex:845},
    {symbol:'SPY', coreSymbol:'SPYX', marketIndex:703, tokenIndex:846},
    {symbol:'QQQ', coreSymbol:'QQQX', marketIndex:704, tokenIndex:847},
    {symbol:'SKHY', coreSymbol:'SKHYX', marketIndex:705, tokenIndex:848},
    {symbol:'MU', coreSymbol:'MUX', marketIndex:706, tokenIndex:849},
    {symbol:'ANT', coreSymbol:'ANTX', marketIndex:1192, tokenIndex:1338},
    {symbol:'EQQQQ', coreSymbol:'EQQQQ', marketIndex:1119, tokenIndex:858},
    {symbol:'EQSPY', coreSymbol:'EQSPY', marketIndex:1120, tokenIndex:859},
    {symbol:'EQNVDA', coreSymbol:'EQNVDA', marketIndex:1155, tokenIndex:860},
    {symbol:'EQTSLA', coreSymbol:'EQTSLA', marketIndex:1156, tokenIndex:861},
    {symbol:'EQAAPL', coreSymbol:'EQAAPL', marketIndex:1157, tokenIndex:862},
    {symbol:'EQGOOG', coreSymbol:'EQGOOG', marketIndex:1158, tokenIndex:863},
    {symbol:'EQMETA', coreSymbol:'EQMETA', marketIndex:1159, tokenIndex:865},
    {symbol:'EQMSFT', coreSymbol:'EQMSFT', marketIndex:1160, tokenIndex:866},
    {symbol:'EQAMZN', coreSymbol:'EQAMZN', marketIndex:1161, tokenIndex:868},
    {symbol:'EQMU', coreSymbol:'EQMU', marketIndex:1162, tokenIndex:869},
    {symbol:'EQSPCX', coreSymbol:'EQSPCX', marketIndex:1163, tokenIndex:871},
    {symbol:'EQANT', coreSymbol:'EQANT', marketIndex:1190, tokenIndex:1335}
];
const implementationSlot = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';
const beaconSlot = '0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50';
const zeroWord = '0x' + '0'.repeat(64);
const bytecodePattern = /^0x(?:[0-9a-f]{2})+$/i;
const hashPattern = /^0x[0-9a-f]{64}$/i;
const quantityPattern = /^0x(?:0|[1-9a-f][0-9a-f]*)$/i;
const readMethods = new Set(['eth_chainId','eth_getBlockByNumber','eth_getCode','eth_getStorageAt',
    'eth_call','eth_estimateGas','eth_getTransactionCount']);
const coder = AbiCoder.defaultAbiCoder();
const tokenInfoType = 'tuple(string name,uint64[] spots,uint64 deployerTradingFeeShare,address deployer,' +
    'address evmContract,uint8 szDecimals,uint8 weiDecimals,int8 evmExtraWeiDecimals)';
const view = new Interface([
    'function l1Address() view returns(address)',
    'function l2Gateway() view returns(address)',
    'function counterpartGateway() view returns(address)',
    'function inbox() view returns(address)',
    'function router() view returns(address)',
    'function getGateway(address) view returns(address)',
    'function calculateL2TokenAddress(address) view returns(address)',
    'function beaconProxyFactory() view returns(address)',
    'function beacon() view returns(address)',
    'function implementation() view returns(address)',
    'function owner() view returns(address)',
    'function decimals() view returns(uint8)',
    'function symbol() view returns(string)',
    'function bridge() view returns(address)',
    'function rollup() view returns(address)',
    'function chainId() view returns(uint256)',
    'function allowedDelayedInboxes(address) view returns(bool)',
    'function allowListEnabled() view returns(bool)',
    'function paused() view returns(bool)',
    'function token() view returns(address)',
    'function createRetryableTicket(address,uint256,uint256,address,address,uint256,uint256,bytes) payable returns(uint256)',
    'error RetryableData(address,address,uint256,uint256,uint256,address,address,uint256,uint256,bytes)'
]);

function ensure(ok, message) {
    if (!ok) throw Error(message);
}

function uint(value, description) {
    ensure(quantityPattern.test(value), 'Invalid RPC quantity for ' + description + '.');
    return BigInt(value);
}

function makeReadOnlyRpc(url, chainId, minGap) {
    let id = 0, nextStart = 0;
    return async (method, params = []) => {
        ensure(readMethods.has(method), 'Only read-only RPC methods are supported.');
        for (let attempt = 0; attempt < 3; attempt++) {
            const wait = Math.max(0, nextStart - performance.now());
            nextStart = performance.now() + wait + minGap;
            if (wait) await delay(wait);
            const requestId = ++id;
            let response;
            try {
                response = await fetch(url, {method:'POST', redirect:'error', signal:AbortSignal.timeout(9000),
                    headers:{'Content-Type':'application/json'},
                    body:JSON.stringify({jsonrpc:'2.0', id:requestId, method, params})});
            } catch (error) {
                if (attempt === 2) throw Error(chainId + ' ' + method + ' transport failed: ' + error.message);
                await delay(400 * (attempt + 1));
                continue;
            }
            const retryableStatus = response.status === 429 || response.status >= 500;
            if (retryableStatus && attempt < 2) {
                await response.body?.cancel();
                await delay(400 * (attempt + 1));
                continue;
            }
            ensure(response.ok, chainId + ' ' + method + ' returned HTTP ' + response.status + '.');
            const reply = await response.json();
            ensure(reply.jsonrpc === '2.0' && reply.id === requestId, 'Unexpected RPC response on ' + chainId + '.');
            if (reply.error) {
                const message = String(reply.error.message || 'Read request failed.');
                if (attempt < 2 && /rate limit|too many requests/i.test(message)) {
                    await delay(400 * (attempt + 1));
                    continue;
                }
                throw Object.assign(Error(chainId + ' ' + method + ' failed: ' + message), {rpcData:reply.error.data});
            }
            ensure(Object.hasOwn(reply, 'result'), 'RPC omitted a result on ' + chainId + '.');
            return reply.result;
        }
    };
}

export function referenceRpcs() {
    return {parentRpc:makeReadOnlyRpc(parentUrl, parentChainId, 35), childRpc:makeReadOnlyRpc(childUrl, childChainId, 260)};
}

async function networkSnapshot(rpc, chainId, url, now) {
    const [reportedChain, head] = await Promise.all([rpc('eth_chainId'), rpc('eth_getBlockByNumber', ['latest', false])]);
    ensure(uint(reportedChain, 'chain ID') === BigInt(chainId), 'RPC returned a foreign chain ID.');
    ensure(hashPattern.test(head?.hash), 'RPC omitted the canonical block hash on ' + chainId + '.');
    const timestamp = Number(uint(head.timestamp, 'block timestamp'));
    ensure(Number.isSafeInteger(timestamp) && Math.abs(timestamp - now) <= 300, 'RPC head is not current on ' + chainId + '.');
    const blockTag = head.number;
    return {
        evidence:{chainId, rpc:url, block:Number(uint(blockTag, 'block number')), blockTag, blockHash:head.hash, timestamp},
        async call(address, name, args = []) {
            const data = view.encodeFunctionData(name, args);
            const result = await rpc('eth_call', [{to:address, data}, blockTag]);
            return view.decodeFunctionResult(name, result)[0];
        },
        async codeHash(address) {
            ensure(address !== ZeroAddress, 'Expected a contract address on ' + chainId + '.');
            const code = await rpc('eth_getCode', [address, blockTag]);
            ensure(bytecodePattern.test(code), 'No runtime code at ' + address + ' on ' + chainId + '.');
            return keccak256(code);
        },
        async storageAddress(address, slot) {
            const word = await rpc('eth_getStorageAt', [address, slot, blockTag]);
            ensure(hashPattern.test(word) && word.slice(2, 26) === zeroWord.slice(2, 26),
                'Unexpected EIP-1967 slot contents at ' + address + '.');
            return getAddress('0x' + word.slice(-40));
        },
        async precompile(address, outType, index) {
            const input = coder.encode(['uint64'], [index]);
            const data = await rpc('eth_call', [{to:address, data:input, gas:'0x186a0'}, blockTag]);
            ensure(bytecodePattern.test(data), 'Precompile ' + address + ' returned no data.');
            const [value] = coder.decode([outType], data);
            ensure(coder.encode([outType], [value]).toLowerCase() === data.toLowerCase(),
                'Precompile ' + address + ' returned an unexpected ABI payload.');
            return value;
        },
        async verifyCanonical() {
            const pinned = await rpc('eth_getBlockByNumber', [blockTag, false]);
            ensure(pinned?.hash === head.hash, 'Pinned block changed on ' + chainId + '. Retry the preflight.');
        },
        rpc, blockTag
    };
}

async function proxyProfile(chain, address) {
    const [runtimeHash, implementation] = await Promise.all([
        chain.codeHash(address), chain.storageAddress(address, implementationSlot)
    ]);
    ensure(implementation !== ZeroAddress, 'Missing EIP-1967 implementation at ' + address + '.');
    return {address, runtimeHash, implementation, implementationRuntimeHash:await chain.codeHash(implementation)};
}

async function retryableEntry(parent, childQuote, inbox) {
    const data = view.encodeFunctionData('createRetryableTicket', [
        childQuote, 0, 0, ZeroAddress, ZeroAddress, 1, 0, '0x'
    ]);
    let payload;
    try {
        // Nitro treats a gas limit of one as a diagnostic revert. eth_call cannot enqueue a ticket.
        await parent.rpc('eth_call', [{to:inbox, data, gas:'0x7a120'}, parent.blockTag]);
    } catch (error) {
        payload = typeof error.rpcData === 'string' ? error.rpcData : error.rpcData?.data;
    }
    ensure(typeof payload === 'string' && payload.startsWith(view.getError('RetryableData').selector),
        'Inbox did not recognize the native-value retryable entry point.');
    const probe = view.parseError(payload);
    ensure(probe.args[1] === childQuote && probe.args[7] === 1n && probe.args[9] === '0x',
        'Unexpected Inbox diagnostic parameters.');
    return probe.selector;
}

async function bridgeAsset(parent, child, childGateway, parentGateway, parentRouter, beacon, asset) {
    const token = getAddress(asset.token);
    const [parentAsset, listedGateway, tokenBeacon, runtimeHash, decimals, symbol] = await Promise.all([
        child.call(token, 'l1Address'), child.call(token, 'l2Gateway'), child.storageAddress(token, beaconSlot),
        child.codeHash(token), child.call(token, 'decimals'), child.call(token, 'symbol')
    ]);
    ensure(listedGateway === childGateway && tokenBeacon === beacon && decimals === BigInt(asset.decimals),
        asset.symbol + ' differs from the shared Elysium gateway, beacon or token precision.');
    const [parentMapped, childMapped, routed, parentRuntimeHash, parentDecimals, parentSymbol] = await Promise.all([
        parent.call(parentGateway, 'calculateL2TokenAddress', [parentAsset]),
        child.call(childGateway, 'calculateL2TokenAddress', [parentAsset]),
        parent.call(parentRouter, 'getGateway', [parentAsset]),
        parent.codeHash(parentAsset), parent.call(parentAsset, 'decimals'), parent.call(parentAsset, 'symbol')
    ]);
    ensure(parentMapped === token && childMapped === token && routed === parentGateway && parentDecimals === decimals,
        asset.symbol + ' failed bidirectional gateway or parent-token verification.');
    return {token, parentAsset, runtimeHash, decimals:Number(decimals), symbol, parentSymbol, parentRuntimeHash,
        gateway:listedGateway, beacon:tokenBeacon};
}

async function verifySpot(parent, stock, market) {
    const [spot, token, raw] = await Promise.all([
        parent.precompile(addresses.spotInfo, 'tuple(string name,uint64[2] tokens)', market.marketIndex),
        parent.precompile(addresses.tokenInfo, tokenInfoType, market.tokenIndex),
        parent.precompile(addresses.spotPrice, 'uint64', market.marketIndex)
    ]);
    ensure(spot.name === '@' + market.marketIndex && spot.tokens[0] === BigInt(market.tokenIndex) && spot.tokens[1] === 0n &&
        token.evmContract === stock.parentAsset && token.name === market.coreSymbol && token.spots.includes(BigInt(market.marketIndex)) &&
        token.szDecimals <= 8n && token.weiDecimals + token.evmExtraWeiDecimals === BigInt(stock.decimals),
    market.symbol + ' does not match the configured wrapped HyperCore USDC spot market.');
    const priceMicros = raw * 1_000_000n / 10n ** (8n - token.szDecimals);
    ensure(priceMicros > 0n && priceMicros < 2n ** 64n, market.symbol + ' spot price is outside the settlement range.');
    return {marketIndex:market.marketIndex, tokenIndex:market.tokenIndex, quoteTokenIndex:0,
        name:spot.name, tokenName:token.name, sizeDecimals:Number(token.szDecimals),
        weiDecimals:Number(token.weiDecimals), evmExtraWeiDecimals:Number(token.evmExtraWeiDecimals),
        priceRaw:String(raw), priceMicros:String(priceMicros)};
}

export async function inspectElysiumReference({
    parentRpc, childRpc, catalog, now = Math.floor(Date.now()/1000)
} = {}) {
    if (!parentRpc || !childRpc) ({parentRpc, childRpc} = referenceRpcs());
    catalog ??= JSON.parse(await fs.readFile(path.join(root, 'app/private-stock-catalog.json'), 'utf8'));
    ensure(catalog.chainId === childChainId && Object.keys(catalog.markets).length === marketIndices.length &&
        marketIndices.every(({symbol}) => catalog.markets[symbol]?.base), 'Unexpected Elysium stock catalog.');
    const childQuote = getAddress(catalog.quote);
    const [parent, child] = await Promise.all([
        networkSnapshot(parentRpc, parentChainId, parentUrl, now),
        networkSnapshot(childRpc, childChainId, childUrl, now)
    ]);
    const [childGateway, inboxBridge, paused, allowListEnabled, retryableSelector, quoteInfo] = await Promise.all([
        child.call(childQuote, 'l2Gateway'), parent.call(addresses.inbox, 'bridge'), parent.call(addresses.inbox, 'paused'),
        parent.call(addresses.inbox, 'allowListEnabled'), retryableEntry(parent, childQuote, addresses.inbox),
        parent.precompile(addresses.tokenInfo, tokenInfoType, 0)
    ]);
    ensure(!paused && !allowListEnabled, 'The canonical Inbox is paused or restricted.');
    ensure(quoteInfo.name === 'USDC' && quoteInfo.evmContract === addresses.coreDepositWallet &&
        quoteInfo.weiDecimals + quoteInfo.evmExtraWeiDecimals === 6n, 'HyperCore USDC index zero binding differs.');
    const [parentGateway, factory, rollup, allowedInbox, parentQuote] = await Promise.all([
        child.call(childGateway, 'counterpartGateway'), child.call(childGateway, 'beaconProxyFactory'),
        parent.call(inboxBridge, 'rollup'), parent.call(inboxBridge, 'allowedDelayedInboxes', [addresses.inbox]),
        parent.call(addresses.coreDepositWallet, 'token')
    ]);
    ensure(allowedInbox && parentQuote === addresses.parentQuote, 'Delayed Inbox or Circle USDC binding differs.');
    const [reciprocalGateway, gatewayInbox, parentRouter, targetChain, beacon] = await Promise.all([
        parent.call(parentGateway, 'counterpartGateway'), parent.call(parentGateway, 'inbox'),
        parent.call(parentGateway, 'router'), parent.call(rollup, 'chainId'), child.call(factory, 'beacon')
    ]);
    ensure(reciprocalGateway === childGateway && gatewayInbox === addresses.inbox && targetChain === BigInt(childChainId),
        'Gateway counterparts or Inbox target chain differ.');

    const [cash, stocks, childGatewayCode, parentGatewayCode, inboxCode, bridgeCode, rollupHash,
        quoteWalletCode, routerCode, factoryHash, beaconHash, implementation, beaconOwner] = await Promise.all([
        bridgeAsset(parent, child, childGateway, parentGateway, parentRouter, beacon,
            {symbol:'USDC', token:childQuote, decimals:6}),
        Promise.all(marketIndices.map(async market => {
            const asset = await bridgeAsset(parent, child, childGateway, parentGateway, parentRouter, beacon,
                {symbol:market.symbol, token:catalog.markets[market.symbol].base, decimals:catalog.markets[market.symbol].decimals});
            return {symbol:market.symbol, asset, spot:await verifySpot(parent, asset, market)};
        })),
        proxyProfile(child, childGateway), proxyProfile(parent, parentGateway),
        proxyProfile(parent, addresses.inbox), proxyProfile(parent, inboxBridge), parent.codeHash(rollup),
        proxyProfile(parent, addresses.coreDepositWallet), proxyProfile(parent, parentRouter), child.codeHash(factory),
        child.codeHash(beacon), child.call(beacon, 'implementation'), child.call(beacon, 'owner')
    ]);
    ensure(cash.parentAsset === parentQuote && cash.symbol === 'USDC' && cash.parentSymbol === 'USDC',
        'Elysium cash is not the Circle USDC mapped by the parent Core deposit wallet.');
    const implementationRuntimeHash = await child.codeHash(implementation);
    await Promise.all([parent.verifyCanonical(), child.verifyCanonical()]);
    return {
        format:'folio-elysium-reference-profile-v1', status:'verified-read-only', deploymentReady:false,
        verifiedAt:new Date(now * 1000).toISOString(),
        source:parent.evidence, target:child.evidence,
        reference:{basis:'HyperCore wrapped-token USDC spot', referenceMaxAge, maxDeliveryDelay,
            precompiles:{spotPrice:addresses.spotPrice, spotInfo:addresses.spotInfo, tokenInfo:addresses.tokenInfo}},
        parentBridge:{inbox:{...inboxCode, paused, allowListEnabled, retryableSelector},
            bridge:{...bridgeCode, allowedDelayedInbox:allowedInbox}, rollup:{address:rollup, runtimeHash:rollupHash, chainId:childChainId},
            gateway:parentGatewayCode, router:routerCode,
            coreDepositWallet:{...quoteWalletCode, token:parentQuote, coreTokenIndex:0, coreTokenName:quoteInfo.name,
                coreWeiDecimals:Number(quoteInfo.weiDecimals), evmExtraWeiDecimals:Number(quoteInfo.evmExtraWeiDecimals)}},
        childBridge:{gateway:childGatewayCode, factory:{address:factory, runtimeHash:factoryHash},
            beacon:{address:beacon, runtimeHash:beaconHash, owner:beaconOwner, implementation, implementationRuntimeHash}},
        bridgeProfile:{gateway:childGateway, gatewayRuntimeHash:childGatewayCode.runtimeHash, beacon,
            implementation, implementationRuntimeHash},
        cash, stocks,
        sources:[
            'https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/hyperevm/interacting-with-hypercore',
            'https://developers.circle.com/stablecoins/usdc-contract-addresses',
            'https://github.com/OffchainLabs/nitro-contracts/blob/main/src/bridge/AbsInbox.sol',
            'https://github.com/OffchainLabs/token-bridge-contracts/blob/main/contracts/tokenbridge/arbitrum/gateway/L2ERC20Gateway.sol'
        ],
        remainingVerification:[
            'Live end-to-end Inbox message execution, fee budget, delivery latency, relay cadence and stale-reference handling.',
            'Production RPC submission availability and operator service readiness.',
            'Proxy administrations can change implementation storage without changing the proxy runtime hash.',
            'A current precompile observation timestamps sampled spot state and does not establish a recent trade or market depth.'
        ]
    };
}

export async function writeVerificationJson(file, value) {
    await fs.mkdir(path.dirname(file), {recursive:true});
    const temporary = file + '.' + process.pid + '.tmp';
    try {
        await fs.writeFile(temporary, JSON.stringify(value, null, 2) + '\n', {mode:0o600});
        await fs.rename(temporary, file);
    } finally {
        await fs.rm(temporary, {force:true});
    }
}

async function main() {
    ensure(process.argv.length === 2, 'The reference preflight takes no arguments.');
    const profile = await inspectElysiumReference();
    await writeVerificationJson(profilePath, profile);
    console.log('Verified bridge and HyperCore spot inputs at parent block ' + profile.source.block +
        ' and Elysium block ' + profile.target.block + '.');
    console.log(profilePath);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
