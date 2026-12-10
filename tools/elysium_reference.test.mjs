import test from 'node:test';
import assert from 'node:assert/strict';
import {JsonRpcProvider} from '../app/vendor/ethers-6.17.0.js';
import {readElysiumReference,readElysiumObservations} from '../app/elysium-reference.js';
import {validateUsdcConversion,loadUsdcConversion} from '../app/usdc-conversion.js';
import {setupElysiumVenue} from './elysium_desk_fixture.mjs';

test('Native reader verifies real Hub and receiver; stale and foreign releases fail closed',async t=>{
  const f=await setupElysiumVenue(t);
  const provider=new JsonRpcProvider(f.rpcUrl,undefined,{cacheTimeout:-1});
  t.after(()=>provider.destroy());
  const read=release=>readElysiumReference({provider,release,chainId:31337});
  const fresh=await read(f.manifest);
  assert.equal(fresh.priceMicros,100_000_000n);
  assert.equal(fresh.source,'HyperCore spot');
  await f.rpc('evm_increaseTime',[1]);
  await f.rpc('evm_mine',[]);
  await f.publishReference(101_000_000n);
  const history=await readElysiumObservations({provider,release:f.manifest,chainId:31337});
  assert.equal(history.length,2);
  assert.deepEqual(history.map(p=>p.price),['100','101']);
  assert.equal(history[0].updated,fresh.observedAt);
  assert.equal(fresh.rate,null);
  assert.equal(fresh.observedAt,Number(f.firstReference.observedAt));
  await assert.rejects(read({...f.manifest,runtimeHash:'0x'+'00'.repeat(32)}),/code does not match/);
  await assert.rejects(read({...f.manifest,referenceRelay:f.owner}),/parent relay/);
  await assert.rejects(readElysiumReference({provider,release:f.manifest}),/another chain/);
  await f.rpc('evm_increaseTime',[f.referenceMaxAge+1]);
  await f.rpc('evm_mine',[]);
  const stale=await read(f.manifest);
  assert.equal(stale.priceMicros,undefined);
  assert.equal(stale.lastPriceMicros,101_000_000n);
  assert.match(stale.status,/expired/);
});

test('Informational USDC conversion rejects stale, future and invalid quotes without a dollar peg fallback',async()=>{
  const now=1_800_000_000;
  const quote=(usd,time=now)=>({'usd-coin':{usd,last_updated_at:time}});
  assert.equal(validateUsdcConversion(quote(0.98),now).value,0.98);
  for(const row of [quote(0),quote(-1),quote(NaN),quote(1,now-300),quote(1,now+31),{}])
    assert.equal(validateUsdcConversion(row,now),null);
  const absent=await loadUsdcConversion({now,fetcher:async()=>({ok:false})});
  assert.equal(absent,null);
});
