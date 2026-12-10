import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {Wallet,TypedDataEncoder} from '../app/vendor/ethers-6.17.0.js';
import {venueDomain} from '../app/private-hub-scope.js';
import {privateOrderTypes,runPrivateAgent} from './private_agent.mjs';
import {getPrivateChallenge,submitPrivateOrder,getPrivateStatus} from './admission_private.mjs';
import {createAdmissionGuard,createRejectionCache} from './admission_limits.mjs';
import {setupPrivateVenue} from './admission_fixture.mjs';
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));

test('HTTP, route and principal budgets are bounded, shared and recover after refill',()=>{
    let now=0;
    const guard=createAdmissionGuard({requestsPerSecond:2,requestBurst:2,orderPerSecond:2,orderBurst:2,
        maxActiveRequests:1,principalPerSecond:1,principalBurst:1,maxPrincipals:2},()=>now);
    const release=guard.enter('order');assert.equal(typeof release,'function');
    assert.equal(guard.enter('status'),null);release();release();assert.equal(guard.active,0);
    const next=guard.enter('order');next();assert.equal(guard.enter('order'),null);
    assert.equal(guard.principal('owner:a'),true);assert.equal(guard.principal('owner:a'),false);
    guard.principal('owner:b');guard.principal('owner:c');assert.equal(guard.trackedPrincipals,2);
    now=1000;assert.ok(guard.enter('status'));assert.equal(guard.principal('owner:c'),true);
});
test('stateless rejection cache has a hard size and expiry',()=>{
    let now=0;const cache=createRejectionCache(2,100,()=>now);
    cache.set('a',{a:1});cache.set('b',{b:1});cache.set('c',{c:1});
    assert.equal(cache.size,2);assert.equal(cache.get('a'),undefined);
    now=101;assert.equal(cache.get('c'),undefined);
    assert.throws(()=>createRejectionCache(0,100),/Invalid/);
});

test('intake saturation reserves status capacity and exhausted routes do not drain the global budget',()=>{
    const route=createAdmissionGuard({requestsPerSecond:1,requestBurst:2,challengePerSecond:1,challengeBurst:1});
    route.enter('challenge')();assert.equal(route.enter('challenge'),null);
    const order=route.enter('order');assert.equal(typeof order,'function');order();
    const status=route.enter('status');assert.equal(typeof status,'function');status();
    const concurrent=createAdmissionGuard({maxActiveRequests:3,reservedStatusRequests:1});
    const a=concurrent.enter('order'),b=concurrent.enter('order');
    assert.equal(concurrent.enter('order'),null);
    const s=concurrent.enter('status');assert.equal(typeof s,'function');a();b();s();
});

async function signOrder(f,agent,batchId,nonce='1') {
    const order={owner:f.owner,agent:agent.address,buy:true,lots:'1',limitPrice:'100000000',version:'1',nonce,
        expiry:String(f.now+600),batchId};
    return {order,signature:await agent.signTypedData(venueDomain({chainId:31337,market:f.market}),privateOrderTypes,order)};
}
const transport=(f,service)=>({chainId:31337,market:f.market,url:service.url,certificate:f.certificate});
function counts(f) {
    const db=new DatabaseSync(path.join(f.stateDir,'private-batches.sqlite'),{readOnly:true});
    try{return Object.fromEntries(['orders','batches','rejections'].map(n=>[n,db.prepare('SELECT COUNT(*) AS n FROM '+n).get().n]));}
    finally{db.close();}
}

test('public challenges and a few invalid signed batches perform no persistent writes or new chain reads',{timeout:20000},async t=>{
    const f=await setupPrivateVenue(t),baseGuard=createAdmissionGuard();let ownerCharges=0;
    const admissionGuard={...baseGuard,principal(key){if(key.startsWith('owner:'))ownerCharges++;return baseGuard.principal(key);}};
    const service=await f.start(false,{admissionGuard}),opts=transport(f,service),agent=Wallet.createRandom();
    const file=path.join(f.stateDir,'private-batches.sqlite'),before=(await fs.stat(file)).size,reads=f.requests.length;
    for(let i=0;i<6;i++)await getPrivateChallenge({...opts,upcoming:i%2===0});
    for(let i=1;i<=3;i++) {
        const signed=await signOrder(f,agent,'0x'+i.toString(16).padStart(64,'0'));
        const proof=await submitPrivateOrder({...opts,...signed});
        assert.equal(proof.body.reason,'UNKNOWN_BATCH');
        const digest=TypedDataEncoder.hash(venueDomain(opts),privateOrderTypes,signed.order);
        assert.equal((await getPrivateStatus({...opts,orderDigest:digest})).body.state,'rejected');
    }
    assert.equal(f.requests.length,reads);
    assert.equal(ownerCharges,0,'an arbitrary signed agent cannot consume a named owner quota');
    await service.close();assert.deepEqual(counts(f),{orders:0,batches:0,rejections:0});
    assert.equal((await fs.stat(file)).size,before);
});

test('eligible-window rejection history is bounded and the retained proof survives restart',{timeout:20000},async t=>{
    const f=await setupPrivateVenue(t),agent=Wallet.createRandom();
    const guard=()=>createAdmissionGuard({durableRejections:2,rejectionCacheEntries:2});
    let service=await f.start(false,{admissionGuard:guard()}),opts=transport(f,service);
    const {body:b}=await getPrivateChallenge({...opts,upcoming:true});
    const signed=await Promise.all([1,2,3].map(n=>signOrder(f,agent,b.batchId,String(n))));
    await delay(Math.max(0,b.opensAt-Date.now())+10);
    const proofs=await Promise.all(signed.map(entry=>submitPrivateOrder({...opts,...entry})));
    for(const p of proofs)assert.equal(p.body.reason,'INSUFFICIENT_BALANCE');
    await service.close();assert.deepEqual(counts(f),{orders:0,batches:0,rejections:2});
    const db=new DatabaseSync(path.join(f.stateDir,'private-batches.sqlite'),{readOnly:true});
    const kept=db.prepare('SELECT receipt FROM rejections ORDER BY rowid DESC LIMIT 1').get();db.close();
    const retained=JSON.parse(kept.receipt);
    const request=signed.find(e=>TypedDataEncoder.hash(venueDomain(opts),privateOrderTypes,e.order)===retained.body.orderDigest);
    assert.ok(request);service=await f.start(false,{admissionGuard:guard()});opts=transport(f,service);
    assert.deepEqual(await submitPrivateOrder({...opts,...request}),retained);
});

test('storage and pending-order caps reject new intake without discarding accepted evidence',{timeout:45000},async t=>{
    const f=await setupPrivateVenue(t),agent=Wallet.createRandom();await f.fundGrant({agent:agent.address});
    let service=await f.start(false,{admissionGuard:createAdmissionGuard({maxDatabaseBytes:1})}),opts=transport(f,service);
    async function fresh(nonce) {
        for(let attempt=0;attempt<3;attempt++) {
            const b=(await getPrivateChallenge({...opts,upcoming:true})).body;
            const signed=await signOrder(f,agent,b.batchId,nonce);await delay(Math.max(0,b.opensAt-Date.now())+10);
            const proof=await submitPrivateOrder({...opts,...signed});
            if(proof.body.reason!=='WINDOW_CLOSED')return {proof,signed};
        }
        assert.fail('Local scheduling repeatedly missed a complete batch window');
    }
    assert.equal((await fresh('1')).proof.body.reason,'STORAGE_BUSY');
    await service.close();assert.equal(counts(f).orders,0);
    service=await f.start(false,{admissionGuard:createAdmissionGuard({maxPendingOrders:1,maxPrincipalPendingOrders:1})});opts=transport(f,service);
    const {proof:accepted,signed:first}=await fresh('2');assert.equal(accepted.body.decision,'accepted',accepted.body.reason);
    assert.equal((await fresh('3')).proof.body.reason,'QUEUE_FULL');
    await service.close();assert.equal(counts(f).orders,1);
    service=await f.start(false);assert.deepEqual(await submitPrivateOrder({...transport(f,service),...first}),accepted);
});

test('a browser retries the exact journaled signature after HTTP throttling without duplicating an order',{timeout:20000},async t=>{
    const f=await setupPrivateVenue(t),base=createAdmissionGuard();let denied=false;
    const guard={...base,enter(route){if(route==='order' && !denied){denied=true;return null;}return base.enter(route);}};
    const service=await f.start(false,{admissionGuard:guard});
    const local=path.join(f.tmp,'private-markets.json'),state=path.join(f.tmp,'private-sdk');
    await fs.writeFile(local,JSON.stringify({chainId:31337,markets:{NVDA:{...f.manifest,operatorUrl:service.url}}}));
    const run=(command,args={})=>runPrivateAgent(command,{local,rpc:f.rpcUrl,'state-dir':state,...args});
    const {agent}=await run('init');await f.fundGrant({agent});await run('bind',{owner:f.owner,version:'1'});
    const browserScope={market:f.market,agent,owner:f.owner,version:'1'};
    const request={'request-id':'throttled-once',lots:'1',side:'buy','limit-price-micros':'100000000',submit:true,browserScope};
    await assert.rejects(run('order',request),/RATE_LIMITED/);
    const file=path.join(state,'private-session.sqlite'),db=new DatabaseSync(file);
    const before=db.prepare('SELECT digest,signature FROM signed_orders').get();db.close();
    const result=await run('order',request);
    assert.equal(result.orderDigest,before.digest);assert.ok(['accepted','rejected'].includes(result.decision));
    const reopened=new DatabaseSync(file);const rows=reopened.prepare('SELECT digest,signature FROM signed_orders').all();reopened.close();
    assert.deepEqual(rows,[before]);
});
