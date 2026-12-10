import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {Contract,JsonRpcProvider,Wallet} from '../app/vendor/ethers-6.17.0.js';
import {setupElysiumVenue,waitForElysiumFixture} from './elysium_desk_fixture.mjs';
import {startAgentBridge} from './agent_bridge.mjs';
import {privateSessionDir} from './private_agent.mjs';
import {verifyRiskAccount} from '../app/private-risk.js';
import {createRadarData} from './holder_radar_data.mjs';
import {createEligibility,startRadar} from './holder_radar.mjs';
const origin='http://127.0.0.1:49273';
const day=86400;

test('Native ELY risk account, paired agent and persistent unattended strategy survive restart and stop on revocation', {timeout:30000},async t=>{
  const f=await setupElysiumVenue(t),provider=new JsonRpcProvider(f.rpcUrl,undefined,{cacheTimeout:-1});
  t.after(()=>provider.destroy());
  const stateRoot=path.join(f.tmp,'bridge-users');
  const options={port:0,local:f.local,rpc:f.rpcUrl,stateRoot};
  let bridge=await startAgentBridge(options);
  t.after(()=>bridge.close());
  const post=async(route,body,token=bridge.token)=>{
    const response=await fetch(bridge.url+'/v1/'+route,{method:'POST',headers:{origin,authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify(body)});
    return {status:response.status,body:await response.json()};
  };
  assert.equal((await post('sessions',{},'wrong-pairing-code')).status,401);
  const info=(await post('info',{stock:'NVDA'})).body;
  const expiry=Number(BigInt((await f.head()).timestamp))+5*day;
  const risk=await f.deploy('ElysiumStockRiskAccount','ElysiumStockRiskAccount.sol',[
    f.owner,f.market,f.marketId,f.manifest.runtimeHash,[info.agent,120_000_000,240_000_000,400_000_000,1000,expiry]]);
  await f.cash.write('faucet',[300_000_000]);
  await f.cash.write('approve',[risk.address,300_000_000]);
  await risk.write('deposit',[false,300_000_000]);
  const artifacts=JSON.parse(await fs.readFile(new URL('../app/elysium-contracts.json',import.meta.url)));
  const venue=await verifyRiskAccount({address:risk.address,wallet:f.owner,read:provider,abi:artifacts,release:f.manifest,
    venue:new (await import('../app/vendor/ethers-6.17.0.js')).Contract(f.market,artifacts.market,provider)});
  assert.equal(venue.target,risk.address);
  const scope={stock:'NVDA',market:f.market,marketId:f.marketId,agent:info.agent,owner:risk.address};
  const grant={...scope,version:'1'};
  assert.equal((await post('bind',grant)).status,200);
  const plan={...grant,id:randomUUID(),side:'buy',lots:'1',limitPriceMicros:'100000000',startAt:String(Math.floor(Date.now()/1000)+60),days:'3'};
  assert.equal((await post('strategy-start',{...plan,lots:'2'})).status,400);
  assert.equal((await post('strategy-start',plan)).status,200);
  const control={...grant,id:plan.id};
  assert.equal((await post('strategy-pause',control)).status,200);
  assert.equal((await post('strategy-resume',control)).status,200);
  const oldToken=bridge.token;
  await bridge.close();
  const dir=privateSessionDir({'state-dir':path.join(stateRoot,'nvda')},'NVDA',f.manifest,31337);
  const db=new DatabaseSync(path.join(dir,'private-session.sqlite'));t.after(()=>db.close());
  db.prepare('UPDATE daily_slots SET scheduledAt=? WHERE strategy=? AND slot=1').run(Math.floor(Date.now()/1000)-1,plan.id);
  bridge=await startAgentBridge(options);
  assert.notEqual(bridge.token,oldToken);
  const slots=()=>db.prepare('SELECT * FROM daily_slots WHERE strategy=? ORDER BY slot').all(plan.id);
  const waitForSlot=(index,expected,description)=>waitForElysiumFixture(()=>{
    const slot=slots()[index];
    if (slot.state !== 'pending' && slot.state !== expected)
      throw Error(description + ' ended in ' + slot.state + ': ' + (slot.reason || 'no reason'));
    return slot.state === expected;
  },description,8000);
  await waitForSlot(0,'submitted','persisted native strategy execution');
  const history=(await post('history',scope)).body;
  assert.equal(history.orders.length,1);
  assert.equal(history.orders[0].decision,'accepted');
  const digest=history.orders[0].orderDigest;
  await bridge.close();bridge=await startAgentBridge(options);
  assert.equal((await post('history',scope)).body.orders[0].orderDigest,digest);
  assert.equal((await post('history',scope)).body.orders.length,1);
  await risk.write('revoke');
  db.prepare('UPDATE daily_slots SET scheduledAt=? WHERE strategy=? AND slot=2').run(Math.floor(Date.now()/1000)-1,plan.id);
  await bridge.close();bridge=await startAgentBridge(options);
  await waitForSlot(1,'failed','revocation blocks native strategy');
  assert.equal((await post('strategies',scope)).body.strategies[0].state,'stopped');
  await risk.write('withdraw',[false,300_000_000]);
  assert.equal((await f.cash.read('balanceOf',[f.owner]))[0],300_000_000n);
});

test('Native reference powers holder Radar; actual token balances gate alerts, export and signed sessions', {timeout:20000},async t=>{
  const f=await setupElysiumVenue(t),provider=new JsonRpcProvider(f.rpcUrl,undefined,{cacheTimeout:-1});
  t.after(()=>provider.destroy());
  const now=Math.floor(Date.now()/1000);
  const data=await createRadarData({local:true,provider,manifest:{chainId:31337,markets:{NVDA:f.manifest}},
    catalog:{markets:{NVDA:{name:'NVIDIA'}}},
    loadQuotes:async()=>({quotes:{NVDA:{price:99,asOf:now,source:'Local test quote'}}}),
    loadConversion:async()=>({value:0.99,updated:now,expires:now+300})});
  t.after(()=>data.close());
  const snapshot=await data.snapshot();
  assert.equal(snapshot.rows[0].reference,100);
  assert.equal(snapshot.rows[0].spreadPct,0);
  const binding=path.join(f.tmp,'holder-binding.json');
  await fs.writeFile(binding,JSON.stringify({chainId:31337,address:f.stock.address,decimals:18,totalSupply:'1000000000'}));
  const eligibility=await createEligibility(binding,{localChainId:31337,provider});t.after(()=>eligibility.close());
  // A local issuer fixture funds the real balanceOf path; no hard-coded entitlement result is injected.
  const holder=Wallet.createRandom();
  await f.stock.write('faucet',[5_000_000n*10n**18n],f.owner);
  await f.stock.write('transfer',[holder.address,5_000_000n*10n**18n]);
  assert.equal((await eligibility.assess(holder.address)).id,'core');
  assert.equal((await eligibility.assess(f.seller)).id,'base');
  const opts={stateDir:path.join(f.tmp,'radar'),origin,port:0,secure:false,interval:3600000,data,assess:eligibility.assess};
  let service=await startRadar(opts);t.after(()=>service.close());
  const request=async(route,{method='GET',body,cookie=''}={})=>{
    const r=await fetch(service.url+'/api/radar'+route,{method,headers:{origin,cookie,...(body?{'content-type':'application/json'}:{})},body:body?JSON.stringify(body):undefined});
    return {status:r.status,cookie:r.headers.get('set-cookie')?.split(';')[0],body:r.headers.get('content-type')?.includes('application/json')?await r.json():await r.text()};
  };
  const challenge=await request('/challenge',{method:'POST',body:{address:holder.address}});
  const session=await request('/session',{method:'POST',body:{id:challenge.body.id,signature:await holder.signMessage(challenge.body.message)}});
  assert.equal(session.status,200);const cookie=session.cookie;
  assert.equal((await request('/data',{cookie})).status,200);
  assert.equal((await request('/export',{cookie})).status,200);
  assert.equal((await request('/alerts',{method:'POST',cookie,body:{symbols:['NVDA'],metric:'spread',condition:'above',threshold:-1}})).status,201);
  await service.checkAlerts();
  assert.equal((await request('/alerts',{cookie})).body.events.length,1);
  await service.close();service=await startRadar(opts);
  assert.equal((await request('/alerts',{cookie})).body.events.length,1);
  await f.rpc('anvil_setBalance',[holder.address,'0xde0b6b3a7640000']);
  const holderToken=new Contract(f.stock.address,f.stock.abi,holder.connect(provider));
  await (await holderToken.transfer(f.seller,5_000_000n*10n**18n)).wait();
  assert.equal((await eligibility.assess(holder.address)).id,'base');
  assert.equal((await request('/export',{cookie})).status,403);
  await f.stock.write('transfer',[holder.address,5_000_000n*10n**18n],f.seller);
  assert.equal((await request('/export',{cookie})).status,200);
});
