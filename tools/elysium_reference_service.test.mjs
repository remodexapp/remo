import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {Interface, Transaction, Wallet, keccak256} from '../app/vendor/ethers-6.17.0.js';
import {quoteAddress} from '../app/chain-config.js';
import {createReferenceService,openReferenceJournal,requireReferenceApproval} from './elysium_reference_service.mjs';
import {referenceRelayAbi as relay} from './elysium_reference_keeper.mjs';

const wallet=new Wallet('0x'+'42'.repeat(32));
const address=n=>'0x'+n.toString(16).padStart(40,'0');
const hash=n=>'0x'+n.toString(16).padStart(64,'0');
const code='0x6001600055', codeHash=keccak256(code);
const releaseHash='e'.repeat(64);
const script=fileURLToPath(new URL('./elysium_reference_service.mjs',import.meta.url));
const receiver=new Interface([
    'function observation(address) view returns(uint64,uint64,uint64,uint64)',
    'function maxDeliveryDelay() view returns(uint32)'
]);

async function fixture(t,overrides={},selected=[0,1],demand) {
    const directory=await fs.mkdtemp(path.join(os.tmpdir(),'newleaf-ely-price-test-'));
    const release={format:'newleaf-ely-reference-release-v1',status:'verified',sourceChainId:999,targetChainId:99901,
        payer:wallet.address,relay:address(1),inbox:address(2),receiver:address(3),quote:quoteAddress,stocks:[address(4),address(5)],
        relayRuntimeHash:codeHash,inboxRuntimeHash:codeHash,receiverRuntimeHash:codeHash,
        maxDeliveryDelay:600,refreshAfter:180,maxTransactionWei:'50',maxDailyWei:'100',...overrides};
    let journal;
    t.after(async()=>{journal?.close();await fs.rm(directory,{recursive:true,force:true});});
    const state={now:1_800_000_000_000,parentHead:100,childHead:500,nonce:0,pending:0,reads:0,
        observations:new Map(),receipts:new Map(),blocks:new Map(),sent:[],known:new Set(),failedSend:false};
    const latest=(chain)=>({number:state[chain+'Head'],timestamp:Math.floor(state.now/1000),hash:hash(state[chain+'Head'])});
    const source={getNetwork:async()=>({chainId:999n}),getBlock:async tag=>tag==='latest'||tag===state.parentHead?latest('parent'):state.blocks.get(tag),
        getCode:async()=>code,getTransactionReceipt:async item=>state.receipts.get(item),
        getTransactionCount:async(account,tag)=>tag==='pending'?state.pending:state.nonce,
        getTransaction:async item=>state.known.has(item)?{hash:item}:null,estimateGas:async()=>10n,
        getFeeData:async()=>({maxFeePerGas:2n,maxPriorityFeePerGas:1n}),getBalance:async()=>10000n,
        broadcastTransaction:async raw=>{
            state.sent.push(raw);
            assert.equal(journal.current().raw,raw,'The transaction must already be committed before submission');
            assert.equal(journal.current().status,'parent-submitting');
            if(state.failedSend)throw Error('Transport lost the acknowledgement');
            return {hash:keccak256(raw)};
        }};
    const child={getNetwork:async()=>({chainId:99901n}),getBlock:async()=>latest('child'),getCode:async()=>code,
        call:async ({data,blockTag})=>{
            assert.equal(blockTag,state.childHead);
            if(data===receiver.encodeFunctionData('maxDeliveryDelay'))return receiver.encodeFunctionResult('maxDeliveryDelay',[600]);
            const [stock]=receiver.decodeFunctionData('observation',data);
            return receiver.encodeFunctionResult('observation',state.observations.get(stock)??[0n,0n,0n,0n]);
        }};
    const prepare=async({maxParentValue})=>{
        state.reads++;
        assert.ok(maxParentValue>0n);
        return {chainId:999,from:wallet.address,to:release.relay,receiver:release.receiver,value:10n,
            data:relay.encodeFunctionData('relaySelected',[selected,4n,3n,2n]),nextSequence:'1'};
    };
    async function restart() {
        journal?.close();
        journal=await openReferenceJournal(directory,{releaseHash,payer:wallet.address});
        return createReferenceService({source,child,release,wallet,journal,prepare,demand,clock:()=>state.now});
    }
    function mine(status=1,sequence=1n) {
        const record=journal.current(),number=state.parentHead+1;
        const block={number,timestamp:Math.floor(state.now/1000),hash:hash(number)};
        const log=relay.encodeEventLog('ReferenceTicket',[55n,sequence,BigInt(block.timestamp),BigInt(number),hash(42)]);
        state.blocks.set(number,block);
        state.parentHead=number+6;
        state.nonce=record.nonce+1;state.pending=state.nonce;
        state.receipts.set(record.hash,{hash:record.hash,blockHash:block.hash,blockNumber:number,from:wallet.address,
            to:release.relay,status,logs:status===1?[{...log,address:release.relay}]:[],gasUsed:4n,gasPrice:2n});
        return block;
    }
    function deliver(block,sequence=1n) {
        for(const index of selected)state.observations.set(release.stocks[index],[100n,BigInt(block.timestamp),sequence,BigInt(block.number)]);
    }
    return {directory,release,state,source,child,restart,mine,deliver,journal:()=>journal};
}

test('demand mode never pays while idle and recovers an in-flight update before returning idle',async t=>{
    let stocks=[];
    const f=await fixture(t,{},[0],async()=>stocks),service=await f.restart();
    assert.equal((await service.tick()).status,'idle-no-demand');
    f.state.now+=3600_000;
    assert.equal((await service.tick()).status,'idle-no-demand');
    assert.equal(f.state.reads,0);assert.equal(f.state.sent.length,0);
    stocks=[f.release.stocks[0]];
    assert.equal((await service.tick()).status,'parent-submitted');
    stocks=[];
    const block=f.mine();f.deliver(block);
    assert.equal((await service.tick()).status,'delivered');
    f.state.now+=3600_000;
    assert.equal((await service.tick()).status,'idle-no-demand');
    assert.equal(f.state.sent.length,1);
});

test('expired demand between preparation and signing never creates a paid journal entry',async t=>{
    let reads=0;
    const f=await fixture(t,{},[0],async()=>++reads===1?[address(4)]:[]),service=await f.restart();
    assert.equal((await service.tick()).status,'idle-no-demand');
    assert.equal(f.journal().current(),null);assert.equal(f.state.sent.length,0);
});

test('a demand-reader failure cannot block recovery of an already signed update',async t=>{
    let failed=false;
    const f=await fixture(t,{},[0],async()=>{if(failed)throw Error('Demand reader unavailable');return [address(4)];});
    const service=await f.restart();await service.tick();
    failed=true;const block=f.mine();f.deliver(block);
    assert.equal((await service.tick()).status,'delivered');
    await assert.rejects(service.tick(),/Demand reader unavailable/);
    assert.equal(f.state.sent.length,1);
});

test('lost acknowledgement and restart reuse the exact signed nonce and verify child delivery separately',async t=>{
    const f=await fixture(t);
    let service=await f.restart();
    f.state.failedSend=true;
    const lost=await service.tick();
    assert.equal(lost.status,'parent-submission-unknown');
    assert.equal(lost.reserveWei,'36');
    assert.equal(f.journal().spent(f.state.now),36n);
    const raw=f.state.sent[0];assert.equal(Transaction.from(raw).nonce,0);
    service=await f.restart();
    assert.equal((await service.tick()).status,'parent-inflight');
    assert.equal(f.state.sent.length,1);
    f.state.now+=61_000;f.state.failedSend=false;
    assert.equal((await service.tick()).status,'parent-submitted');
    assert.deepEqual(f.state.sent,[raw,raw]);
    const block=f.mine(1,2n); // Another relay call advanced the sequence after preparation.
    assert.equal((await service.tick()).status,'parent-confirmed-awaiting-delivery');
    assert.equal(f.state.reads,1);
    assert.equal(f.journal().spent(f.state.now),18n);
    assert.equal(f.journal().current().ticket.sequence,'2');
    f.deliver(block,1n);
    assert.equal((await service.tick()).status,'parent-confirmed-awaiting-delivery');
    f.deliver(block,2n);
    assert.equal((await service.tick()).status,'delivered');
    assert.equal(f.state.reads,1);
});

test('receiver and parent reorgs revoke terminal status and never pay a different nonce during uncertainty',async t=>{
    const f=await fixture(t),service=await f.restart();
    const submission=await service.tick();const block=f.mine();f.deliver(block);
    assert.equal((await service.tick()).status,'delivered');
    f.state.observations.clear();f.state.childHead++;
    assert.equal((await service.tick()).status,'parent-confirmed-awaiting-delivery');
    assert.equal(f.state.sent.length,1);
    f.state.blocks.set(block.number,{...block,hash:hash(9088)});
    f.state.nonce=0;f.state.pending=0;f.state.now+=61_000;
    const recovered=await service.tick();
    assert.equal(recovered.hash,submission.hash);
    assert.deepEqual(f.state.sent,[f.state.sent[0],f.state.sent[0]]);
    assert.equal(f.journal().spent(f.state.now),36n);
});

test('a partial update is recovered after restart against only its signed market indices',async t=>{
    const f=await fixture(t,{},[1]);
    let service=await f.restart();
    await service.tick();
    const block=f.mine();
    assert.equal((await service.tick()).status,'parent-confirmed-awaiting-delivery');
    service=await f.restart();
    f.deliver(block);
    assert.equal((await service.tick()).status,'delivered');
    assert.equal(f.state.observations.has(f.release.stocks[0]),false);
    assert.equal(f.state.sent.length,1);
});

test('empty, duplicate and unknown market indices cannot be journaled or submitted',async t=>{
    for(const invalid of [[],[0,0],[1,0],[2]]){
        const f=await fixture(t,{},invalid);
        const service=await f.restart();
        await assert.rejects(service.tick(),/Invalid market selection/);
        assert.equal(f.journal().current(),null);
        assert.equal(f.state.sent.length,0);
    }
});

test('delivery expiry releases a confirmed nonce while an expired unmined raw transaction stays unresolved',async t=>{
    const f=await fixture(t),service=await f.restart();
    await service.tick();f.mine();f.state.now+=601_000;
    assert.equal((await service.tick()).status,'delivery-expired');
    const next=await service.tick();
    assert.equal(next.nonce,1);
    assert.equal(next.status,'parent-submitted');
    f.state.known.add(next.hash);
    f.state.now+=601_000;
    assert.equal((await service.tick()).status,'expired-unresolved-parent');
    assert.equal(f.journal().current().status,'expired-unresolved-parent');
    assert.equal(f.state.sent.length,2);
    assert.equal(f.journal().spent(f.state.now),54n);
});

test('a canonical reverted parent receipt charges only gas and observes its retry cooldown',async t=>{
    const f=await fixture(t),service=await f.restart();
    await service.tick();f.mine(0);
    const reverted=await service.tick();
    assert.equal(reverted.status,'parent-reverted');
    assert.equal(reverted.chargedWei,'8');
    assert.equal(f.journal().spent(f.state.now),8n);
    assert.equal((await service.tick()).status,'parent-reverted');
    assert.equal(f.state.sent.length,1);
    f.state.now+=60_000;
    assert.equal((await service.tick()).nonce,1);
});

test('the retryable value and maximum parent gas both count toward single and rolling caps',async t=>{
    const low=await fixture(t,{maxTransactionWei:'35'}),lowService=await low.restart();
    assert.deepEqual(await lowService.tick(),{status:'transaction-budget-exceeded',requiredWei:'36'});
    assert.equal(low.state.sent.length,0);
    const f=await fixture(t,{maxTransactionWei:'36',maxDailyWei:'50'}),service=await f.restart();
    await service.tick();f.mine();f.state.now+=601_000;
    assert.equal((await service.tick()).status,'delivery-expired');
    assert.equal((await service.tick()).status,'transaction-budget-exceeded');
    assert.equal(f.state.sent.length,1);
    f.state.now+=86_400_000;
    assert.equal((await service.tick()).status,'parent-submitted');
    assert.equal(f.state.sent.length,2);
});

test('journal identity and RPC chain or runtime failures prevent signing and submission',async t=>{
    const f=await fixture(t),service=await f.restart();
    await assert.rejects(openReferenceJournal(f.directory,{releaseHash:'d'.repeat(64),payer:wallet.address}),/different release or signer/);
    f.child.getNetwork=async()=>({chainId:999n});
    await assert.rejects(service.tick(),/RPC network mismatch/);
    f.child.getNetwork=async()=>({chainId:99901n});f.child.getCode=async()=>'0x6003';
    await assert.rejects(service.tick(),/release code mismatch/);
    assert.equal(f.state.sent.length,0);
    assert.equal(f.journal().current(),null);
});

test('offline init prints the payer only and the CLI broadcast gate precedes signer or release input',async t=>{
    const f=await fixture(t);
    const result=spawnSync(process.execPath,[script,'--init','--state-dir',f.directory],{encoding:'utf8'});
    assert.equal(result.status,0,result.stderr);
    assert.match(result.stdout,/^0x[0-9a-fA-F]{40}\n$/);
    const keyFile=path.join(f.directory,'reference-payer.key');
    assert.equal((await fs.stat(keyFile)).mode&0o777,0o600);
    assert.equal(new Wallet((await fs.readFile(keyFile,'utf8')).trim()).address,result.stdout.trim());
    const empty=spawnSync(process.execPath,[script,'--status','--state-dir',f.directory],{encoding:'utf8'});
    assert.deepEqual(JSON.parse(empty.stdout),{status:'uninitialized'});
    const blocked=spawnSync(process.execPath,[script,'--once','--broadcast'],{encoding:'utf8'});
    assert.notEqual(blocked.status,0);
    assert.match(blocked.stderr,/Elysium reference broadcast requires an administrator-approved release SHA-256/);
});

test('the independent reference gate accepts only a protected approval for the exact release digest',async()=>{
    const approval=({digest=releaseHash,uid=0,mode=0o644}={})=>async filename=>{
        assert.equal(filename,'/etc/remo/enable-reference-service');
        return {stat:async()=>({isFile:()=>true,uid,mode,size:65}),
            readFile:async()=>digest+'\n',close:async()=>{}};
    };
    await requireReferenceApproval(releaseHash,approval());
    await assert.rejects(requireReferenceApproval(releaseHash,approval({digest:'d'.repeat(64)})),/administrator-approved/);
    await assert.rejects(requireReferenceApproval(releaseHash,approval({uid:1000})),/administrator-approved/);
    await assert.rejects(requireReferenceApproval(releaseHash,approval({mode:0o664})),/administrator-approved/);
});
