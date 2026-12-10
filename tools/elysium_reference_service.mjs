import fs from 'node:fs/promises';
import {constants} from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {FetchRequest, Interface, JsonRpcProvider, Transaction, Wallet, ZeroAddress, getAddress, keccak256} from '../app/vendor/ethers-6.17.0.js';
import {chainConfig, quoteAddress, rpcUrl} from '../app/chain-config.js';
import {prepareReferenceUpdate, referenceRelayAbi as relayAbi} from './elysium_reference_keeper.mjs';
import {createOrderDemand,createFundingDemand} from './elysium_reference_demand.mjs';
import {activePrivateMarkets} from '../app/private-market-config.js';

const root=fileURLToPath(new URL('../',import.meta.url)).replace(/\/$/,'');
const walletFile='reference-payer.key';
const journalFile='reference-journal.sqlite';
const sourceChainId=999, targetChainId=99901;
const parentConfirmations=6;
const dayMs=86_400_000, retryMs=60_000;
const releaseFormat='newleaf-ely-reference-release-v1';
const approvalFile='/etc/remo/enable-reference-service';
const terminal=new Set(['delivered','superseded','delivery-expired','parent-reverted']);
const receiverAbi=new Interface([
    'function observation(address) view returns(uint64 price,uint64 observedAt,uint64 sequence,uint64 sourceBlock)',
    'function maxDeliveryDelay() view returns(uint32)'
]);

function check(ok,message) { if(!ok)throw Error(message); }
function same(a,b) { return typeof a==='string' && typeof b==='string' && a.toLowerCase()===b.toLowerCase(); }
function publicAddress(value) { const address=getAddress(value);check(address!==ZeroAddress,'Release addresses must be nonzero.');return address; }
function wei(value,label) { check(typeof value==='string' && /^[1-9]\d{0,77}$/.test(value),label+' must be positive integer wei.');return BigInt(value); }
function print(value) { console.log(JSON.stringify(value,(_,item)=>typeof item==='bigint'?item.toString():item)); }

function validateRelease(value) {
    check(value?.format===releaseFormat && value.status==='verified' && value.sourceChainId===sourceChainId &&
        value.targetChainId===targetChainId && value.maxDeliveryDelay===chainConfig.settlementReference.maxDeliveryDelaySeconds &&
        Number.isSafeInteger(value.refreshAfter) && value.refreshAfter>0 && value.refreshAfter<600 &&
        Array.isArray(value.stocks) && value.stocks.length>0 && value.stocks.length<=35 && same(value.quote,quoteAddress),
        'A verified Elysium source and receiver release is required.');
    for(const field of ['relayRuntimeHash','inboxRuntimeHash','receiverRuntimeHash'])
        check(/^0x[0-9a-f]{64}$/.test(value[field]??''),'Invalid release runtime hash for '+field+'.');
    const release={...value, relay:publicAddress(value.relay), inbox:publicAddress(value.inbox),
        receiver:publicAddress(value.receiver), payer:publicAddress(value.payer), quote:publicAddress(value.quote),
        stocks:value.stocks.map(publicAddress), maxTransactionWei:wei(value.maxTransactionWei,'Transaction cap'),
        maxDailyWei:wei(value.maxDailyWei,'Rolling day cap')};
    check(new Set(release.stocks).size===release.stocks.length && !release.stocks.includes(release.quote) &&
        release.maxTransactionWei<=release.maxDailyWei,'Invalid release assets or budget caps.');
    return release;
}

async function loadRelease(file,expectedHash) {
    check(file && /^[0-9a-f]{64}$/.test(expectedHash??''),'Supply --release and its reviewed SHA-256 digest.');
    const content=await fs.readFile(file);
    check(createHash('sha256').update(content).digest('hex')===expectedHash,'Reference release SHA-256 mismatch.');
    return JSON.parse(content);
}

export async function requireReferenceApproval(digest,openFile=fs.open) {
    const message='Elysium reference broadcast requires an administrator-approved release SHA-256 in '+approvalFile+'.';
    check(/^[0-9a-f]{64}$/.test(digest??''),message);
    let handle;
    try {handle=await openFile(approvalFile,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);}
    catch {throw Error(message);}
    try {
        const info=await handle.stat();
        check(info.isFile() && info.uid===0 && (info.mode&0o022)===0 && info.size<=65,message);
        check((await handle.readFile('utf8')).trim()===digest,message);
    } finally {await handle.close();}
}

async function stateDirectory(input,create=false) {
    check(input,'Supply --state-dir outside the website project.');
    const directory=path.resolve(input);
    const site=await fs.realpath(root);
    check(directory!==site && !directory.startsWith(site+path.sep),'Reference service state must be outside the website project.');
    if(create) {
        const parent=await fs.realpath(path.dirname(directory));
        check(parent!==site && !parent.startsWith(site+path.sep),'Reference service state resolves inside the website project.');
        await fs.mkdir(directory,{mode:0o700}).catch(error=>{if(error.code!=='EEXIST')throw error;});
    }
    const info=await fs.lstat(directory);
    const resolved=await fs.realpath(directory);
    check(info.isDirectory() && info.uid===process.getuid() && (info.mode&0o777)===0o700 &&
        resolved!==site && !resolved.startsWith(site+path.sep),'Reference state directory must be service-owned and mode 0700.');
    return resolved;
}

async function privateFile(file,create=false) {
    if(create) {
        const made=await fs.open(file,'wx',0o600).catch(error=>{if(error.code!=='EEXIST')throw error;});
        if(made)await made.close();
    }
    const handle=await fs.open(file,constants.O_RDONLY|constants.O_NOFOLLOW);
    const info=await handle.stat();
    if(!info.isFile() || info.uid!==process.getuid() || (info.mode&0o777)!==0o600) {
        await handle.close();
        throw Error('Reference service key and journal must be service-owned regular files in mode 0600.');
    }
    return handle;
}

export async function openReferenceJournal(directory,{releaseHash,payer,readOnly=false}={}) {
    const {DatabaseSync}=await import('node:sqlite');
    const file=path.join(await stateDirectory(directory),journalFile);
    await (await privateFile(file,!readOnly)).close();
    const db=new DatabaseSync(file,{readOnly});
    const latest=()=>db.prepare('SELECT id,body FROM jobs ORDER BY id DESC LIMIT 1').get();
    const parse=entry=>entry?{id:entry.id,...JSON.parse(entry.body)}:null;
    try {
        if(!readOnly) {
            db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
              CREATE TABLE IF NOT EXISTS identity (id INTEGER PRIMARY KEY CHECK(id=1), digest TEXT, payer TEXT);
              CREATE TABLE IF NOT EXISTS jobs (id INTEGER PRIMARY KEY, body TEXT);`);
            db.prepare('INSERT OR IGNORE INTO identity VALUES (1,?,?)').run(releaseHash,payer);
        }
        const identity=db.prepare('SELECT digest,payer FROM identity WHERE id=1').get();
        check(identity && (readOnly || (identity.digest===releaseHash && same(identity.payer,payer))),
            'Reference journal belongs to a different release or signer.');
        return {
            identity,
            current:()=>parse(latest()),
            spent(now) {
                return db.prepare('SELECT id,body FROM jobs').all().map(parse).reduce((sum,entry)=>{
                    if(entry.chargedAt===undefined)return sum+BigInt(entry.reserve);
                    return entry.chargedAt>now-dayMs?sum+BigInt(entry.charged):sum;
                },0n);
            },
            save(previous,job,append=false) {
                db.exec('BEGIN IMMEDIATE');
                try {
                    const stored=parse(latest());
                    if(JSON.stringify(stored)!==JSON.stringify(previous))throw Error('Reference journal changed during the tick.');
                    const {id,...body}=job;
                    if(append) db.prepare('INSERT INTO jobs(body) VALUES(?)').run(JSON.stringify(body));
                    else db.prepare('UPDATE jobs SET body=? WHERE id=?').run(JSON.stringify(body),id);
                    db.exec('COMMIT');
                    return parse(latest());
                } catch(error) {
                    db.exec('ROLLBACK');
                    throw error;
                }
            },
            close:()=>db.close()
        };
    } catch(error) { db.close();throw error; }
}

function selectedFees(data,release) {
    const fees=relayAbi.decodeFunctionData('relaySelected',data);
    const indices=fees.indices;
    check(indices.length>0 && indices.every((index,i)=>index<BigInt(release.stocks.length) &&
        (i===0 || index>indices[i-1])) && data===relayAbi.encodeFunctionData('relaySelected',fees),
        'Invalid market selection in reference transaction.');
    return fees;
}

function parseSigned(record,release) {
    const tx=Transaction.from(record.raw);
    const fees=selectedFees(tx.data,release);
    check(tx.hash===record.hash && tx.from===release.payer && tx.to===release.relay && tx.chainId===BigInt(sourceChainId) &&
        tx.type===2 && tx.accessList.length===0 && tx.nonce===record.nonce && tx.gasLimit>0n &&
        tx.value===fees.maxSubmissionCost+fees.gasLimit*fees.maxFeePerGas &&
        tx.value+tx.gasLimit*tx.maxFeePerGas===BigInt(record.reserve) && BigInt(record.reserve)<=release.maxTransactionWei,
        'Invalid signed reference journal entry.');
    return {tx,stocks:fees.indices.map(index=>release.stocks[Number(index)])};
}

function summary(record) {
    if(!record)return {status:'empty'};
    return {status:record.status,hash:record.hash,nonce:record.nonce,reserveWei:record.reserve,chargedWei:record.charged,
        parentBlock:record.parentBlock,childBlock:record.childBlock,ticket:record.ticket,observedSequence:record.observedSequence};
}

async function chainHeads(source,child,release,now) {
    const [parentNet,childNet,parentHead,childHead,relayCode,inboxCode,receiverCode]=await Promise.all([
        source.getNetwork(),child.getNetwork(),source.getBlock('latest'),child.getBlock('latest'),
        source.getCode(release.relay),source.getCode(release.inbox),child.getCode(release.receiver)
    ]);
    check(Number(parentNet.chainId)===sourceChainId && Number(childNet.chainId)===targetChainId,'Reference RPC network mismatch.');
    check([parentHead,childHead].every(block=>block?.hash && Math.abs(now/1000-block.timestamp)<=90),'Reference chain head is stale.');
    check(keccak256(relayCode)===release.relayRuntimeHash && keccak256(inboxCode)===release.inboxRuntimeHash &&
        keccak256(receiverCode)===release.receiverRuntimeHash,'Reference service release code mismatch.');
    return {parentHead,childHead};
}

async function recoveryState({record,tx,stocks,source,child,release,parentHead,childHead}) {
    const receipt=await source.getTransactionReceipt(record.hash);
    if(!receipt)return null;
    const block=await source.getBlock(receipt.blockNumber);
    if(!block || !same(block.hash,receipt.blockHash))return null;
    check(receipt.hash===record.hash && same(receipt.from,release.payer) && same(receipt.to,release.relay) &&
        [0,1].includes(receipt.status) && Number.isSafeInteger(block.timestamp),'Unexpected parent reference receipt.');
    if(parentHead.number-block.number+1<parentConfirmations)return {status:'parent-confirming'};
    const charged=(receipt.status===1?tx.value:0n)+receipt.gasUsed*receipt.gasPrice;
    check(charged>0n && charged<=BigInt(record.reserve),'Parent receipt exceeds its recorded reference reserve.');
    const settled={parentBlock:{number:block.number,hash:block.hash},charged:String(charged),chargedAt:block.timestamp*1000};
    if(receipt.status===0)return {...settled,status:'parent-reverted'};
    const tickets=receipt.logs.filter(log=>same(log.address,release.relay) && same(log.topics[0],relayAbi.getEvent('ReferenceTicket').topicHash));
    check(tickets.length===1,'Successful parent receipt must contain one reference ticket.');
    const {ticketId,sequence,observedAt,sourceBlock}=relayAbi.parseLog(tickets[0]).args;
    check(sequence>0n && observedAt===BigInt(block.timestamp) && sourceBlock===BigInt(block.number),'Unexpected reference ticket provenance.');
    const ticket={id:String(ticketId),sequence:String(sequence),observedAt:Number(observedAt),sourceBlock:Number(sourceBlock)};
    const call=async (name,args=[])=>receiverAbi.decodeFunctionResult(name,await child.call({to:release.receiver,
        data:receiverAbi.encodeFunctionData(name,args),blockTag:childHead.number}));
    const [window,...observations]=await Promise.all([call('maxDeliveryDelay'),...stocks.map(stock=>call('observation',[stock]))]);
    check(Number(window[0])===release.maxDeliveryDelay,'Receiver delivery window differs from the reviewed release.');
    check(same((await child.getBlock(childHead.number))?.hash,childHead.hash) &&
        same((await source.getBlock(block.number))?.hash,block.hash),'Reference chain changed during delivery reconciliation.');
    const minimum=observations.reduce((min,item)=>item.sequence<min?item.sequence:min,observations[0].sequence);
    const matches=observations.every(item=>item.price>0n && (item.sequence>sequence ||
        (item.sequence===sequence && item.observedAt===observedAt && item.sourceBlock===sourceBlock)));
    const status=matches?(minimum>sequence?'superseded':'delivered'):
        childHead.timestamp>Number(observedAt)+release.maxDeliveryDelay?'delivery-expired':'parent-confirmed-awaiting-delivery';
    return {...settled,ticket,status,observedSequence:String(minimum),childBlock:{number:childHead.number,hash:childHead.hash}};
}

async function parentTransaction({source,release,parentHead,cap,job,previousNonce}) {
    check(job.chainId===sourceChainId && same(job.from,release.payer) && same(job.to,release.relay) &&
        same(job.receiver,release.receiver) && typeof job.value==='bigint' && job.value>0n,'Prepared reference route differs from the release.');
    const {to,value,data}=job;
    const {maxSubmissionCost,gasLimit:childGasLimit,maxFeePerGas:childMaxFee}=selectedFees(data,release);
    check(childGasLimit>0n && childMaxFee>0n && value===maxSubmissionCost+childGasLimit*childMaxFee,
        'Prepared reference fees differ from the signed route.');
    const [estimate,fees,balance,nonce,pending]=await Promise.all([source.estimateGas({from:release.payer,to,value,data}),
        source.getFeeData(),source.getBalance(release.payer),source.getTransactionCount(release.payer,parentHead.number),
        source.getTransactionCount(release.payer,'pending')]);
    if(nonce!==pending || (previousNonce!==undefined && nonce!==previousNonce+1))return {status:'unexpected-payer-nonce'};
    const gasLimit=(estimate*125n+99n)/100n;
    const maxFeePerGas=fees.maxFeePerGas??fees.gasPrice??0n;
    const maxPriorityFeePerGas=fees.maxPriorityFeePerGas??0n;
    const reserve=value+gasLimit*maxFeePerGas;
    check(gasLimit>0n && maxFeePerGas>0n && maxPriorityFeePerGas<=maxFeePerGas,'Parent reference gas price is unavailable.');
    if(reserve>cap || reserve>balance)return {status:'transaction-budget-exceeded',requiredWei:String(reserve)};
    return {status:'unsigned',reserveWei:String(reserve),transaction:{chainId:sourceChainId,type:2,to,value,data,nonce,
        gasLimit,maxFeePerGas,maxPriorityFeePerGas}};
}

export function createReferenceService({source,child,release:rawRelease,wallet,journal,prepare=prepareReferenceUpdate,demand,clock=Date.now}) {
    const release=validateRelease(rawRelease);
    check(same(wallet.address,release.payer) && same(journal.identity.payer,release.payer),'Reference payer differs from the reviewed release.');
    async function broadcast(record) {
        const committed=journal.save(record,{...record,status:'parent-submitting',lastAttemptAt:clock()});
        let status='parent-submitted';
        try {
            const transaction=await source.broadcastTransaction(committed.raw);
            check(transaction.hash===committed.hash,'RPC returned a different parent transaction hash.');
        } catch {
            // A timed-out or rejected RPC can still have accepted the hash.
            status='parent-submission-unknown';
        }
        return summary(journal.save(committed,{...committed,status}));
    }
    async function tick() {
        const now=clock();
        let record=journal.current();
        let demandedStocks;
        if(demand && (!record || terminal.has(record.status))) {
            demandedStocks=[...new Set((await demand()).map(publicAddress))];
            check(demandedStocks.every(stock=>release.stocks.includes(stock)),'Unreviewed reference demand market.');
            if(!demandedStocks.length && (!record || terminal.has(record.status)))return {status:'idle-no-demand'};
        }
        const {parentHead,childHead}=await chainHeads(source,child,release,now);
        if(record) {
            const selection=parseSigned(record,release);
            const reconciled=await recoveryState({record,...selection,source,child,release,parentHead,childHead});
            if(reconciled) {
                const wasTerminal=terminal.has(record.status);
                const {parentBlock,charged,chargedAt,ticket,observedSequence,childBlock,...base}=record;
                const updated={...base,...reconciled};
                if(JSON.stringify(updated)!==JSON.stringify(record))record=journal.save(record,updated);
                if(!wasTerminal || !terminal.has(record.status) || now-record.chargedAt<retryMs)return summary(record);
            } else {
                if(record.chargedAt!==undefined || record.status==='parent-confirming') {
                    const {parentBlock,charged,chargedAt,ticket,observedSequence,childBlock,...base}=record;
                    record=journal.save(record,{...base,status:'signed'});
                }
                const [confirmed,pending,known]=await Promise.all([source.getTransactionCount(release.payer,parentHead.number),
                    source.getTransactionCount(release.payer,'pending'),source.getTransaction(record.hash)]);
                if(now-record.createdAt>release.maxDeliveryDelay*1000) {
                    const expired=record.status==='expired-unresolved-parent'?record:journal.save(record,{...record,status:'expired-unresolved-parent'});
                    return summary(expired);
                }
                if(known || confirmed!==record.nonce || pending!==record.nonce)return {...summary(record),status:'parent-inflight'};
                if(record.lastAttemptAt!==undefined && now-record.lastAttemptAt<retryMs)return {...summary(record),status:'parent-inflight'};
                return broadcast(record);
            }
        }
        if(demand && demandedStocks===undefined) {
            demandedStocks=[...new Set((await demand()).map(publicAddress))];
            check(demandedStocks.every(stock=>release.stocks.includes(stock)),'Unreviewed reference demand market.');
        }
        const room=release.maxDailyWei-journal.spent(now);
        if(demand && !demandedStocks.length)return {status:'idle-no-demand'};
        if(room<=0n)return {status:'rolling-budget-exhausted'};
        const cap=room<release.maxTransactionWei?room:release.maxTransactionWei;
        const job=await prepare({source,child,release,payer:release.payer,maxParentValue:cap,refreshAfter:release.refreshAfter,demandedStocks});
        if(!job)return {status:'current'};
        const plan=await parentTransaction({source,release,parentHead,cap,job,previousNonce:record?.nonce});
        if(plan.status!=='unsigned')return plan;
        if(demand) {
            const current=new Set((await demand()).map(publicAddress)),selection=selectedFees(job.data,release);
            if(!selection.indices.every(index=>current.has(release.stocks[Number(index)])))return {status:'idle-no-demand'};
        }
        const raw=await wallet.signTransaction(plan.transaction);
        const next={raw,hash:keccak256(raw),nonce:plan.transaction.nonce,reserve:plan.reserveWei,status:'signed',createdAt:now};
        parseSigned(next,release);
        return broadcast(journal.save(record,next,true));
    }
    return {tick};
}

function provider(url) {
    const request=new FetchRequest(url);
    request.timeout=8000;
    return new JsonRpcProvider(request,undefined,{cacheTimeout:-1,batchMaxCount:1});
}

async function main() {
    const {values}=parseArgs({options:{init:{type:'boolean'},status:{type:'boolean'},once:{type:'boolean'},watch:{type:'boolean'},
        broadcast:{type:'boolean'},'state-dir':{type:'string'},release:{type:'string'},'release-sha256':{type:'string'},
        'demand-dir':{type:'string'},'market-release':{type:'string'}}});
    check([values.init,values.status,values.once,values.watch].filter(Boolean).length<=1 &&
        !(values.broadcast && (values.status || values.init)) && (!values.watch || values.broadcast),
        'Choose --init, --status, --once or --watch. Watching requires explicit --broadcast.');
    if(values.init) {
        const dir=await stateDirectory(values['state-dir'],true);
        const wallet=Wallet.createRandom();
        const file=await fs.open(path.join(dir,walletFile),'wx',0o600);
        try {await file.writeFile(wallet.privateKey+'\n');await file.sync();} finally {await file.close();}
        console.log(wallet.address);
        return;
    }
    if(values.status) {
        const directory=await stateDirectory(values['state-dir']);
        const journal=await openReferenceJournal(directory,{readOnly:true}).catch(error=>{
            if(error.code==='ENOENT')return null;
            throw error;
        });
        if(!journal) {print({status:'uninitialized'});return;}
        try {print({...journal.identity,...summary(journal.current()),rollingSpentWei:journal.spent(Date.now())});}
        finally {journal.close();}
        return;
    }
    const digest=values['release-sha256']??process.env.NEWLEAF_ELY_REFERENCE_RELEASE_SHA256;
    if(values.broadcast)await requireReferenceApproval(digest);
    if(values.broadcast)check(values['demand-dir'] && values['market-release'],'Paid reference updates require authenticated trading demand.');
    const rawRelease=await loadRelease(values.release,digest);
    const release=validateRelease(rawRelease);
    const source=provider('https://rpc.hyperliquid.xyz/evm'),child=provider(rpcUrl);
    try {
        if(!values.broadcast) {
            const {parentHead}=await chainHeads(source,child,release,Date.now());
            const job=await prepareReferenceUpdate({source,child,release,payer:release.payer,
                maxParentValue:release.maxTransactionWei,refreshAfter:release.refreshAfter});
            print(job?await parentTransaction({source,release,parentHead,cap:release.maxTransactionWei,job}):{status:'current'});
            return;
        }
        const directory=await stateDirectory(values['state-dir']);
        const manifest=JSON.parse(await fs.readFile(values['market-release'],'utf8'));
        const catalog=JSON.parse(await fs.readFile(path.join(root,'app/private-stock-catalog.json'),'utf8'));
        const markets=[...activePrivateMarkets(manifest,targetChainId,catalog).values()];
        check(markets.length===release.stocks.length && markets.every(row=>release.stocks.includes(getAddress(row.marketId)) &&
            same(row.referenceOracle,release.receiver) && same(row.referenceRelay,release.relay) && same(row.quote,release.quote)),
            'Demand release differs from the reviewed reference route.');
        const artifacts=JSON.parse(await fs.readFile(path.join(root,'app/elysium-contracts.json'),'utf8'));
        const funding=createFundingDemand({provider:child,markets,chainId:targetChainId,artifacts,
            stateFile:path.join(directory,'funding-demand.json')});
        const orders=createOrderDemand({provider:child,markets,chainId:targetChainId,directory:values['demand-dir'],artifacts});
        const demand=async()=>{
            let failure;
            try {const ordered=await orders();if(ordered.length)return ordered;}
            catch(error) {failure=error;}
            try {const funded=await funding();if(funded.length)return funded;}
            catch(error) {throw failure??error;}
            if(failure)throw failure;
            return [];
        };
        const key=await privateFile(path.join(directory,walletFile));
        let wallet;
        try {
            const content=(await key.readFile('utf8')).trim();
            check(/^0x[0-9a-f]{64}$/i.test(content),'Invalid reference payer key.');
            wallet=new Wallet(content);
        } finally {await key.close();}
        check(same(wallet.address,release.payer),'Reference payer differs from the reviewed release.');
        const journal=await openReferenceJournal(directory,{releaseHash:digest,payer:release.payer});
        try {
            const service=createReferenceService({source,child,release:rawRelease,wallet,journal,demand});
            do {
                await requireReferenceApproval(digest);
                try {print(await service.tick());} catch(error) {
                    if(!values.watch)throw error;
                    // Provider errors can contain the signed transaction or other RPC inputs.
                    console.error('Reference service tick failed. Journal retained for recovery.');
                }
                if(values.watch)await delay(5000);
            } while(values.watch);
        } finally {journal.close();}
    } finally {source.destroy();child.destroy();}
}

if(process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
    main().catch(error=>{console.error(error.shortMessage??error.message);process.exitCode=1;});
}
