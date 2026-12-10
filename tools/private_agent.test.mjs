import {historyBrowser} from './personal_history_fixture.mjs';
import {startAgentBridge} from './agent_bridge.mjs';
import {savedAccountKey} from '../app/private-risk.js';
// Exercise the actual TLS operator, SQLite signer, market and owner grants on an isolated Anvil.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {createServer} from 'node:http';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as delay} from 'node:timers/promises';
import {Interface,verifyTypedData,TypedDataEncoder} from '../app/vendor/ethers-6.17.0.js';
import {runPrivateAgent,privateOrderTypes} from './private_agent.mjs';
import {setupPrivateVenue,waitForFixtureReceipt} from './admission_fixture.mjs';

test('private SDK signs idempotent decisions, pins operator and keeps order fields off public RPC',{timeout:60000},async t=>{
    const f=await setupPrivateVenue(t);
    const service=await f.start(true);
    const options={...f.manifest,operator:f.operator,operatorUrl:service.url,certificate:Buffer.from(f.certificate).toString()};
    const local=path.join(f.tmp,'private-markets.json'), state=path.join(f.tmp,'private-sdk');
    await fs.writeFile(local,JSON.stringify({chainId:31337,markets:{NVDA:options}}));
    // Observe only the SDK's public RPC route. The TLS operator uses its own connection.
    const methods=[];
    const listener=createServer(async(req,res)=>{
        let text='';
        for await (const chunk of req) text+=chunk;
        const query=JSON.parse(text);
        methods.push({...query,observedAt:Date.now()});
        try { res.end(JSON.stringify({id:query.id,jsonrpc:'2.0',result:await f.rpc(query.method,query.params)})); }
        catch (e) {res.end(JSON.stringify({id:query.id,jsonrpc:'2.0',error:{code:-32000,message:e.message}}));}
    });
    await new Promise(r=>listener.listen(0,'127.0.0.1',r));
    t.after(()=>new Promise(r=>listener.close(r)));
    const rpc='http://127.0.0.1:'+listener.address().port;
    const run=(c,opts={})=>runPrivateAgent(c,{local,rpc,'state-dir':state,...opts});
    const {agent}=await run('init');
    assert.equal((await run('init')).agent,agent);
    const grant={owner:f.owner,agent,buy:true,perOrder:10000000n,total:30000000n};
    await f.fundGrant(grant);
    const bound=await run('bind',{owner:f.owner,version:'1'});
    assert.equal(bound.agent,agent);
    assert.equal(bound.limits.risk,false);
    const impostor=path.join(f.tmp,'wrong-operator.json');
    await fs.writeFile(impostor,JSON.stringify({chainId:31337,markets:{NVDA:{...options,operator:f.owner}}}));
    await assert.rejects(run('bind',{owner:f.owner,version:'1',local:impostor}),/settlement operator differs/);
    const first={'request-id':'sdk-1',lots:'1',side:'buy','limit-price-micros':'1000000'};
    assert.equal((await run('order',first)).status,'checked');
    await assert.rejects(run('order',{...first,side:'sell',submit:true}),/scope/);
    const initial=await run('order',{...first,submit:true});
    assert.equal(initial.decision,'accepted');
    const duplicated=await run('order',{...first,submit:true});
    assert.deepEqual(duplicated,initial);
    const status=await run('status',first);
    assert.equal(status.orderDigest,initial.orderDigest);
    assert.equal(status.receipt.signature,initial.receipt.signature);
    await assert.rejects(run('order',{...first,lots:'2',submit:true}),/another instruction/);
    const second=await run('order',{...first,'request-id':'sdk-2','limit-price-micros':'1000001',submit:true});
    assert.equal(second.decision,'accepted');
    assert.notEqual(initial.orderDigest,second.orderDigest);
    const dbPath=path.join(state,'private-session.sqlite');
    assert.equal((await fs.stat(dbPath)).mode & 0o777,0o600);
    const db=new DatabaseSync(dbPath);
    let rows;
    try {
        rows=db.prepare('SELECT * FROM signed_orders ORDER BY id').all();
        // Model the crash boundary after the operator persisted admission, before local ack.
        db.prepare('UPDATE signed_orders SET receipt=NULL WHERE id=?').run(first['request-id']);
    } finally { db.close(); }
    assert.equal(rows.length,2);
    assert.notEqual(rows[0].nonce,rows[1].nonce);
    const domain={name:'Folio Private Market',version:'1',chainId:31337,verifyingContract:f.market};
    for(const row of rows) {
        const order=JSON.parse(row.order_json);
        assert.equal(verifyTypedData(domain,privateOrderTypes,order,row.signature),agent);
        assert.equal(TypedDataEncoder.hash(domain,privateOrderTypes,order),row.digest);
    }
    assert.deepEqual(await run('order',{...first,submit:true}),initial);
    let confirmed;
    for(let tries=0;tries<30;tries++) {
        confirmed=await run('status',first);
        if(confirmed.settlement?.state==='included') break;
        await delay(150);
    }
    assert.equal(confirmed.settlement?.state,'included');
    assert.equal(confirmed.settlement.outcome,'unfilled');
    assert.equal(confirmed.settlement.filled,'0');
    await f.write('revokeMandate',[agent],f.owner);
    await assert.rejects(run('order',{...first,'request-id':'after-revoke',submit:true}),/revoked/);
    assert.equal(await f.rpc('eth_getTransactionCount',[agent,'latest']),'0x0');
    const allowed=new Interface(['function base()','function quote()','function operator()','function mandateOf(address,address)',
        'function riskAccount(address)','function balanceOf(address)']);
    for(const q of methods) {
        if(['eth_getTransactionReceipt','eth_getTransactionByHash'].includes(q.method)) {
            assert.deepEqual(q.params,[confirmed.settlement.txHash]);
            assert.ok(q.observedAt>=initial.receipt.body.closesAt,'Published transaction lookups are post-cutoff.');
            continue;
        }
        assert.ok(['eth_getBlockByNumber','eth_call','eth_chainId','eth_getCode'].includes(q.method));
        if(q.method==='eth_call') assert.ok(allowed.getFunction(q.params[0].data.slice(0,10)),'Pre-close reads contain only public metadata.');
    }
});

for(const hub of [false,true]) test('private risk account and direct owner receive opposite fills on '+(hub?'stock hub':'single venue'),{timeout:60000},async t=>{
    const f=await setupPrivateVenue(t,{hub,sibling:hub});
    const service=await f.start(true);
    const local=path.join(f.tmp,'private-pair.json');
    await fs.writeFile(local,JSON.stringify({chainId:31337,markets:{NVDA:{...f.manifest,operatorUrl:service.url}}}));
    const run=(side,command,opts={})=>runPrivateAgent(command,{local,rpc:f.rpcUrl,'state-dir':path.join(f.tmp,side,'nvda'),...opts});
    const [{agent:bidder},{agent:asker}]=await Promise.all([run('bid','init'),run('ask','init')]);
    const contract=hub?'FolioStockRiskAccount':'FolioRiskAccount';
    const risk=await f.deploy(contract,contract+'.sol',[f.owner,f.market,...(hub?[f.marketId]:[]),f.manifest.runtimeHash,
        [bidder,110000000,170000000,200000000,1000,f.now+1200]]);
    const cash=new Interface(['function faucet(uint256)','function approve(address,uint256)']);
    for(const [method,args] of [['faucet',[160000000]],['approve',[risk.address,160000000]]]) {
        const hash=await f.rpc('eth_sendTransaction',[{from:f.owner,to:f.manifest.quote,gas:'0x100000',data:cash.encodeFunctionData(method,args)}]);
        assert.equal((await waitForFixtureReceipt(f.rpc,hash)).status,'0x1');
    }
    await risk.write('deposit',[false,160000000]);
    await f.fundGrant({owner:f.seller,agent:asker,buy:false});
    const [bidBinding]=await Promise.all([run('bid','bind',{owner:risk.address,version:'1'}),run('ask','bind',{owner:f.seller,version:'1'})]);
    assert.equal(bidBinding.limits.risk,true);
    const bid={'request-id':'risk-bid',side:'buy',lots:'1','limit-price-micros':'101000000',submit:true};
    const ask={'request-id':'direct-ask',side:'sell',lots:'1','limit-price-micros':'100000000',submit:true};
    await assert.rejects(run('bid','order',{...bid,lots:'2'}),/risk policy budget/);
    const [acceptedBid,acceptedAsk]=await Promise.all([run('bid','order',bid),run('ask','order',ask)]);
    assert.equal(acceptedBid.decision,'accepted');
    assert.equal(acceptedAsk.decision,'accepted');
    assert.equal(acceptedBid.batchId,acceptedAsk.batchId);
    let result;
    for(let i=0;i<40;i++) {
        result=await run('bid','status',bid);
        if(result.settlement?.state==='included') break;
        await delay(150);
    }
    assert.equal(result.settlement?.outcome,'filled');
    assert.equal(result.settlement.price,'100000000');
    assert.equal((await run('ask','status',ask)).settlement.outcome,'filled');
    const used=await f.rpc('eth_call',[{to:risk.address,data:risk.abi.encodeFunctionData('lifetimeUsed')},'latest']);
    assert.equal(BigInt(used),101000000n);
    await risk.write('revoke',[]);
    await assert.rejects(run('bid','order',{...bid,'request-id':'risk-after-revoke'}),/policy changed/);
    const bridge=await startAgentBridge({port:0,local,rpc:f.rpcUrl,stateRoot:path.join(f.tmp,'bid')});
    t.after(()=>bridge.close());
    const browser=historyBrowser(t,f,bridge);
    browser.session.clear();
    const ownerKey=savedAccountKey(31337,f.manifest,f.owner);
    browser.storage.set(ownerKey,risk.address); // Existing desks saved exactly this key before the history view existed.
    const [ownerView,sellerView]=await Promise.all([browser.read(f.owner),browser.read(f.seller)]);
    assert.equal(ownerView.orders.length,1,ownerView.notice);
    const owned=ownerView.orders[0];
    assert.deepEqual([owned.side,owned.lots,owned.filled,owned.fillPriceMicros,owned.limitPriceMicros,owned.status],
        ['buy','1','1','100000000','101000000','Filled']);
    assert.equal(owned.settlementHash,result.settlement.txHash);
    assert.equal(owned.owner,risk.address);
    assert.ok(owned.block>0 && owned.timestamp>0);
    assert.deepEqual(sellerView.orders.map(o=>[o.side,o.owner,o.limitPriceMicros]),[['sell',f.seller,'100000000']]);
    browser.storage.set(savedAccountKey(31337,f.manifest,f.accounts[2]),risk.address);
    const wrong=await browser.read(f.accounts[2]);
    assert.deepEqual(wrong.orders,[]);
    assert.match(wrong.notice,/could not be verified/);
    await assert.rejects(browser.read(f.owner,AbortSignal.abort()),{name:'AbortError'});
    browser.session.set('newleaf-ely:bridge:31337',bridge.pairingCode);
    browser.mode.oldAgent=true;
    const old=await browser.read(f.owner);
    assert.deepEqual(old.orders.map(o=>o.requestId),['risk-bid'],old.notice);
    assert.match(old.notice,/agent version/);
});
