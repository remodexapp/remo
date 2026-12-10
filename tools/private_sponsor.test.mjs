// Loopback RPC and ephemeral local signers only.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createServer} from 'node:http';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {Wallet,Interface,Transaction,keccak256} from '../app/vendor/ethers-6.17.0.js';
import {batchDigest,sponsorAbi,jobName,readSealedJob,verifyPrivateTarget,sponsorReleases} from './private_sponsor.mjs';
import {chainConfig, deploymentReady} from '../app/chain-config.js';
import publicManifest from '../app/private-markets.json' with {type:'json'};

test('public ELY sponsor honors reviewed activation and rejects incomplete releases',()=>{
    if(!deploymentReady) {
        assert.throws(()=>sponsorReleases({chainId:99901,markets:{}},99901),/deployment is not enabled/);
        return;
    }
    assert.equal(chainConfig.status,'active');
    const approved=sponsorReleases(publicManifest,99901);
    assert.equal(approved.length,Object.keys(publicManifest.markets).length);
    assert.ok(approved.length>0);
    assert.equal(new Set(approved.map(row=>row.marketId)).size,approved.length);
    const symbol=Object.keys(publicManifest.markets)[0];
    assert.throws(()=>sponsorReleases({chainId:99901,markets:{[symbol]:publicManifest.markets[symbol]}},99901),/complete reviewed stock catalog/);
    assert.throws(()=>sponsorReleases({chainId:4663,markets:{}},99901),/Unexpected network/);
});

test('closed private job uses shared keeper journal, verifies releases and authorization, confirms or abandons an expired dropped nonce',async t=>{
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'folio-sponsor-'));
    t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
    const spool=path.join(dir,'spool'),state=path.join(dir,'keeper'),releases=path.join(dir,'releases');
    for (const d of [releases,spool,path.join(spool,'jobs'),path.join(spool,'results')]) fs.mkdirSync(d,{mode:0o700});
    const market='0x'+'11'.repeat(20),agent='0x'+'22'.repeat(20),venue='0x'+'33'.repeat(20);
    const chainId=31338, operator=Wallet.createRandom(),user=Wallet.createRandom();
    const code='0x6003',runtimeHash=keccak256(code);
    const legacy=path.join(dir,'pair.json'), write=(file,v)=>fs.writeFileSync(file,JSON.stringify(v),{mode:0o600});
    write(legacy,{chainId,deployment:market,automation:agent});
    for(const [addr,runtime] of [[market,'0x6001'],[agent,'0x6002']]) write(path.join(releases,addr+'.json'),{market:addr,chainId,runtime,targetMarket:market});
    write(path.join(dir,'private-markets.json'),{chainId,markets:{NVDA:{market:venue,operator:operator.address,runtimeHash}}});
    const abi=new Interface(['function epoch() returns(uint64)','function nextId() returns(uint256)',
        'function market() returns(address)','function closesAt() returns(uint64)','function orderCount() returns(uint256)']);
    const approved=[{market:venue,operator:operator.address,runtimeHash}];
    const id=n=>'0x'+n.toString(16).padStart(64,'0');
    function job(n) {
        const batchId=id(n), now=Date.now();
        const order={owner:user.address,agent:user.address,buy:true,lots:1,limitPrice:100,version:1,nonce:n,expiry:800,batchId};
        const entries=[{order,signature:'0x'+'01'.repeat(65)}];
        const digest=batchDigest(chainId,venue,batchId,entries);
        return {format:'folio-sealed-sponsor-v1',chainId,market:venue,runtimeHash,batchId,closesAt:now-3000,sealedAt:now-2000,
            entries,operatorSignature:operator.signingKey.sign(digest).serialized};
    }
    const file=(j,sub)=>path.join(spool,sub,jobName(venue,j.batchId));
    const rejected=job(3);rejected.sealedAt=Date.now()+86400000;
    write(file(rejected,'jobs'),rejected);
    assert.throws(()=>readSealedJob(spool,jobName(venue,rejected.batchId),approved,chainId),/sealed/);
    const tampered=job(4);tampered.entries[0].order.lots=2;
    write(file(tampered,'jobs'),tampered);
    assert.throws(()=>readSealedJob(spool,jobName(venue,tampered.batchId),approved,chainId),/authorization/);
    let nonce=0,blockTime=100,wrongRuntime=true,wrongDigest=false,drop=false,estimate=65536,gasPrice=3;
    const sent=[],receipts=new Map(), errors=[];
    const head=()=>({hash:id(11),parentHash:id(10),number:'0xb',timestamp:'0x'+blockTime.toString(16),baseFeePerGas:'0x1'});
    function rpc({method,params}) {
        switch(method) {
        case 'eth_chainId':return '0x7a6a';
        case 'eth_getBlockByNumber':return head();
        case 'eth_getBalance':return '0xde0b6b3a7640000';
        case 'eth_getCode':return params[0]===venue?(wrongRuntime?'0x6004':code):params[0]===market?'0x6001':'0x6002';
        case 'eth_getTransactionCount':return '0x'+nonce.toString(16);
        case 'eth_gasPrice':return '0x'+gasPrice.toString(16);
        case 'eth_call':{
            if(params[0].to===venue) {
                const tx=sponsorAbi.parseTransaction(params[0]);
                if(tx.name==='operator')return sponsorAbi.encodeFunctionResult('operator',[operator.address]);
                if(tx.name==='batchAuthorizationHash')return sponsorAbi.encodeFunctionResult(tx.name,
                    [wrongDigest?id(500):batchDigest(chainId,venue,tx.args[0],tx.args[1])]);
                if(blockTime>=800)throw Error('execution reverted');
                assert.equal(tx.name,'executeAuthorizedBatch');return '0x';
            }
            const tx=abi.parseTransaction(params[0]);
            return abi.encodeFunctionResult(tx.name,[{epoch:1,nextId:1,closesAt:10000,orderCount:0,market}[tx.name]]);
        }
        case 'eth_estimateGas':return '0x'+estimate.toString(16);
        case 'eth_getTransactionReceipt':return receipts.get(params[0])??null;
        case 'eth_getTransactionByHash':return null;
        case 'eth_sendRawTransaction':{
            const tx=Transaction.from(params[0]);
            assert.equal(tx.to,venue);assert.equal(tx.chainId,BigInt(chainId));assert.equal(tx.value,0n);
            assert.equal(tx.nonce,nonce);
            assert.equal(sponsorAbi.parseTransaction(tx).name,'executeAuthorizedBatch');
            sent.push(tx);
            if(!drop){
                receipts.set(tx.hash,{transactionHash:tx.hash,blockHash:id(11),blockNumber:'0xb',from:tx.from,to:venue,
                    status:'0x1',gasUsed:'0x8000',effectiveGasPrice:'0x2'});
                nonce++;
            }
            return tx.hash;
        }
        default:throw Error('Unexpected method '+method);
        }
    }
    const server=createServer(async(req,res)=>{
        let body='';for await(const chunk of req)body+=chunk;
        const q=JSON.parse(body),one=c=>{
            try{return {id:c.id,jsonrpc:'2.0',result:rpc(c)};}
            catch(e){if(!e.message.includes('execution reverted'))errors.push(e);
                return {id:c.id,jsonrpc:'2.0',error:{code:3,message:e.message}};}
        };res.end(JSON.stringify(Array.isArray(q)?q.map(one):one(q)));
    });
    await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>new Promise(r=>server.close(r)));
    const cli=fileURLToPath(new URL('./agent_keeper.mjs',import.meta.url));
    const run=async(...flags)=>JSON.parse((await promisify(execFile)(process.execPath,[cli,'--state-dir',state,'--local',legacy,
        '--rpc','http://127.0.0.1:'+server.address().port,'--private-spool',spool,'--legacy-exits-only',...flags])).stdout);
    const {operator:sponsor}=await run('--init');
    assert.notEqual(sponsor,operator.address);
    const j=job(1);write(file(j,'jobs'),j);
    assert.equal((await run('--once')).status,'waiting-contract');assert.equal(sent.length,0);
    wrongRuntime=false;wrongDigest=true;
    assert.equal((await run('--once')).status,'waiting-contract');assert.equal(sent.length,0);
    wrongDigest=false;
    assert.equal((await run('--once','--max-gas','40000')).status,'waiting-gas-limit');assert.equal(sent.length,0);
    estimate=5_000_000;
    assert.equal((await run('--once','--max-gas','8000000')).status,'waiting-gas-limit');
    estimate=65536;gasPrice=2_000_000_001;
    assert.equal((await run('--once','--max-gwei','10')).status,'waiting-gas-price');
    estimate=2_000_000;gasPrice=1_000_000_000;
    assert.equal((await run('--once','--max-tx-eth','1')).status,'waiting-gas-price');
    estimate=65536;gasPrice=3;
    const budget=new DatabaseSync(path.join(state,'worker.sqlite'));
    budget.prepare('INSERT INTO fees VALUES(?,?,?)').run(id(99),Date.now(),'10000000000000000');
    assert.equal((await run('--once','--daily-eth','1')).status,'waiting-fee-budget');
    budget.prepare('DELETE FROM fees WHERE hash=?').run(id(99));budget.close();
    assert.equal(sent.length,0);
    const pending=await run('--once');
    assert.equal(pending.status,'submitted');assert.equal(sent[0].from,sponsor);
    assert.deepEqual(pending.pending.action,{kind:'private',id:j.batchId,market:venue});
    assert.equal(JSON.parse(fs.readFileSync(file(j,'results'))).state,'submitted');
    assert.equal((await run('--once')).status,'confirmed');
    assert.equal(JSON.parse(fs.readFileSync(file(j,'results'))).txHash,sent[0].hash);
    assert.equal((await run('--once')).status,'watching');assert.equal(sent.length,1);
    const j2=job(2);write(file(j2,'jobs'),j2);drop=true;
    assert.equal((await run('--once')).status,'submitted');
    blockTime=800;
    const db=new DatabaseSync(path.join(state,'worker.sqlite'));
    db.prepare("UPDATE metadata SET v=json_set(v,'$.sentAt',1) WHERE k='pending'").run();db.close();
    assert.equal((await run('--once')).status,'expired-sponsor');
    assert.equal(JSON.parse(fs.readFileSync(file(j2,'results'))).state,'excluded');
    assert.equal(sent.length,2);assert.deepEqual(errors,[]);
});
