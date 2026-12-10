import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {venueDomain,venueInterface} from '../app/private-hub-scope.js';
import {jobName,readSealedJob,privateActionTx} from './private_sponsor.mjs';
import {setTimeout as delay} from 'node:timers/promises';
import {Wallet,Interface} from '../app/vendor/ethers-6.17.0.js';
import {getPrivateChallenge,submitPrivateOrder,verifyPrivateReceipt,getPrivateStatus,inspectPrivateSettlement} from './admission_private.mjs';
import {setupPrivateVenue,waitForFixtureReceipt} from './admission_fixture.mjs';

const orderTypes={Order:['address owner','address agent','bool buy','uint64 lots','uint64 limitPrice','uint64 version','uint64 nonce','uint64 expiry','bytes32 batchId'].map(s=>{const [type,name]=s.split(' ');return {type,name};})};
for (const hub of [false,true]) {
    test(`holder admission uses the wallet for direct and ${hub?'hub':'singleton'} risk-account orders`, {timeout:45000}, async t=>{
        const f=await setupPrivateVenue(t,{hub});
        const holderToken=await f.deploy('PrivateToken','FolioPrivateMarket.t.sol',[18]);
        const unit=10n**18n;
        await holderToken.write('faucet',[5_000_000n*unit],f.owner);
        await holderToken.write('faucet',[1_000_000n*unit],f.seller);
        const holderConfigPath=path.join(f.tmp,'holder-utility.json');
        await fs.writeFile(holderConfigPath,JSON.stringify({address:holderToken.address,chainId:31337}));

        const buyer=Wallet.createRandom(),seller=Wallet.createRandom();
        const riskContract=hub?'FolioStockRiskAccount':'FolioRiskAccount';
        const budget=20_000_000_000n;
        const risk=await f.deploy(riskContract,riskContract+'.sol',[f.owner,f.market,...(hub?[f.marketId]:[]),
            f.manifest.runtimeHash,[buyer.address,budget,budget,budget,1000,f.now+1200]]);
        const cash=new Interface(['function faucet(uint256)','function approve(address,uint256)']);
        for (const [method,args] of [['faucet',[budget]],['approve',[risk.address,budget]]]) {
            const tx=await f.rpc('eth_sendTransaction',[{from:f.owner,to:f.manifest.quote,gas:'0x100000',data:cash.encodeFunctionData(method,args)}]);
            assert.equal((await waitForFixtureReceipt(f.rpc,tx)).status,'0x1');
        }
        await risk.write('deposit',[false,budget]);
        await f.fundGrant({owner:f.seller,agent:seller.address,buy:false});

        const service=await f.start(true,{holderConfigPath});
        const opts={url:service.url,certificate:f.certificate,chainId:31337,market:f.market,...(hub?{marketId:f.marketId}:{})};
        const {body:{batchId}}=await getPrivateChallenge(opts);
        async function submit(batchId,owner,agent,buy,lots,nonce='1') {
            const order={owner,agent:agent.address,buy,lots,limitPrice:'100000000',version:'1',nonce,expiry:String(f.now+600),batchId};
            const signature=await agent.signTypedData(venueDomain(opts),orderTypes,order);
            return (await submitPrivateOrder({...opts,order,signature})).body;
        }
        const [riskOrder,directOrder]=await Promise.all([
            submit(batchId,risk.address,buyer,true,'101'),
            submit(batchId,f.seller,seller,false,'1')
        ]);
        assert.equal(riskOrder.decision,'accepted');
        assert.equal(riskOrder.holderTier,'core');
        assert.equal(riskOrder.holderBalance,String(5_000_000n*unit));
        assert.equal(directOrder.decision,'accepted');
        assert.equal(directOrder.holderTier,'mid');
        assert.equal(directOrder.holderBalance,String(1_000_000n*unit));
        for (const [order,fee] of [[riskOrder,'100000'],[directOrder,'300000']]) {
            let status;
            for (let i=0;i<60;i++) {
                status=(await getPrivateStatus({...opts,orderDigest:order.orderDigest})).body;
                if (status.state==='included') break;
                await delay(50);
            }
            assert.equal(status?.filled,'1');
            assert.equal(status.feeEstimateMicros,fee);
        }

        await holderToken.write('transfer',[f.accounts[2],5_000_000n*unit],f.owner);
        const next=(await getPrivateChallenge(opts)).body.batchId;
        const baseOrder=await submit(next,risk.address,buyer,true,'101','2');
        assert.equal(baseOrder.holderTier,'base');
        assert.equal(baseOrder.decision,'accepted','Base does not add a spend cap to the owner policy');
    });
}

test('all 32 batch slots are available to Base orders', {timeout:45000},async t=>{
    const f=await setupPrivateVenue(t);
    const agent=Wallet.createRandom();
    await f.fundGrant({agent:agent.address});
    const service=await f.start(false,{holderConfigPath:path.join(f.tmp,'unconfigured.json')});
    const opts={url:service.url,certificate:f.certificate,market:f.market,chainId:31337};
    const {body:window}=await getPrivateChallenge({...opts,upcoming:true});
    const requests=await Promise.all(Array.from({length:33},async (_,i)=>{
        const order={owner:f.owner,agent:agent.address,buy:true,lots:'1',limitPrice:'100000000',
            version:'1',nonce:String(i+1),expiry:String(f.now+600),batchId:window.batchId};
        return {order,signature:await agent.signTypedData(venueDomain(opts),orderTypes,order)};
    }));
    await delay(Math.max(0,window.opensAt-Date.now())+15);
    const results=await Promise.all(requests.map(request=>submitPrivateOrder({...opts,...request})));
    assert.equal(results.filter(({body})=>body.decision==='accepted' && body.holderTier==='base').length,32);
    assert.equal(results.filter(({body})=>body.reason==='BATCH_FULL').length,1);
});

test('private pinned batch, rejection, restart, delayed settlement, cancel and signed outcome', {timeout:90000},async t=>{
    const f=await setupPrivateVenue(t);
    const buyer=Wallet.createRandom(),seller=Wallet.createRandom();
    await f.fundGrant({agent:buyer.address});
    await f.fundGrant({owner:f.seller,agent:seller.address,buy:false});
    let service=await f.start(false);
    const opts=()=>({url:service.url,certificate:f.certificate,market:f.market,chainId:31337});
    async function intent(batchId,wallet,buy,changes={}) {
        const order={owner:buy?f.owner:f.seller,agent:wallet.address,buy,lots:buy?'2':'1',limitPrice:buy?'101000000':'99000000',version:'1',nonce:'1',expiry:String(f.now+600),batchId,...changes};
        const signature=await wallet.signTypedData({name:'Folio Private Market',version:'1',chainId:31337,verifyingContract:f.market},orderTypes,order);
        return {order,signature};
    }
    const ch=await getPrivateChallenge(opts()),{batchId}=ch.body;
    const bid=await intent(batchId,buyer,true),ask=await intent(batchId,seller,false);
    const submit=(i)=>submitPrivateOrder({...opts(),...i});
    const [bidProof,askProof]=await Promise.all([submit(bid),submit(ask)]);
    assert.equal(bidProof.body.decision,'accepted');
    assert.equal(askProof.body.decision,'accepted');
    assert.ok(bidProof.body.arrivedAt>=ch.body.opensAt && bidProof.body.arrivedAt<ch.body.closesAt);
    assert.equal(verifyPrivateReceipt({...opts(),...bid,receipt:bidProof}).orderDigest,bidProof.body.orderDigest);
    assert.throws(()=>verifyPrivateReceipt({...opts(),...bid,receipt:{...bidProof,body:{...bidProof.body,reason:'rejected'}}}),/evidence/);
    assert.throws(()=>verifyPrivateReceipt({...opts(),...ask,receipt:bidProof}),/does not match/);
    const conflict=await submit(await intent(batchId,buyer,true,{lots:'1'}));
    assert.equal(conflict.body.reason,'NONCE_CONFLICT');
    const rejected=await submit(await intent(batchId,buyer,true,{lots:'8',nonce:'2'}));
    assert.equal(rejected.body.decision,'rejected');
    assert.ok(['INSUFFICIENT_BALANCE','CAP_EXCEEDED'].includes(rejected.body.reason));
    await delay(Math.max(0,ch.body.closesAt-Date.now())+40);
    const late=await submit(await intent(batchId,buyer,true,{nonce:'4'}));
    assert.equal(late.body.reason,'WINDOW_CLOSED');
    assert.equal(f.requests.some(r=>r.method==='eth_sendRawTransaction'),false);
    const checkAbi=new Interface(['function checkOrder((address,address,bool,uint64,uint64,uint64,uint64,uint64,bytes32),bytes)']);
    const selector=checkAbi.getFunction('checkOrder').selector;
    assert.equal(f.requests.some(r=>JSON.stringify(r.params).includes(batchId.slice(2)) || JSON.stringify(r.params).includes(bid.signature.slice(2)) || (r.method==='eth_call' && r.params[0].data?.startsWith(selector))),false);
    await service.close();
    const db=await fs.readFile(path.join(f.stateDir,'private-batches.sqlite'));
    assert.equal(db.includes(Buffer.from(bid.signature.slice(2),'hex')),false);
    assert.equal(db.includes(Buffer.from(bid.signature)),false);
    service=await f.start(true);
    assert.deepEqual(await submit(bid),bidProof);
    assert.deepEqual(await submit(await intent(batchId,buyer,true,{lots:'8',nonce:'2'})),rejected);
    async function until(digest,state) {
        for (let i=0;i<60;i++) {const s=await getPrivateStatus({...opts(),orderDigest:digest});if (s.body.state===state) return s.body;await delay(60);}
        assert.fail('Timed out waiting for '+state);
    }
    const filled=await until(askProof.body.orderDigest,'included');
    assert.equal(filled.outcome,'filled');assert.equal(filled.price,'99000000');assert.equal(filled.batchOrders,2);
    const partial=await inspectPrivateSettlement({...opts(),...bid,receipt:bidProof,local:f.local,rpc:f.rpcUrl,txHash:filled.txHash});
    assert.equal(partial.outcome,'partially-filled');assert.equal(partial.filled,'1');assert.equal(partial.matchedLots,'1');
    const pending=await inspectPrivateSettlement({...opts(),...bid,receipt:bidProof,local:f.local,rpc:f.rpcUrl,txHash:'0x'+'11'.repeat(32)});
    assert.equal(pending.state,'unobserved');
    const sends=f.requests.filter(r=>r.method==='eth_sendRawTransaction');assert.equal(sends.length,1);assert.ok(sends[0].time>=ch.body.closesAt);
    await service.close();
    service=await f.start(false);
    const c2=await getPrivateChallenge(opts());
    const cancelled=await intent(c2.body.batchId,buyer,true,{nonce:'12',lots:'1'});
    const oneSide=await intent(c2.body.batchId,seller,false,{nonce:'12'});
    const [cr,sr]=await Promise.all([submit(cancelled),submit(oneSide)]);
    await f.write('cancelIntent',[f.owner,buyer.address,1,12]);
    await service.close();
    service=await f.start(true);
    const cancelledProof=await until(cr.body.orderDigest,'cancelled');assert.equal(cancelledProof.reason,'NONCE_CANCELLED');
    assert.equal((await inspectPrivateSettlement({...opts(),...cancelled,receipt:cr,local:f.local,rpc:f.rpcUrl,txHash:cancelledProof.txHash})).state,'cancelled');
    const noFill=await until(sr.body.orderDigest,'included');assert.equal(noFill.outcome,'unfilled');assert.equal(noFill.filled,'0');
    assert.equal(noFill.feeEstimateMicros,'0');
    await f.write('revokeMandate',[buyer.address]);
    const c3=await getPrivateChallenge(opts());
    assert.equal((await submit(await intent(c3.body.batchId,buyer,true,{lots:'1',nonce:'17'}))).body.reason,'GRANT_CHANGED');
    assert.equal((await submit(await intent(c3.body.batchId,seller,false,{expiry:'1',nonce:'17'}))).body.reason,'EXPIRED');
    await assert.rejects(submit({...bid,signature:ask.signature}),/INVALID_SIGNED_ORDER/);
    await assert.rejects(getPrivateChallenge({...opts(),certificate:'bad cert'}));
    const scheduled=(await getPrivateChallenge({...opts(),upcoming:true})).body;
    const current=(await getPrivateChallenge(opts())).body;
    assert.ok(current.closesAt<=scheduled.opensAt);
    const early=await submit(await intent(scheduled.batchId,seller,false,{nonce:'51'}));
    assert.equal(early.body.reason,'WINDOW_CLOSED');
    assert.ok(early.body.arrivedAt<scheduled.opensAt);
});

test('sealed sponsor job never needs operator gas; independent proof ignores an unrelated tx hash', {timeout:90000},async t=>{
    const f=await setupPrivateVenue(t),wallet=Wallet.createRandom();
    await f.fundGrant({agent:wallet.address});
    await f.rpc('anvil_setBalance',[f.operator,'0x0']);
    const privateSpool=path.join(f.tmp,'spool');
    for(const dir of [privateSpool,path.join(privateSpool,'jobs'),path.join(privateSpool,'results')]) await fs.mkdir(dir,{mode:0o700});
    const s=await f.start(false,{privateSpool}),options={url:s.url,certificate:f.certificate};
    const ch=await getPrivateChallenge(options),batchId=ch.body.batchId;
    const order={owner:f.owner,agent:wallet.address,buy:true,lots:'1',limitPrice:'100000000',version:'1',nonce:'31',expiry:String(f.now+450),batchId};
    const signature=await wallet.signTypedData({name:'Folio Private Market',version:'1',chainId:31337,verifyingContract:f.market},orderTypes,order);
    const receipt=await submitPrivateOrder({...options,order,signature});
    assert.equal(receipt.body.decision,'accepted');
    assert.deepEqual(await fs.readdir(path.join(privateSpool,'jobs')),[]);
    const name=f.market.toLowerCase()+'-'+batchId+'.json';
    const jobFile=path.join(privateSpool,'jobs',name),resultFile=path.join(privateSpool,'results',name);
    let job;
    for(let i=0;i<80&&!job;i++) {try{job=JSON.parse(await fs.readFile(jobFile,'utf8'));}catch{await delay(50);}}
    assert.ok(job);assert.ok(job.sealedAt>=ch.body.closesAt);
    assert.equal(job.entries.length,1);assert.equal(job.entries[0].signature,signature);
    const unrelated=await f.write('cancelIntent',[f.owner,wallet.address,1,99]);
    const result=hash=>({format:'folio-sponsor-result-v1',chainId:31337,market:f.market,batchId,state:'confirmed',txHash:hash,hashes:[hash]});
    await fs.writeFile(resultFile,JSON.stringify(result(unrelated.transactionHash)),{mode:0o600});
    await delay(280);
    const status=()=>getPrivateStatus({...options,orderDigest:receipt.body.orderDigest});
    assert.equal((await status()).body.txHash,null);
    const payment=await f.write('executeAuthorizedBatch',[batchId,job.entries,job.operatorSignature],f.seller);
    await fs.writeFile(resultFile,JSON.stringify(result(payment.transactionHash)));
    let st;
    for(let i=0;i<35;i++){st=await status();if(st.body.state==='included')break;await delay(50);}
    assert.equal(st.body.txHash,payment.transactionHash);assert.equal(st.body.outcome,'unfilled');
    assert.equal((await inspectPrivateSettlement({...options,receipt,order,signature,local:f.local,rpc:f.rpcUrl,txHash:payment.transactionHash})).outcome,'unfilled');
    assert.equal(await f.rpc('eth_getTransactionCount',[f.operator,'latest']),'0x0');
    assert.equal(f.requests.filter(r=>r.method==='eth_sendRawTransaction').length,0);
});


test('shared keeper settles the scoped job and rejects sibling evidence at the same hub and batch', {timeout:90000},async t=>{
    const f=await setupPrivateVenue(t,{hub:true,sibling:true}),wallet=Wallet.createRandom();
    const {market,marketId,otherStock}=f, chainId=31337;
    await f.fundGrant({agent:wallet.address});
    const spool=path.join(f.tmp,'spool'),releases=path.join(f.tmp,'releases');
    for (const dir of [spool,path.join(spool,'jobs'),path.join(spool,'results'),releases]) await fs.mkdir(dir,{mode:0o700});
    const service=await f.start(false,{privateSpool:spool});
    const options={market,marketId,chainId,certificate:f.certificate,url:service.url};
    await assert.rejects(getPrivateChallenge({...options,marketId:otherStock}),/WRONG_MARKET/);
    const {body:challenge}=await getPrivateChallenge(options),{batchId}=challenge;
    const order={owner:f.owner,agent:wallet.address,buy:true,lots:'1',limitPrice:'100000000',version:'1',nonce:'41',expiry:String(f.now+1800),batchId};
    const signature=await wallet.signTypedData(venueDomain(options),orderTypes,order);
    const proof=await submitPrivateOrder({...options,order,signature});
    assert.equal(challenge.marketId,marketId);assert.equal(proof.body.decision,'accepted');
    assert.equal(verifyPrivateReceipt({...options,order,signature,receipt:proof}).marketId,marketId);
    const siblingSig=await wallet.signTypedData(venueDomain({...options,marketId:otherStock}),orderTypes,order);
    await assert.rejects(submitPrivateOrder({...options,order,signature:siblingSig}),/INVALID_SIGNED_ORDER/);
    assert.throws(()=>verifyPrivateReceipt({...options,marketId:otherStock,order,signature:siblingSig,receipt:proof}),/does not match/);
    const resultName=jobName(market,batchId,marketId),siblingName=jobName(market,batchId,otherStock);
    assert.notEqual(resultName,siblingName);
    const file=(folder,name)=>path.join(spool,folder,name);
    const write=(dest,value)=>fs.writeFile(dest,JSON.stringify(value),{mode:0o600});
    let job;
    for(let i=0;i<60&&!job;i++) {
        try {job=JSON.parse(await fs.readFile(file('jobs',resultName)));} catch(e) {if(e.code!=='ENOENT')throw e;await delay(50);}
    }
    assert.ok(job);assert.equal(job.marketId,marketId);
    const sibling={...f.manifest,marketId:otherStock,base:otherStock},approved=[f.manifest,sibling];
    await write(file('jobs',siblingName),{...job,marketId:otherStock});
    assert.throws(()=>readSealedJob(spool,siblingName,approved,chainId),/authorization/);
    const action=readSealedJob(spool,resultName,approved,chainId);
    assert.throws(()=>privateActionTx({...action,marketId:otherStock},chainId),/another hub market/);

    // A sibling cancellation has exactly the signed owner/agent/version/nonce.
    const cancelAbi=new Interface(['function cancelIntent(address,address,uint64,uint64)',
        'event IntentCancelled(address indexed owner,address indexed agent,uint64 version,uint64 nonce)']);
    const siblingAbi=venueInterface(cancelAbi,otherStock);
    const data=siblingAbi.encodeFunctionData('cancelIntent',[order.owner,order.agent,order.version,order.nonce]);
    const siblingHash=await f.rpc('eth_sendTransaction',[{from:f.owner,to:market,data,gas:'0x493e0'}]);
    const mined=await waitForFixtureReceipt(f.rpc,siblingHash);
    assert.equal(mined.status,'0x1');assert.equal(siblingAbi.parseLog(mined.logs[0]).args.agent,wallet.address);
    assert.equal(venueInterface(cancelAbi,marketId).parseLog(mined.logs[0]),null);
    await assert.rejects(inspectPrivateSettlement({...options,local:f.local,rpc:f.rpcUrl,order,signature,receipt:proof,txHash:siblingHash}),/another instruction/);

    const publicVenue=await f.deploy('FolioBatchMarket','FolioBatchMarket.sol',[f.manifest.base,f.manifest.quote,600]);
    const agent=await f.deploy('FolioOrderAgent','FolioOrderAgent.sol',[publicVenue.address]);
    const pair=path.join(f.tmp,'keeper-pair.json');
    await write(pair,{chainId,deployment:publicVenue.address,automation:agent.address});
    await write(path.join(f.tmp,'private-markets.json'),{chainId,markets:{AAA:f.manifest,BBB:sibling}});
    for(const {address} of [publicVenue,agent]) await write(path.join(releases,address.toLowerCase()+'.json'),
        {chainId,market:address,runtime:await f.rpc('eth_getCode',[address,'latest']),targetMarket:publicVenue.address});
    const run=async mode=>JSON.parse((await promisify(execFile)(process.execPath,[
        fileURLToPath(new URL('./agent_keeper.mjs',import.meta.url)),mode,'--state-dir',path.join(f.tmp,'keeper'),
        '--local',pair,'--rpc',f.rawRpcUrl,'--private-spool',spool,'--legacy-exits-only'
    ])).stdout);
    const keeper=await run('--init');
    await f.rpc('anvil_setBalance',[keeper.operator,'0xde0b6b3a7640000']);
    const pending=await run('--once');assert.equal(pending.status,'submitted');
    assert.equal(pending.pending.action.marketId,marketId);
    const confirmed=await run('--once');assert.equal(confirmed.status,'confirmed');
    const result=JSON.parse(await fs.readFile(file('results',resultName)));
    assert.equal(result.marketId,marketId);assert.equal(result.txHash,confirmed.lastTx.hash);
    await assert.rejects(fs.access(file('results',siblingName)),{code:'ENOENT'});
    const settlement=await inspectPrivateSettlement({...options,local:f.local,rpc:f.rpcUrl,order,signature,receipt:proof,txHash:result.txHash});
    assert.equal(settlement.state,'included');assert.equal(settlement.outcome,'unfilled');
    await assert.rejects(inspectPrivateSettlement({...options,marketId:otherStock,local:f.local,rpc:f.rpcUrl,
        order,signature,receipt:proof,txHash:result.txHash}),/scope differs/);
});
