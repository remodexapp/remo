import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {Wallet} from '../app/vendor/ethers-6.17.0.js';
import {startRadar,filterRows} from './holder_radar.mjs';

const origin='http://127.0.0.1:49273';
const now=()=>Math.floor(Date.now()/1000);
const wallet=()=>Wallet.createRandom();
async function setup(t) {
    const stateDir=await mkdtemp(path.join(os.tmpdir(),'newleaf-radar-'));
    const tiers=new Map();
    const tier=(id='base')=>({id,balance:'1000000',configured:true,tokenAddress:wallet().address});
    const quotes={asOf:now(),rows:[{symbol:'NVDA',name:'NVIDIA',underlying:100,underlyingAsOf:now(),
        reference:102,referenceExpires:now()+60,spreadPct:2,available:true,reason:null},
        {symbol:'AAPL',name:'Apple',underlying:200,underlyingAsOf:now(),reference:198,
            referenceExpires:now()+60,spreadPct:-1,available:true,reason:null}]};
    const assess=async address=>{
        if (tiers.get(address)==='fail') throw Error('RPC down');
        return tier(tiers.get(address));
    };
    const opts={stateDir,port:0,origin,secure:false,interval:3600000,assess,
        data:{symbols:['NVDA','AAPL'],snapshot:async()=>quotes}};
    let service=await startRadar(opts);
    t.after(async()=>{await service.close();await rm(stateDir,{recursive:true,force:true});});
    async function request(route,{method='GET',body,cookie='',from=origin}={}) {
        const response=await fetch(service.url+'/api/radar'+route,{method,headers:{
            Origin:from,Cookie:cookie,...(body?{'Content-Type':'application/json'}:{})},body:body?JSON.stringify(body):undefined});
        const value=response.headers.get('content-type')?.includes('application/json')?await response.json():await response.text();
        return {status:response.status,value,cookie:response.headers.get('set-cookie')?.split(';')[0]};
    }
    async function sign(w) {
        const challenge=await request('/challenge',{method:'POST',body:{address:w.address}});
        const response=await request('/session',{method:'POST',body:{id:challenge.value.id,signature:await w.signMessage(challenge.value.message)}});
        assert.equal(response.status,200);
        return response.cookie;
    }
    return {request,sign,tiers,quotes,check:()=>service.checkAlerts(),
        restart:async()=>{await service.close();service=await startRadar(opts);}};
}

test('wallet challenge cannot be forged, replayed or requested cross-origin',async t=>{
    const f=await setup(t),a=wallet(),b=wallet();
    assert.equal((await f.request('/challenge',{method:'POST',body:{address:a.address},from:'https://attacker.example'})).status,403);
    const c=(await f.request('/challenge',{method:'POST',body:{address:a.address}})).value;
    assert.equal((await f.request('/session',{method:'POST',body:{id:c.id,signature:await b.signMessage(c.message)}})).status,401);
    assert.equal((await f.request('/session',{method:'POST',body:{id:c.id,signature:await a.signMessage(c.message)}})).status,401);
    const cookie=await f.sign(a);
    assert.equal((await f.request('/session',{cookie})).value.address,a.address);
    assert.equal((await f.request('/data',{cookie})).status,403);
    await f.request('/session',{method:'DELETE',cookie});
    assert.equal((await f.request('/session',{cookie})).status,401);
});

test('server enforces tiers, quotas, alert ownership, and atomic batch creation',async t=>{
    const f=await setup(t),mid=wallet(),core=wallet();
    f.tiers.set(mid.address,'mid');f.tiers.set(core.address,'core');
    const m=await f.sign(mid),c=await f.sign(core);
    assert.equal((await f.request('/export',{cookie:m})).status,403);
    const alert={symbols:['NVDA','AAPL'],metric:'spread',condition:'above',threshold:1};
    assert.equal((await f.request('/alerts',{method:'POST',body:alert,cookie:m})).status,403);
    const batch=await f.request('/alerts',{method:'POST',body:alert,cookie:c});
    assert.equal(batch.value.alerts.length,2);
    await f.request('/alerts/'+batch.value.alerts[0].id,{method:'DELETE',cookie:m});
    assert.equal((await f.request('/alerts',{cookie:c})).value.alerts.length,2);
    for (let i=0;i<3;i++) assert.equal((await f.request('/alerts',{method:'POST',cookie:m,body:{...alert,symbols:['NVDA']}})).status,201);
    assert.equal((await f.request('/alerts',{method:'POST',cookie:m,body:{...alert,symbols:['NVDA']}})).status,409);
    for (let i=0;i<60;i++) assert.equal((await f.request('/data',{cookie:m})).status,200);
    assert.equal((await f.request('/data',{cookie:m})).status,429);
    assert.equal((await f.request('/data',{cookie:c})).status,200);
    assert.match((await f.request('/export',{cookie:c})).value,/NVIDIA/);
    f.tiers.set(core.address,'base');
    assert.equal((await f.request('/data',{cookie:c})).status,403);
    f.tiers.set(core.address,'fail');
    assert.equal((await f.request('/data',{cookie:c})).status,503);
});

test('server triggers fresh one-shot alerts without a browser and preserves them across restarts',async t=>{
    const f=await setup(t),a=wallet();f.tiers.set(a.address,'core');
    const cookie=await f.sign(a);
    const create=async(metric,condition,threshold)=>(await f.request('/alerts',{method:'POST',cookie,
        body:{symbols:['NVDA'],metric,condition,threshold}})).value;
    await create('price','above',99);await create('spread','above',1);
    f.quotes.rows[0].underlyingAsOf=now()-901;
    await f.check();
    assert.equal((await f.request('/alerts',{cookie})).value.events.length,0);
    f.quotes.rows[0].underlyingAsOf=now();
    f.quotes.rows[0].referenceExpires=now()-1;
    f.tiers.set(a.address,'base');
    await f.check();
    assert.equal((await f.request('/alerts',{cookie})).value.events.length,0);
    f.tiers.set(a.address,'core');
    await f.check();await f.check();
    assert.equal((await f.request('/alerts',{cookie})).value.events.length,1);
    f.quotes.rows[0].referenceExpires=now()+60;
    await f.restart();await f.check();
    const result=(await f.request('/alerts',{cookie})).value;
    assert.equal(result.events.length,2);
    assert.equal(result.alerts.filter(a=>a.status==='triggered').length,2);
    assert.equal((await f.request('/session',{cookie})).value.address,a.address);
});

test('advanced filters exclude unavailable or expired comparisons when a spread is requested',()=>{
    const snapshot={rows:[{symbol:'NVDA',underlying:100,underlyingAsOf:now(),referenceExpires:now()+60,spreadPct:2},
        {symbol:'AAPL',underlying:200,underlyingAsOf:now()-1000,referenceExpires:now()-1,spreadPct:-1}]};
    assert.equal(filterRows(snapshot,new URLSearchParams('direction=premium&minSpread=1')).length,1);
    assert.equal(filterRows(snapshot,new URLSearchParams('direction=discount')).length,0);
    assert.equal(filterRows(snapshot,new URLSearchParams())[1].spreadPct,null);
    assert.throws(()=>filterRows(snapshot,new URLSearchParams('minPrice=100&maxPrice=1')),/Invalid filter/);
});
