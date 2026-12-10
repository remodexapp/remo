import {historyBrowser} from './personal_history_fixture.mjs';
import {readPersonalHistory} from '../app/personal-history.js';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs/promises';
import os from 'node:os';
import http from 'node:http';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as delay} from 'node:timers/promises';
import {randomUUID} from 'node:crypto';
import {runPrivateAgent,loadPrivateMarkets} from './private_agent.mjs';
import {startAgentBridge} from './agent_bridge.mjs';
import {setupPrivateVenue} from './admission_fixture.mjs';
import {inspectPrivateSettlement} from './admission_private.mjs';

const origin='http://127.0.0.1:49273';
function client(bridge) {
    return (route,data,overrides={})=>new Promise((resolve,reject)=>{
        const headers={Origin:origin,Authorization:'Bearer '+bridge.token,'Content-Type':'application/json',...overrides.headers};
        const req=http.request(bridge.url+'/v1/'+route,{method:overrides.method??'POST',headers},res=>{
            const parts=[];res.on('data',v=>parts.push(v));
            res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,data:parts.length?JSON.parse(Buffer.concat(parts)):null}));
        });
        req.on('error',reject);
        req.end(data?JSON.stringify(data):undefined);
    });
}

test('loopback bridge requires the exact origin/host, fresh bearer and scoped JSON',async t=>{
    const stateRoot=await fs.mkdtemp(path.join(os.tmpdir(),'folio-bridge-auth-'));
    t.after(()=>fs.rm(stateRoot,{recursive:true,force:true}));
    await assert.rejects(startAgentBridge({origin:'http://example.com',port:0}),/loopback origin/);
    const bridge=await startAgentBridge({port:0,stateRoot});
    t.after(()=>bridge.close());
    assert.match(bridge.token,/^[\w-]{43}$/);
    assert.equal(bridge.pairingCode,bridge.port+'.'+bridge.token);
    const call=client(bridge);
    const body={stock:'NVDA'};
    for(const headers of [{Origin:'null'},{Origin:origin+'.attacker.test'},{Origin:'http://localhost:49273'},
        {Host:'different.example:'+bridge.port},{Host:'127.0.0.1:'+(bridge.port+1)}]) {
        const r=await call('info',body,{headers});
        assert.equal(r.status,403);
        assert.equal(r.headers['access-control-allow-origin'],undefined);
    }
    assert.equal((await call('info',body,{headers:{Authorization:'Bearer nope'}})).status,401);
    assert.equal((await call('info',body,{headers:{'Content-Type':'text/plain'}})).status,415);
    assert.equal((await call('info',null,{method:'GET'})).status,405);
    assert.equal((await call('rpc',body)).status,404);
    assert.equal((await call('info?token=abc',body)).status,404);
    assert.equal((await call('info',{...body,'state-dir':'/tmp'})).status,400);
    assert.equal((await call('info',{...body,key:'x'.repeat(5000)})).status,413);
    const preflight={method:'OPTIONS',headers:{'Access-Control-Request-Method':'POST','Access-Control-Request-Headers':'authorization, content-type',
        'Access-Control-Request-Private-Network':'true'}};
    const pre=await call('info',null,preflight);
    assert.equal(pre.status,204);
    assert.equal(pre.headers['access-control-allow-origin'],origin);
    assert.equal(pre.headers['access-control-allow-private-network'],'true');
    assert.equal(pre.headers['access-control-allow-credentials'],undefined);
    assert.deepEqual((await call('sessions',{})).data,{chainId:99901,sessions:[],unavailable:[]});
    assert.equal((await call('sessions',body)).status,400);
    assert.equal((await call('sessions',{},{headers:{Authorization:'Bearer nope'}})).status,401);
    assert.deepEqual(await fs.readdir(stateRoot),[]);
    const info=await call('info',body);
    const released=loadPrivateMarkets().markets.get(body.stock);
    assert.equal(info.status,released?200:400);
    if(released) {
        assert.equal(info.data.chainId,99901);
        assert.equal(info.data.market,released.market);
    }
    assert.equal((await call('info',{stock:'UNRELEASED'})).status,400);
    assert.deepEqual((await call('sessions',{})).data.sessions,[]);
    const other=await startAgentBridge({port:0,stateRoot});
    t.after(()=>other.close());
    assert.notEqual(other.token,bridge.token);
    assert.equal((await client(other)('info',body,{headers:{Authorization:'Bearer '+bridge.token}})).status,401);
});

test('paired bridge keeps scoped durable history and reconciles lost admission ACK without resubmitting',{timeout:60000},async t=>{
    const f=await setupPrivateVenue(t);
    const service=await f.start(true);
    const local=path.join(f.tmp,'private-markets.json'),stateRoot=path.join(f.tmp,'user');
    const venue={...f.manifest,operatorUrl:service.url};
    await fs.writeFile(local,JSON.stringify({chainId:31337,markets:{TSLA:venue,AAPL:venue}}));
    const options={port:0,local,rpc:f.rpcUrl,stateRoot};
    const bridge=await startAgentBridge(options);
    t.after(()=>bridge.close());
    const call=client(bridge);
    assert.equal((await call('info',{stock:'NVDA'})).status,400);
    const info=(await call('info',{stock:'TSLA'})).data;
    const scope={stock:info.stock,agent:info.agent,market:info.market,owner:f.owner};
    assert.equal((await call('bind',{...scope,version:'1'})).status,400);
    await f.fundGrant({agent:scope.agent});
    assert.deepEqual((await call('bind',{...scope,version:'1'})).data,{...info,owner:f.owner,version:'1'});
    assert.deepEqual((await call('sessions',{})).data,{chainId:31337,unavailable:[],sessions:[{...info,owner:f.owner,version:'1'}]});
    const order={...scope,version:'1',requestId:'browser-1',side:'buy',lots:'1',limitPriceMicros:'1000000'};
    const notSent=await call('order',{...order,side:'sell'});
    assert.equal(notSent.data.code,'NOT_SUBMITTED');
    assert.deepEqual((await call('history',scope)).data.orders,[]);
    const [one,duplicate]=await Promise.all([call('order',order),call('order',order)]);
    assert.equal(one.status,200,one.data.error);
    assert.deepEqual(one.data,duplicate.data);
    assert.equal(one.data.decision,'accepted');
    assert.equal(one.data.admissionReceipt.body.orderDigest,one.data.orderDigest);
    assert.ok(one.data.admissionReceipt.signature);
    assert.equal(one.data.settlement,null);
    assert.ok(!Object.hasOwn(one.data,'signature'));
    const collision=await call('order',{...order,lots:'2'});
    assert.equal(collision.status,400);
    assert.equal(collision.data.code,undefined);
    const second=await call('order',{...order,requestId:'browser-2'});
    assert.equal(second.status,200,second.data.error);
    const page=(await call('history',{...scope,limit:1})).data;
    assert.deepEqual(page.orders.map(o=>o.requestId),['browser-2']);
    const older=(await call('history',{...scope,limit:1,cursor:page.nextCursor})).data;
    assert.deepEqual(older.orders.map(o=>o.requestId),['browser-1']);
    assert.equal(older.nextCursor,null);
    assert.equal((await call('history',{...scope,owner:f.seller})).status,400);
    assert.equal((await call('history',{...scope,market:f.seller})).status,400);
    const aapl=(await call('info',{stock:'AAPL'})).data;
    assert.notEqual(aapl.agent,scope.agent);
    assert.equal(aapl.owner,null);
    assert.equal((await call('history',{...scope,stock:'AAPL'})).status,400);
    const db=new DatabaseSync(path.join(stateRoot,'tsla','private-session.sqlite'));
    t.after(()=>db.close());
    db.prepare('UPDATE signed_orders SET receipt=NULL WHERE id=?').run(order.requestId);
    const lost=(await call('order',order)).data;
    assert.equal(lost.decision,null);
    assert.equal(lost.admissionReceipt,null);
    assert.equal(lost.orderDigest,one.data.orderDigest);
    // The SDK's explicit CLI recovery can retransmit, but this browser path must only query status.
    let recovered;
    for(let i=0;i<25;i++) {
        const response=await call('status',{...scope,requestId:order.requestId});
        assert.equal(response.status,200,response.data.error);
        recovered=response.data;
        if(recovered.settlement?.state==='included') break;
        await delay(120);
    }
    assert.equal(recovered.settlement?.outcome,'unfilled');
    assert.equal(recovered.settlement.txHash,recovered.txHash);
    assert.equal(recovered.decision,null);
    const saved=db.prepare('SELECT * FROM signed_orders WHERE id=?').get(order.requestId);
    assert.equal(saved.receipt,null);
    const attestation=JSON.parse(db.prepare('SELECT attestation FROM status_observations WHERE digest=?').get(saved.digest).attestation);
    const lookup={status:attestation,certificate:venue.certificate,order:JSON.parse(saved.order_json),signature:saved.signature,
        chainId:31337,market:f.market,runtimeHash:venue.runtimeHash,rpc:f.rpcUrl,txHash:recovered.txHash};
    await assert.rejects(inspectPrivateSettlement({...lookup,txHash:'0x'+'1'.repeat(64)}),/does not match/);
    await assert.rejects(inspectPrivateSettlement({...lookup,status:{...attestation,body:{...attestation.body,state:'forged'}}}),/evidence/);
    await f.write('setMandate',[scope.agent,true,f.now+1600,10000000,30000000],f.owner);
    assert.equal((await call('bind',{...scope,version:'2'})).data.version,'2');
    assert.equal((await call('order',order)).status,400);
    const restarted=await startAgentBridge(options);
    t.after(()=>restarted.close());
    const history=(await client(restarted)('history',scope)).data;
    assert.deepEqual(history.orders.map(o=>o.version),['1','1']);
    assert.deepEqual(history.orders.find(o=>o.requestId===order.requestId),recovered);
    const browser=historyBrowser(t,f,restarted);
    const read=wallet=>readPersonalHistory({wallet,chainId:31337,markets:new Map([['TSLA',venue]])});
    const merged=await read(f.owner);
    assert.deepEqual(merged.orders.map(o=>o.requestId).sort(),['browser-1','browser-2'],merged.notice);
    assert.ok(merged.orders.every(o=>o.status==='Unfilled' && o.filled==='0' && o.limitPriceMicros==='1000000'));
    assert.deepEqual((await read(f.accounts[3])).orders,[]);
    browser.mode.offline=true;
    const offline=await read(f.owner);
    assert.deepEqual(offline.orders.map(o=>o.orderDigest).sort(),merged.orders.map(o=>o.orderDigest).sort());
    assert.match(offline.notice,/agent history is unavailable/);
});

test('hub bridge and signer isolate two stocks on the same contract',async t=>{
    const f=await setupPrivateVenue(t,{hub:true,sibling:true});
    const local=path.join(f.tmp,'stocks.json'),stateRoot=path.join(f.tmp,'signers');
    const venue={...f.manifest,operatorUrl:'https://127.0.0.1:19443'};
    const sibling={...venue,marketId:f.otherStock,base:f.otherStock};
    const save=markets=>fs.writeFile(local,JSON.stringify({chainId:31337,markets}));
    await save({TSLA:venue,GOOGL:sibling});
    const bridge=await startAgentBridge({port:0,local,rpc:f.rpcUrl,stateRoot});
    t.after(()=>bridge.close());
    const call=client(bridge);
    const primary=(await call('info',{stock:'TSLA'})).data;
    const other=(await call('info',{stock:'GOOGL'})).data;
    assert.equal(primary.market,other.market);
    assert.equal(primary.marketId,f.marketId);
    assert.equal(other.marketId,f.otherStock);
    assert.notEqual(primary.agent,other.agent);
    const {stock,market,marketId,agent}=primary;
    const scope={stock,market,marketId,agent,owner:f.owner};
    await f.fundGrant({agent});
    for(const bad of [undefined,f.otherStock]){
        const rejected=await call('bind',{...scope,marketId:bad,version:'1'});
        assert.equal(rejected.status,400);
    }
    const bound=await call('bind',{...scope,version:'1'});
    assert.equal(bound.status,200,bound.data.error);
    assert.equal(bound.data.marketId,f.marketId);
    const strategy={...scope,version:'1',id:randomUUID(),side:'buy',lots:'1',limitPriceMicros:'1000000',
        startAt:String(Math.floor(Date.now()/1000)+120),days:'1'};
    assert.equal((await call('strategy-start',strategy)).data.id,strategy.id);
    assert.equal((await call('strategies',scope)).data.strategies.length,1);
    assert.equal((await call('strategy-pause',{...scope,id:strategy.id,version:'1'})).status,200);
    assert.equal((await call('strategy-resume',{...scope,id:strategy.id,version:'1'})).status,200);
    assert.equal((await call('strategies',{...scope,marketId:other.marketId})).status,400);
    // The CLI also isolates explicitly shared --state-dir paths if a symbol is reassigned.
    const args={local,rpc:f.rpcUrl,stock,'state-dir':path.join(f.tmp,'one-dir')};
    const first=await runPrivateAgent('init',args);
    await save({TSLA:sibling,GOOGL:sibling});
    const second=await runPrivateAgent('init',args);
    assert.notEqual(first.agent,second.agent);
    assert.notEqual(first.stateDir,second.stateDir);
    await save({TSLA:venue,GOOGL:sibling});
    assert.deepEqual(await runPrivateAgent('init',args),first);
    await save({TSLA:{...venue,marketId:other.marketId}});
    await assert.rejects(runPrivateAgent('init',args),/stock market ID/);
});
