import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {DatabaseSync} from 'node:sqlite';
import fs from 'node:fs/promises';
import path from 'node:path';
import {dailySchema,listStrategies,modifyStrategy,tickStrategy} from './daily_strategy.mjs';
import {startAgentBridge} from './agent_bridge.mjs';
import {setupPrivateVenue} from './admission_fixture.mjs';

const day=86400,origin='http://127.0.0.1:49273';
function spec(startAt,days=3) {
    return {id:randomUUID(),version:'1',side:'buy',lots:'1',limitPriceMicros:'1000000',startAt:String(startAt),days:String(days)};
}

test('daily UTC slots skip downtime and pauses, keep the original term and reconcile a journal before applying grace',async t=>{
    const epoch=1800000000;
    t.mock.timers.enable({apis:['Date'],now:epoch*1000});
    const clock=seconds=>t.mock.timers.setTime((epoch+seconds)*1000);
    const db=new DatabaseSync(':memory:');
    t.after(()=>db.close());
    db.exec('CREATE TABLE signed_orders(id TEXT PRIMARY KEY);'+dailySchema);
    const binding={version:'1'},plan=spec(epoch,5);
    const change=(command,args=plan)=>modifyStrategy(db,command,args,binding,async()=>{});
    const signed=[];
    const tick=()=>tickStrategy(db,binding,async (slot,beforeSign)=>{
        beforeSign();signed.push(slot.requestId);
        db.prepare('INSERT INTO signed_orders VALUES(?)').run(slot.requestId);
    });
    const snapshot=()=>listStrategies(db,row=>({requestId:row.id})).strategies[0];
    await change('strategy-start');
    // Process was offline for two slots. The current slot is still within its grace period.
    clock(2*day+300);
    await tick();await tick();
    assert.equal(signed.length,1);
    assert.deepEqual(snapshot().runs.map(r=>[r.slot,r.state]),[[1,'skipped'],[2,'skipped'],[3,'submitted']]);
    await change('strategy-pause');
    clock(3*day+1);
    await change('strategy-resume');
    assert.equal(snapshot().nextAt,String(epoch+4*day));
    // Model a crash after the signed order was journaled and before slot completion.
    const lastId='folio-daily-'+plan.id+'-5';
    db.prepare('INSERT INTO signed_orders VALUES(?)').run(lastId);
    clock(5*day);
    await tick();
    assert.equal(signed.length,1);
    const done=snapshot();
    assert.equal(done.state,'completed');
    assert.equal(done.nextAt,null);
    assert.deepEqual(done.runs.slice(-2).map(r=>[r.slot,r.state]),[[4,'skipped'],[5,'submitted']]);
    await change('strategy-start');
    assert.equal(snapshot().state,'completed');
    assert.equal((await change('strategy-pause')).id,plan.id);
    await assert.rejects(change('strategy-resume'),/ended/);
    await assert.rejects(change('strategy-start',{...plan,lots:'2'}),/different instruction/);
    await assert.rejects(change('strategy-start',{...plan,id:randomUUID()}),/future/);
});

test('loopback bridge executes unattended, preserves uncertain signatures across restart, and stops on revocation',{timeout:60000},async t=>{
    const f=await setupPrivateVenue(t),service=await f.start(true);
    const local=path.join(f.tmp,'schedule-config.json'),stateRoot=path.join(f.tmp,'users');
    const venue={...f.manifest,operatorUrl:service.url};
    await fs.writeFile(local,JSON.stringify({chainId:31337,markets:{NVDA:venue,AAPL:venue}}));
    const options={port:0,local,rpc:f.rpcUrl,stateRoot};
    const bridges=new Set();
    const open=async()=>{const b=await startAgentBridge(options);bridges.add(b);return b;};
    const close=async b=>{if(bridges.delete(b)) await b.close();};
    t.after(async()=>{for(const b of bridges) await close(b);});
    const post=async(b,route,data,token=b.token)=>{
        const res=await fetch(b.url+'/v1/'+route,{method:'POST',headers:{origin,authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify(data)});
        return {status:res.status,body:await res.json()};
    };
    let bridge=await open();
    const info=(await post(bridge,'info',{stock:'NVDA'})).body;
    const scope={stock:'NVDA',market:f.market,owner:f.owner,agent:info.agent};
    const v1={...scope,version:'1'};
    await f.fundGrant({agent:info.agent,expiry:f.now+7*day});
    assert.equal((await post(bridge,'bind',v1)).status,200);
    const aapl=(await post(bridge,'info',{stock:'AAPL'})).body;
    const risk=await f.deploy('FolioRiskAccount','FolioRiskAccount.sol',[f.owner,f.market,f.manifest.runtimeHash,
        [aapl.agent,5000000,10000000,20000000,1000,f.now+7*day]]);
    const riskScope={...v1,stock:'AAPL',agent:aapl.agent,owner:risk.address};
    assert.equal((await post(bridge,'bind',riskScope)).status,200);
    for(const side of ['buy','sell']) {
        const impossible={...riskScope,...spec(f.now+90),side,lots:'6'};
        assert.equal((await post(bridge,'strategy-start',impossible)).body.code,'STRATEGY_NOT_CREATED');
    }
    assert.equal((await post(bridge,'strategies',scope,'bad-token')).status,401);
    for(const wrong of [{owner:f.seller},{market:f.seller},{agent:f.seller},{stock:'AAPL'}]) {
        assert.equal((await post(bridge,'strategies',{...scope,...wrong})).status,400);
        assert.equal((await post(bridge,'strategy-start',{...scope,...spec(f.now+60),...wrong})).status,400);
    }
    const plan={...scope,...spec(Math.floor(Date.now()/1000)+90)};
    for(const invalid of [{days:'0'},{days:'366'},{lots:'0'},{limitPriceMicros:'-1'},{days:'10'},{side:'sell'},{version:'2'}]) {
        const fail=await post(bridge,'strategy-start',{...plan,...invalid});
        assert.equal(fail.body.code,'STRATEGY_NOT_CREATED',fail.body.error);
    }
    const other=await open();
    const [a,b]=await Promise.all([post(bridge,'strategy-start',plan),post(other,'strategy-start',plan)]);
    assert.equal(a.status,200,a.body.error);assert.equal(b.status,200,b.body.error);
    const control={...v1,id:plan.id};
    const list=async(b=bridge)=>(await post(b,'strategies',scope)).body.strategies;
    assert.equal((await list()).length,1);
    assert.equal((await post(bridge,'strategy-pause',control)).status,200);
    assert.equal((await list())[0].state,'paused');
    assert.equal((await post(bridge,'strategy-resume',{...control,version:'2'})).status,400);
    assert.equal((await post(bridge,'strategy-resume',control)).status,200);
    await close(bridge);await close(other);

    const db=new DatabaseSync(path.join(stateRoot,'nvda','private-session.sqlite'));
    t.after(()=>db.close());
    // Move the disposable fixture's slots due while all bridges are down. No browser sends
    // requests while two fresh bridge workers race to execute the persisted first slot.
    const due=slot=>db.prepare('UPDATE daily_slots SET scheduledAt=? WHERE strategy=? AND slot=?')
        .run(Math.floor(Date.now()/1000)-2,plan.id,slot);
    const slot=n=>db.prepare('SELECT * FROM daily_slots WHERE strategy=? AND slot=?').get(plan.id,n);
    const waitState=async(n,target)=>{
        for(let i=0;i<100 && slot(n).state!==target;i++) await delay(50);
        assert.equal(slot(n).state,target,slot(n).reason);
    };
    due(1);
    const [worker,peer]=await Promise.all([open(),open()]);bridge=worker;
    await waitState(1,'submitted');
    let run=(await list())[0].runs[0];
    assert.equal(run.order.decision,'accepted');
    assert.equal(run.order.requestId,run.requestId);
    assert.equal(run.order.admissionReceipt.body.orderDigest,run.order.orderDigest);
    const firstDigest=run.order.orderDigest;
    const manual={...v1,requestId:run.requestId,side:plan.side,lots:plan.lots,limitPriceMicros:plan.limitPriceMicros};
    assert.equal((await post(worker,'order',manual)).status,400);
    await close(worker);await close(peer);
    db.prepare('UPDATE signed_orders SET receipt=NULL WHERE id=?').run(run.requestId);
    db.prepare("UPDATE daily_slots SET state='pending',scheduledAt=? WHERE requestId=?").run(f.now-day,run.requestId);
    bridge=await open();
    await waitState(1,'submitted');
    run=(await list())[0].runs[0];
    assert.equal(run.order.orderDigest,firstDigest);
    assert.equal(run.order.decision,null);
    const observed=await post(bridge,'status',{...scope,requestId:run.requestId});
    assert.equal(observed.status,200,observed.body.error);
    assert.equal(observed.body.orderDigest,firstDigest);
    const paused={...plan,id:randomUUID()},pausedControl={...control,id:paused.id};
    const future={...plan,id:randomUUID()};
    assert.equal((await post(bridge,'strategy-start',paused)).status,200);
    assert.equal((await post(bridge,'strategy-pause',pausedControl)).status,200);
    assert.equal((await post(bridge,'strategy-start',future)).status,200);
    await close(bridge);
    await f.write('revokeMandate',[info.agent],f.owner);
    due(2);
    bridge=await open();
    await waitState(2,'failed');
    assert.match(slot(2).reason,/revoked/);
    assert.equal((await list()).find(p=>p.id===plan.id).state,'stopped');
    assert.equal((await post(bridge,'strategy-resume',pausedControl)).status,400);
    assert.equal((await list()).find(p=>p.id===paused.id).state,'stopped');
    assert.equal((await post(bridge,'strategy-start',plan)).status,200);
    await f.write('setMandate',[info.agent,true,f.now+8*day,10000000,30000000],f.owner);
    assert.equal((await post(bridge,'bind',{...scope,version:'3'})).status,200);
    assert.equal((await post(bridge,'strategy-pause',control)).status,200);
    assert.equal((await post(bridge,'strategy-resume',control)).status,400);
    assert.equal((await post(bridge,'strategy-start',plan)).status,200);
    due(3);
    await close(bridge);
    bridge=await open();
    assert.ok((await list()).every(p=>p.state==='stopped'));
    assert.equal(db.prepare('SELECT count(*) AS n FROM signed_orders').get().n,1);
    assert.equal(await f.rpc('eth_getTransactionCount',[info.agent,'latest']),'0x0');
});
