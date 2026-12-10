import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {sign} from 'node:crypto';
import {JsonRpcProvider,Wallet} from '../app/vendor/ethers-6.17.0.js';
import {canonicalJson} from './admission.mjs';
import {venueDomain} from '../app/private-hub-scope.js';
import {setupElysiumVenue,waitForElysiumFixture} from './elysium_desk_fixture.mjs';
import {runPrivateAgent,privateOrderTypes} from './private_agent.mjs';
import {getPrivateChallenge} from './admission_private.mjs';
import {readOperatorDemand,createOrderDemand,createFundingDemand,demandFilename} from './elysium_reference_demand.mjs';
import {readSealedJob,jobName,sponsorReleases} from './private_sponsor.mjs';

for(const stockDecimals of [8,18])test('native '+stockDecimals+'-decimal funding and signed orders wake only their own stale reference',
    {timeout:30000},async t=>{
    const f=await setupElysiumVenue(t,{stockDecimals}),provider=new JsonRpcProvider(f.rpcUrl,undefined,{cacheTimeout:-1});
    t.after(()=>provider.destroy());
    const agent=(command,args={})=>runPrivateAgent(command,{local:f.local,rpc:f.rpcUrl,
        'state-dir':path.join(f.tmp,'agent'),...args});
    const {agent:session}=await agent('init');
    const expiry=Number(BigInt((await f.head()).timestamp))+600;
    const risk=await f.deploy('ElysiumStockRiskAccount','ElysiumStockRiskAccount.sol',[
        f.owner,f.market,f.marketId,f.manifest.runtimeHash,[session,200_000_000,300_000_000,400_000_000,1000,expiry]]);
    await f.cash.write('faucet',[400_000_000]);
    await f.cash.write('approve',[risk.address,300_000_000]);
    await risk.write('deposit',[false,300_000_000]);
    await agent('bind',{owner:risk.address,version:'1'});
    const markets=[f.manifest],hint=()=>readOperatorDemand({directory:f.referenceDemandDir,markets,chainId:31337});
    const artifacts=JSON.parse(await fs.readFile(new URL('../app/elysium-contracts.json',import.meta.url)));
    let now=Number(BigInt((await f.head()).timestamp))*1000;
    const funding=createFundingDemand({provider,markets,chainId:31337,artifacts,stateFile:path.join(f.tmp,'funding-demand.json'),clock:()=>now});
    assert.deepEqual(await funding(),[]);
    await getPrivateChallenge({chainId:31337,market:f.market,marketId:f.marketId,url:f.manifest.operatorUrl,certificate:f.manifest.certificate});
    assert.deepEqual(hint(),[],'a public challenge cannot request a paid update');
    await f.rpc('evm_increaseTime',[f.referenceMaxAge+1]);await f.rpc('evm_mine');
    now=Number(BigInt((await f.head()).timestamp))*1000;
    assert.deepEqual(await funding(),[],'old mined approvals cannot wake after idle');
    const order={'request-id':'stale-first',side:'buy',lots:'1','limit-price-micros':'100000000',submit:true};
    await assert.rejects(agent('order',{...order,lots:'4'}),/budget|collateral|balance/i);
    assert.deepEqual(hint(),[],'invalid requests cannot create a demand hint');
    const queued=await agent('order',order);
    assert.equal(queued.decision,'accepted');
    await waitForElysiumFixture(()=>hint().includes(f.marketId),'authenticated signed-order demand');
    const orderDemand=createOrderDemand({provider,directory:f.referenceDemandDir,markets,chainId:31337,artifacts});
    assert.deepEqual(await orderDemand(),[f.marketId],'the payer independently verifies live signatures, collateral and policies');
    const file=path.join(f.referenceDemandDir,demandFilename(f.marketId));
    const original=await fs.readFile(file,'utf8'),tampered=JSON.parse(original);
    await f.cash.write('faucet',[100_000_000],f.seller);
    await f.cash.write('approve',[f.market,100_000_000],f.seller);
    await f.write('deposit',[false,100_000_000],f.seller);
    await f.write('registerRiskAccount',[],f.seller);
    const fake=Wallet.createRandom(),fakeOrder={...tampered.body.requests[0].order,owner:f.seller,agent:fake.address};
    const fakeProof=structuredClone(tampered);
    fakeProof.body.requests=[{order:fakeOrder,signature:await fake.signTypedData(venueDomain({chainId:31337,market:f.market,marketId:f.marketId}),privateOrderTypes,fakeOrder)}];
    const tls=await fs.readFile(path.join(f.tmp,'operator/operator.key'));
    fakeProof.signature=sign('sha256',Buffer.from('FOLIO-PRIVATE-OPERATOR/v1\n'+canonicalJson(fakeProof.body)),tls).toString('base64');
    await fs.writeFile(file,JSON.stringify(fakeProof));
    assert.deepEqual(await orderDemand(),[],'a funded self-registered fake risk account cannot spend the price payer');
    await fs.writeFile(file,original);
    tampered.body.marketId=f.owner;
    await fs.writeFile(file,JSON.stringify(tampered));
    assert.throws(hint,/Invalid reference demand/);
    await fs.writeFile(file,original);
    assert.deepEqual(readOperatorDemand({directory:f.referenceDemandDir,markets,chainId:31337,now:Date.now()+31_000}),[],
        'old operator hints cannot keep a payer awake');
    const releases=sponsorReleases({chainId:31337,markets:{NVDA:f.manifest}},31337);
    const name=jobName(f.market,queued.batchId,f.marketId);
    await assert.rejects(fs.access(path.join(f.spool,'jobs',name)),/ENOENT/,'stale orders cannot be simulated away or settled');
    await f.publishReference();
    await waitForElysiumFixture(()=>{
        try{return readSealedJob(f.spool,name,releases,31337);}catch(e){if(e.code!=='ENOENT')throw e;}
    },'held batch recovers only after authenticated child delivery');
    assert.deepEqual(await orderDemand(),[],'a delivered reference clears paid demand');
    await risk.write('revoke');
    assert.deepEqual(await orderDemand(),[],'a revoked live policy cannot use an old signed hint to pay again');
    const fundingRisk=await f.deploy('ElysiumStockRiskAccount','ElysiumStockRiskAccount.sol',[
        f.owner,f.market,f.marketId,f.manifest.runtimeHash,[session,200_000_000,300_000_000,400_000_000,1000,expiry]]);

    await f.rpc('evm_increaseTime',[f.referenceMaxAge+1]);await f.rpc('evm_mine');
    now=Number(BigInt((await f.head()).timestamp))*1000;
    await assert.rejects(fundingRisk.write('deposit',[false,1]),/reverted/);
    await f.cash.write('approve',[fundingRisk.address,100_000_000]);
    now=Number(BigInt((await f.head()).timestamp))*1000;
    assert.deepEqual(await funding(),[f.marketId],'only a new funded, owner-approved risk-account deposit wakes its reference');
    await f.cash.write('approve',[fundingRisk.address,0]);
    assert.deepEqual(await funding(),[],'revocation cancels a cached funding request before a signer can pay');
    await f.cash.write('approve',[fundingRisk.address,100_000_000]);
    now+=5000;
    await f.rpc('evm_increaseTime',[5]);await f.rpc('evm_mine');
    assert.deepEqual(await funding(),[f.marketId]);
    await f.publishReference();
    await fundingRisk.write('deposit',[false,100_000_000]);
    assert.equal((await f.hub.read('balanceOf',[f.marketId,fundingRisk.address]))[1],100_000_000n);
    assert.deepEqual(await funding(),[],'a completed funding operation cannot keep requesting refreshes');
    now+=91_000;
    // No new activity: funding demand expires instead of becoming a subscription.
    await f.rpc('evm_increaseTime',[91]);await f.rpc('evm_mine');
    assert.deepEqual(await funding(),[]);
});

test('a previously fresh sealed batch keeps authenticated demand until its keeper confirms settlement',{timeout:20000},async t=>{
    const f=await setupElysiumVenue(t),provider=new JsonRpcProvider(f.rpcUrl,undefined,{cacheTimeout:-1});
    t.after(()=>provider.destroy());
    const agent=(command,args={})=>runPrivateAgent(command,{local:f.local,rpc:f.rpcUrl,
        'state-dir':path.join(f.tmp,'agent'),...args});
    const {agent:session}=await agent('init'),expiry=Number(BigInt((await f.head()).timestamp))+600;
    const risk=await f.deploy('ElysiumStockRiskAccount','ElysiumStockRiskAccount.sol',[
        f.owner,f.market,f.marketId,f.manifest.runtimeHash,[session,200_000_000,300_000_000,400_000_000,1000,expiry]]);
    await f.cash.write('faucet',[200_000_000]);await f.cash.write('approve',[risk.address,200_000_000]);
    await risk.write('deposit',[false,200_000_000]);await agent('bind',{owner:risk.address,version:'1'});
    const receipt=await agent('order',{'request-id':'fresh-to-stale',side:'buy',lots:'1','limit-price-micros':'100000000',submit:true});
    const name=jobName(f.market,receipt.batchId,f.marketId);
    await waitForElysiumFixture(async()=>{try{await fs.access(path.join(f.spool,'jobs',name));return true;}catch{return false;}},'fresh sponsored batch');
    const artifacts=JSON.parse(await fs.readFile(new URL('../app/elysium-contracts.json',import.meta.url)));
    const demand=createOrderDemand({provider,directory:f.referenceDemandDir,markets:[f.manifest],chainId:31337,artifacts});
    assert.deepEqual(await demand(),[],'fresh pending batches do not pay for another update');
    await f.rpc('evm_increaseTime',[f.referenceMaxAge+1]);await f.rpc('evm_mine');
    assert.deepEqual(await demand(),[f.marketId],'expiry between sealing and keeper inclusion can wake the oracle');
    await f.publishReference();assert.deepEqual(await demand(),[]);
});
