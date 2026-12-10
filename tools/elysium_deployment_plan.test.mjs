import assert from 'node:assert/strict';
import {test} from 'node:test';
import {getAddress, getCreateAddress, keccak256, toBeHex} from '../app/vendor/ethers-6.17.0.js';
import {createElysiumDeploymentPlan} from './elysium_deployment_plan.mjs';

const address = number => getAddress(toBeHex(number, 20));
const deployer = address(0xa);
const operator = address(0xb);
const codeHash = keccak256('0x6000');
function asset(number, decimals) {
    return {token:address(number), parentAsset:address(number+10), runtimeHash:codeHash, decimals};
}
const cash = asset(21, 6);
const stock = asset(22, 18);
const profile = {
    format:'folio-elysium-reference-profile-v1', status:'verified-read-only',
    source:{chainId:999, block:100, blockHash:codeHash}, target:{chainId:99901, block:200, blockHash:codeHash},
    reference:{referenceMaxAge:600, maxDeliveryDelay:600}, verifiedAt:'2026-12-02T00:00:00.000Z',
    parentBridge:{inbox:{address:address(33)}, gateway:{address:address(34)}, coreDepositWallet:{address:address(35)}},
    bridgeProfile:{gateway:address(36), gatewayRuntimeHash:codeHash, beacon:address(37),
        implementation:address(38), implementationRuntimeHash:codeHash},
    cash, stocks:[{symbol:'NVDA',asset:stock, spot:{marketIndex:702, tokenIndex:845, sizeDecimals:2}}]
};
function simulatedNetwork(chainId, nonce, options = {}) {
    return async (method, args) => {
        if (method === 'eth_chainId') return '0x' + chainId.toString(16);
        const [account, tag] = args;
        const quantity = value => '0x' + value.toString(16);
        if (method === 'eth_getCode') return account === options.occupied ? '0x60' : '0x';
        assert.equal(method, 'eth_getTransactionCount');
        return quantity(account !== deployer ? 0 : tag === 'pending' ? options.pending ?? nonce : nonce);
    };
}

test('CREATE planner pins the real constructor ABI and chain-specific nonce links', async () => {
    const parentRpc = simulatedNetwork(999, 3);
    const childRpc = simulatedNetwork(99901, 13);
    const plan = await createElysiumDeploymentPlan({profile, deployer, operator, parentRpc, childRpc});
    const [receiver, relay, hub] = plan.deployments;
    assert.equal(plan.status, 'unsigned');
    assert.equal(plan.deploymentReady, false);
    assert.equal(receiver.expectedAddress, getCreateAddress({from:deployer, nonce:13}));
    assert.equal(relay.expectedAddress, getCreateAddress({from:deployer, nonce:3}));
    assert.equal(hub.expectedAddress, getCreateAddress({from:deployer, nonce:14}));
    assert.deepEqual(receiver.constructorArgs, [relay.expectedAddress, cash.token, 99901, 600, [stock.token]]);
    assert.deepEqual(relay.constructorArgs, [profile.parentBridge.inbox.address, receiver.expectedAddress, cash.token,
        profile.parentBridge.gateway.address, profile.parentBridge.coreDepositWallet.address,
        [[stock.parentAsset, stock.token, 702, 845, 2]]]);
    assert.deepEqual(hub.constructorArgs, [profile.bridgeProfile, cash, receiver.expectedAddress, 600, [[stock, operator]]]);
    const alias = (BigInt(relay.expectedAddress) + BigInt('0x1111000000000000000000000000000000001111')) % (1n << 160n);
    assert.equal(plan.expectedReceiverAlias, getAddress(toBeHex(alias, 20)));
    for (const [entry, nonce, chainId] of [[receiver,'13',99901], [relay,'3',999], [hub,'14',99901]]) {
        assert.deepEqual(entry.unsigned, {to:null, from:deployer, data:entry.unsigned.data, value:'0x0', nonce, chainId});
        assert.equal(entry.initCodeHash, keccak256(entry.unsigned.data));
    }

    const partial = await createElysiumDeploymentPlan({profile, deployer, parentRpc, childRpc});
    assert.equal(partial.status, 'missing-operator');
    assert.equal(partial.operator, null);
    assert.equal(partial.deployments[2].expectedAddress, hub.expectedAddress);
    assert.equal(partial.deployments[2].unsigned, undefined);
});

test('CREATE planner refuses foreign chains, ambiguous nonces and occupied addresses', async () => {
    const parentRpc = simulatedNetwork(999, 3);
    const childRpc = simulatedNetwork(99901, 13);
    const prepare = options => createElysiumDeploymentPlan({profile, deployer, operator, parentRpc, childRpc, ...options});
    await assert.rejects(prepare({childRpc:simulatedNetwork(31337, 13)}), /Unexpected chain ID/);
    await assert.rejects(prepare({parentRpc:simulatedNetwork(999, 3, {pending:4})}), /Resolve pending deployer/);
    const occupied = getCreateAddress({from:deployer, nonce:14});
    await assert.rejects(prepare({childRpc:simulatedNetwork(99901, 13, {occupied})}), /already occupied/);
    await assert.rejects(prepare({operator:'0x'+'0'.repeat(40)}), /cannot be the zero address/);
});


test('Each stock can bind its independently initialized operator without changing the three-contract topology',async()=>{
    const next=asset(24,18);
    const expanded={...profile,stocks:[...profile.stocks,{symbol:'SPY',asset:next,spot:{marketIndex:703,tokenIndex:846,sizeDecimals:2}}]};
    const operators={NVDA:operator,SPY:address(99)};
    const options={profile:expanded,deployer,operators,parentRpc:simulatedNetwork(999,3),childRpc:simulatedNetwork(99901,13)};
    const plan=await createElysiumDeploymentPlan(options);
    assert.deepEqual(plan.operators,operators);
    assert.equal(plan.deployments.length,3);
    assert.deepEqual(plan.deployments[2].constructorArgs[4],[[stock,operator],[next,operators.SPY]]);
    await assert.rejects(createElysiumDeploymentPlan({...options,operators:{NVDA:operator}}),/exactly one operator/);
});

test('The complete reviewed catalog stays in one initial plan with distinct units and operators',async()=>{
    const fs=await import('node:fs/promises');
    const catalog=JSON.parse(await fs.readFile(new URL('../app/private-stock-catalog.json',import.meta.url)));
    const rows=Object.entries(catalog.markets);
    assert.equal(rows.length,18);
    const stocks=rows.map(([symbol,entry],i)=>({symbol,asset:{...asset(1000+i,entry.decimals),token:entry.base},
        spot:{marketIndex:2000+i,tokenIndex:3000+i,sizeDecimals:2}}));
    assert.equal(stocks.filter(s=>s.asset.decimals===8).length,12);
    assert.equal(stocks.filter(s=>s.asset.decimals===18).length,6);
    const operators=Object.fromEntries(stocks.map((s,i)=>[s.symbol,address(5000+i)]));
    const options={profile:{...profile,stocks},deployer,operators,parentRpc:simulatedNetwork(999,3),childRpc:simulatedNetwork(99901,13)};
    const plan=await createElysiumDeploymentPlan(options);
    assert.equal(plan.deployments[0].constructorArgs[4].length,18);
    assert.equal(plan.deployments[1].constructorArgs[5].length,18);
    assert.equal(plan.deployments[2].constructorArgs[4].length,18);
    assert.deepEqual(plan.deployments[2].constructorArgs[4].map(([a])=>a.decimals),stocks.map(s=>s.asset.decimals));
    const incomplete={...operators};delete incomplete.EQAAPL;
    await assert.rejects(createElysiumDeploymentPlan({...options,operators:incomplete}),/exactly one operator/);
});
