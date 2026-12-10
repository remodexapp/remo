import test from 'node:test';
import assert from 'node:assert/strict';
import config from '../app/chain-config.json' with {type:'json'};
import catalog from '../app/private-stock-catalog.json' with {type:'json'};
import manifest from '../app/private-markets.json' with {type:'json'};
import {walletNetwork, requireDeploymentReady} from '../app/chain-config.js';
import {activePrivateMarkets,validateSharedElysiumMarkets} from '../app/private-market-config.js';
import {venueDomain} from '../app/private-hub-scope.js';
import {applyHolderConfig} from '../app/holder-utility.js';
import {Wallet, verifyTypedData,Interface} from '../app/vendor/ethers-6.17.0.js';
import {inspectElysium} from './elysium_preflight.mjs';
import {pairingKey} from '../app/order-bridge.js';

test('wallet requests Elysium with HYPE, not the RH network', () => {
  assert.equal(walletNetwork.chainId, '0x1863d');
  assert.equal(walletNetwork.nativeCurrency.symbol, 'HYPE');
  assert.equal(new URL(config.localRpcUrl).port, '19545');
});
test('a normal pairing code connects to the isolated ELY agent port', () => {
  assert.equal(pairingKey('a'.repeat(43)).port, 49274);
  assert.equal(pairingKey('50001.'+'a'.repeat(43)).port, 50001);
});
test('deployment gates reject foreign and incomplete releases and honor reviewed activation', () => {
  assert.throws(() => activePrivateMarkets({chainId:4663,markets:{}},99901,catalog));
  if (config.status === 'active' && config.deployment.ready === true) {
    assert.equal(activePrivateMarkets(manifest,99901,catalog).size,Object.keys(catalog.markets).length);
    assert.throws(() => activePrivateMarkets({chainId:99901,markets:{NVDA:{market:'0x1234'}}},99901,catalog), /complete reviewed stock catalog/);
    assert.doesNotThrow(requireDeploymentReady);
  } else {
    assert.equal(activePrivateMarkets(manifest,99901,catalog).size,0);
    assert.throws(() => activePrivateMarkets({chainId:99901,markets:{NVDA:{market:'0x1234'}}},99901,catalog), /not enabled/);
    assert.throws(requireDeploymentReady,/not enabled/);
  }
});
test('holder binding cannot import a RH token configuration', () => {
  assert.throws(() => applyHolderConfig({chainId:4663}), /another chain/);
});
test('a RH EIP-712 signature is invalid for the same account and venue on Elysium', async () => {
  const signer = Wallet.createRandom();
  const args = {market:'0x0000000000000000000000000000000000000001',marketId:catalog.markets.NVDA.base};
  const types = {Probe:[{name:'nonce',type:'uint256'}]}, value = {nonce:1};
  const signature = await signer.signTypedData(venueDomain({chainId:4663,...args}),types,value);
  assert.equal(verifyTypedData(venueDomain({chainId:4663,...args}),types,value,signature), signer.address);
  assert.notEqual(verifyTypedData(venueDomain({chainId:99901,...args}),types,value,signature), signer.address);
});
test('read-only readiness refuses a foreign RPC before asset reads', async () => {
  const calls=[];
  await assert.rejects(inspectElysium({catalog,release:manifest,rpc:async method => {calls.push(method);return '0x1237';}}), /another chain/);
  assert.deepEqual(calls,['eth_chainId']);
});
test('offline readiness lists blockers without using any RPC', async () => {
  const report=await inspectElysium({catalog,release:manifest,offline:true,rpc:()=>assert.fail('Unexpected RPC')});
  assert.equal(report.ready,false);
  assert.deepEqual(report.blockers,config.deployment.blockers);
  assert.equal(report.deploymentReady,config.status==='active' && config.deployment.ready===true);
  assert.equal(report.mode,'offline');
});


test('read-only asset readiness honors each reviewed 8 or 18 decimal token',async()=>{
  const assets={chainId:99901,quote:catalog.quote,markets:{NVDA:catalog.markets.NVDA,EQAAPL:catalog.markets.EQAAPL}};
  const iface=new Interface(['function decimals() view returns(uint8)']);
  const precisions=new Map([[assets.quote.toLowerCase(),6],...Object.values(assets.markets).map(row=>[row.base.toLowerCase(),row.decimals])]);
  const rpc=async(method,params)=>{
    if(method==='eth_chainId')return '0x1863d';
    if(method==='eth_getBlockByNumber')return {number:'0x123',hash:'0x'+'1'.repeat(64),timestamp:'0x'+Math.floor(Date.now()/1000).toString(16)};
    if(method==='eth_getCode')return '0x6000';
    if(method==='eth_call')return iface.encodeFunctionResult('decimals',[precisions.get(params[0].to.toLowerCase())]);
    assert.fail('Unexpected read '+method);
  };
  const report=await inspectElysium({catalog:assets,release:manifest,rpc});
  assert.deepEqual(report.assets.map(row=>[row.symbol,row.observedDecimals,row.verified]),[['USDC',6,true],['NVDA',18,true],['EQAAPL',8,true]]);
  precisions.set(assets.markets.EQAAPL.base.toLowerCase(),18);
  const changed=await inspectElysium({catalog:assets,release:manifest,rpc});
  assert.equal(changed.assets.find(row=>row.symbol==='EQAAPL').verified,false);
  assert.match(changed.blockers.join(' '),/precision/);
});

test('all 18 release rows share one Hub and authenticated reference path',()=>{
  const operator='0x'+'1'.repeat(40),hub='0x'+'2'.repeat(40),receiver='0x'+'3'.repeat(40),relay='0x'+'4'.repeat(40),runtime='0x'+'5'.repeat(64);
  const reviewed={...catalog,markets:Object.fromEntries(Object.entries(catalog.markets).map(([key,row])=>[key,{...row,operator}]))};
  const markets=Object.fromEntries(Object.entries(reviewed.markets).map(([symbol,row])=>[symbol,{market:hub,marketId:row.base,base:row.base,quote:reviewed.quote,operator,runtimeHash:runtime,referenceType:'hypercore-spot-v1',referenceOracle:receiver,referenceRelay:relay}]));
  assert.doesNotThrow(()=>validateSharedElysiumMarkets(markets,reviewed));
  const missing=structuredClone(markets);delete missing.EQAAPL;
  assert.throws(()=>validateSharedElysiumMarkets(missing,reviewed),/complete reviewed/);
  for(const key of ['market','referenceOracle','referenceRelay','runtimeHash']){
    const split=structuredClone(markets);split.EQAAPL[key]=key==='runtimeHash'?'0x'+'6'.repeat(64):'0x'+'6'.repeat(40);
    assert.throws(()=>validateSharedElysiumMarkets(split,reviewed),/share one Hub/);
  }
  const wrong=structuredClone(markets);wrong.EQAAPL.marketId=markets.NVDA.base;
  assert.throws(()=>validateSharedElysiumMarkets(wrong,reviewed),/reviewed asset/);
});
