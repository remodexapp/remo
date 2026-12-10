import test from 'node:test';
import assert from 'node:assert/strict';
import {createReferenceKeeper,prepareReferenceUpdate,referenceRelayAbi} from './elysium_reference_keeper.mjs';
import {Interface,keccak256} from '../app/vendor/ethers-6.17.0.js';

test('Unsigned update verifies release routing and caps the estimated native message value',async()=>{
  const address=n=>'0x'+n.toString(16).padStart(40,'0');
  const [relay,inbox,receiver,quote,stock,payer,unavailable]=[1,2,3,4,5,6,7].map(address);
  const now=Math.floor(Date.now()/1000),code='0x6000';
  const abi=new Interface([
    'function receiver() view returns(address)','function inbox() view returns(address)',
    'function quoteToken() view returns(address)','function sourceRelay() view returns(address)',
    'function sourceAlias() view returns(address)','function targetChainId() view returns(uint256)',
    'function snapshotAvailable() view returns(address[],uint64[],uint64,uint64)',
    'function sequence() view returns(uint64)','function observation(address) view returns(uint64,uint64,uint64,uint64)',
    'function receivePrices(uint256,uint256,address,uint64,uint64,uint64,address[],uint64[])',
    'function calculateRetryableSubmissionFee(uint256,uint256) view returns(uint256)'
  ]);
  const answers={receiver:[receiver],inbox:[inbox],quoteToken:[quote],sourceRelay:[relay],sourceAlias:[address(7)],
    targetChainId:[99901],snapshotAvailable:[[unavailable,stock],[0,100_000_000],now,123],sequence:[1],observation:[100_000_000,now-200,1,122],
    calculateRetryableSubmissionFee:[100]};
  const rpc=chain=>({getNetwork:async()=>({chainId:BigInt(chain)}),getCode:async()=>code,
    getBlock:async()=>({timestamp:now,baseFeePerGas:1n}),getFeeData:async()=>({maxFeePerGas:10n}),
    estimateGas:async({data})=>{
      const message=abi.decodeFunctionData('receivePrices',data);
      assert.deepEqual(Array.from(message[6]),[stock]);assert.deepEqual(Array.from(message[7]),[100_000_000n]);
      return 150000n;
    },call:async tx=>{
      const f=abi.parseTransaction({data:tx.data});
      if(f.name==='observation')assert.equal(f.args[0],stock);
      return abi.encodeFunctionResult(f.name,answers[f.name]);
    }});
  const release={sourceChainId:999,targetChainId:99901,relay,inbox,receiver,quote,stocks:[unavailable,stock],
    relayRuntimeHash:keccak256(code),inboxRuntimeHash:keccak256(code),receiverRuntimeHash:keccak256(code)};
  const args={source:rpc(999),child:rpc(99901),release,payer,maxParentValue:7_000_000n};
  const job=await prepareReferenceUpdate(args);
  assert.equal(job.chainId,999);assert.equal(job.value,6_000_200n);assert.equal(job.to,relay);
  const {indices}=referenceRelayAbi.decodeFunctionData('relaySelected',job.data);
  assert.deepEqual(Array.from(indices),[1n]);
  await assert.rejects(prepareReferenceUpdate({...args,maxParentValue:1n}),/exceeds/);
  await assert.rejects(prepareReferenceUpdate({...args,child:rpc(999)}),/network mismatch/);
  await assert.rejects(prepareReferenceUpdate({...args,release:{...release,relayRuntimeHash:'0x'+'00'.repeat(32)}}),/code mismatch/);
  await assert.rejects(prepareReferenceUpdate({...args,release:{...release,stocks:[stock,unavailable]}}),/Unexpected source observation/);
  answers.snapshotAvailable[1]=[0,0];
  await assert.rejects(prepareReferenceUpdate(args),/All reviewed HyperCore spot references are unavailable/);
});

test('Price keeper coalesces work and waits before another paid relay',async()=>{
  let prepares=0,sends=0,at=0;
  const keeper=createReferenceKeeper({clock:()=>at,retryAfterMs:60000,
    prepare:async()=>{prepares++;return {data:'0x01'}},
    send:async()=>{sends++;return {hash:'0xabc',wait:async()=>({status:1})}}});
  const first=keeper.tick();
  assert.equal((await keeper.tick()).status,'busy');
  assert.equal((await first).status,'parent-confirmed-awaiting-delivery');
  assert.equal((await keeper.tick()).status,'awaiting-delivery');
  assert.equal(prepares,1);assert.equal(sends,1);
  at=60001;
  await keeper.tick();
  assert.equal(sends,2);
});

test('Keeper without a signing callback returns an unsigned job only',async()=>{
  const keeper=createReferenceKeeper({prepare:async()=>({value:1n})});
  assert.equal((await keeper.tick()).status,'unsigned');
  const current=createReferenceKeeper({prepare:async()=>null,send:()=>assert.fail('Unexpected signing')});
  assert.equal((await current.tick()).status,'current');
});

test('Keeper rejects an unsuccessful parent receipt and requires an explicit HYPE budget',async()=>{
  const keeper=createReferenceKeeper({prepare:async()=>({}),send:async()=>({hash:'0xabc',wait:async()=>({status:0})})});
  await assert.rejects(keeper.tick(),/reverted/);
  await assert.rejects(prepareReferenceUpdate({release:{sourceChainId:999,targetChainId:99901,stocks:['x']},payer:'x'}),/budget/);
});
