// EIP-712 private batch intake, settlement and client verification for local development chains.
import fs from 'node:fs';
import path from 'node:path';
import https from 'node:https';
import {X509Certificate,randomBytes,randomInt,createCipheriv,createDecipheriv,sign,verify} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {AbiCoder,keccak256,Wallet,Interface,Transaction,TypedDataEncoder,getAddress,verifyTypedData,toQuantity} from '../app/vendor/ethers-6.17.0.js';
import {jobName,marketScope,venueDomain as domain,venueInterface} from '../app/private-hub-scope.js';
import {initOperator,localNetwork,pinnedPost,boundedBody,canonicalJson,safeDirectory} from './admission.mjs';
import {holderUtility,assignHolderTier,isTokenConfigured,tokenBalanceCall,decodeTokenBalance,holderReceiptFields,feeOnFilledNotional} from '../app/holder-utility.js';
import {chainId as ELY_CHAIN_ID, requireDeploymentReady} from '../app/chain-config.js';
import {isReferenceUnavailable,referenceUnavailable} from './reference_policy.mjs';
import {sharedAdmissionGuard,createRejectionCache} from './admission_limits.mjs';

const script=fileURLToPath(import.meta.url);
const check=(ok,message)=>{if (!ok) throw Error(message);};
const hashPattern=/^0x[0-9a-f]{64}$/;
const schema='address owner,address agent,bool buy,uint64 lots,uint64 limitPrice,uint64 version,uint64 nonce,uint64 expiry,bytes32 batchId';
const types={Order:schema.split(',').map(pair=>{const [type,name]=pair.split(' ');return {name,type};})};
const tuple='('+schema+')';
const legacyAbi=new Interface(['function operator() view returns(address)','function riskAccount(address) view returns(bool)','function balanceOf(address) view returns(uint256,uint256,uint256,uint256)','function usedNonce(address,address,uint64,uint64) view returns(bool)','function mandateOf(address,address) view returns(uint64,bool,uint64,uint128,uint128,uint128,uint128)','function checkOrder('+tuple+',bytes) view returns(bytes32)',
    'function cancelIntent(address,address,uint64,uint64)',
    'event IntentCancelled(address indexed owner,address indexed agent,uint64 version,uint64 nonce)',
    'function executeBatch(bytes32,('+tuple+' order,bytes signature)[] entries)',
    'function executeAuthorizedBatch(bytes32,('+tuple+' order,bytes signature)[] entries,bytes operatorSignature)',
    'event PrivateOrder(bytes32 indexed batchId,bytes32 indexed digest,address indexed owner,address agent,bool buy,uint64 lots,uint64 filled,uint64 price)',
    'event PrivateBatch(bytes32 indexed batchId,uint64 price,uint64 matchedLots,uint16 orders)']);
const batchTypes={BatchAuthorization:[{name:'batchId',type:'bytes32'},{name:'ordersHash',type:'bytes32'}]};
const ordersHash=entries=>keccak256(AbiCoder.defaultAbiCoder().encode(['('+tuple+' order,bytes signature)[]'],[entries]));
function matchesScope(body,options) {
    return body.marketId===marketScope(options.marketId).marketId &&
        (options.chainId===undefined || body.chainId===options.chainId) &&
        (options.market===undefined || body.market===getAddress(options.market));
}
function privateNetwork(local,rpc,allowMainnet) {
    const net=localNetwork(local,rpc,allowMainnet);
    return {...net,abi:venueInterface(legacyAbi,net.marketId)};
}
function normalize(input) {
    const order={};
    for (const {name,type} of types.Order) {
        const v=input[name];
        if (type==='uint64') {
            check(typeof v==='bigint' || typeof v==='string' || Number.isSafeInteger(v),'Invalid '+name);
            check(/^(0|[1-9][0-9]{0,19})$/.test(String(v)) && BigInt(v)<1n<<64n,'Invalid '+name);
            order[name]=String(v);
        } else if (type==='address') order[name]=getAddress(v);
        else if (type==='bool') {check(typeof v==='boolean','Invalid buy');order[name]=v;}
        else {check(typeof v==='string' && hashPattern.test(v.toLowerCase()),'Invalid batch ID');order[name]=v.toLowerCase();}
    }
    return order;
}
function instruction(scope,input,signature) {
    const order=normalize(input);
    const d=domain(scope);
    check(typeof signature==='string' && /^0x(?:[0-9a-fA-F]{2}){65}$/.test(signature) && verifyTypedData(d,types,order,signature)===order.agent,'Invalid agent signature.');
    return {order,signature,orderDigest:TypedDataEncoder.hash(d,types,order)};
}
const message=body=>Buffer.from('FOLIO-PRIVATE-OPERATOR/v1\n'+canonicalJson(body));
function authenticate({certificate,receipt},format) {
    const {body,signature}=receipt;
    const cert=new X509Certificate(certificate);
    check(body.format===format && body.operator===cert.fingerprint256 && verify('sha256',message(body),cert.publicKey,Buffer.from(signature,'base64')),'Invalid operator evidence.');
    return body;
}
export function verifyPrivateReceipt({certificate,order,signature,receipt,chainId,market,marketId}) {
    const body=authenticate({certificate,receipt},'folio-private-decision-v1');
    const signed=instruction({chainId,market,marketId},order,signature);
    check(matchesScope(body,{chainId,market,marketId}) && body.batchId===signed.order.batchId && body.orderDigest===signed.orderDigest &&
        ['accepted','rejected'].includes(body.decision) && (body.reason==='OK')===(body.decision==='accepted'),'Receipt does not match agent instruction.');
    return body;
}
export async function getPrivateChallenge(options) {
    const receipt=await pinnedPost(options,'/challenge',{...marketScope(options.marketId),...(options.upcoming?{upcoming:true}:{})},true);
    const body=authenticate({...options,receipt},'folio-private-challenge-v1');
    check(matchesScope(body,options),'Challenge belongs to another market.');
    check(hashPattern.test(body.batchId) && Number.isSafeInteger(body.opensAt) && Number.isSafeInteger(body.closesAt) &&
        body.closesAt-body.opensAt>=500 && body.closesAt-body.opensAt<=700,'Invalid batch window.');
    if(options.upcoming) check(Number.isSafeInteger(body.issuedAt) && body.opensAt>body.issuedAt &&
        body.opensAt<=body.issuedAt+3000 && body.closesAt>body.issuedAt+3000,'Invalid upcoming batch window.');
    return receipt;
}
export async function submitPrivateOrder(options) {
    const order=normalize(options.order), {signature}=options;
    const receipt=await pinnedPost(options,'/order',{...marketScope(options.marketId),order,signature},true);
    verifyPrivateReceipt({...options,order,receipt,chainId:options.chainId??receipt.body.chainId,market:options.market??receipt.body.market});
    return receipt;
}
export async function getPrivateStatus(options) {
    const receipt=await pinnedPost(options,'/status',{...marketScope(options.marketId),orderDigest:options.orderDigest},true);
    const body=authenticate({...options,receipt},'folio-private-status-v1');
    check(matchesScope(body,options) && body.orderDigest===options.orderDigest,'Wrong order digest.');
    return receipt;
}
export function initPrivateOperator(dir) {
    const info=initOperator(dir);
    const wallet=Wallet.createRandom();
    fs.writeFileSync(path.join(dir,'batch-signer.key'),wallet.privateKey,{flag:'wx',mode:0o600});
    fs.writeFileSync(path.join(dir,'queue.key'),randomBytes(32),{flag:'wx',mode:0o600});
    return {...info,operator:wallet.address};
}
function encrypted(key,context,value) {
    const iv=randomBytes(12), cipher=createCipheriv('aes-256-gcm',key,iv);
    cipher.setAAD(Buffer.from(context));
    const payload=Buffer.concat([cipher.update(JSON.stringify(value),'utf8'),cipher.final()]);
    return Buffer.concat([iv,cipher.getAuthTag(),payload]);
}
function decrypted(key,context,blob) {
    const data=Buffer.from(blob), decipher=createDecipheriv('aes-256-gcm',key,data.subarray(0,12));
    decipher.setAAD(Buffer.from(context));decipher.setAuthTag(data.subarray(12,28));
    return JSON.parse(Buffer.concat([decipher.update(data.subarray(28)),decipher.final()]).toString());
}
async function readVenue(net,head,name,args=[]) {
    const data=await net.rpc('eth_call',[{to:net.market,data:net.abi.encodeFunctionData(name,args)},head.number]);
    return net.abi.decodeFunctionResult(name,data)[0];
}
function evidence(net,tx,batchId,digest,order) {
    const logs=tx.logs.filter(l=>getAddress(l.address)===net.market).map(l=>net.abi.parseLog(l)).filter(Boolean);
    const batch=logs.find(l=>l.name==='PrivateBatch' && l.args.batchId===batchId);
    const entries=logs.filter(l=>l.name==='PrivateOrder' && l.args.batchId===batchId);
    const target=entries.filter(l=>l.args.digest===digest);
    check(batch && BigInt(entries.length)===batch.args.orders && target.length===1,'Missing batch settlement evidence.');
    const e=target[0].args;
    check(e.owner===order.owner && e.agent===order.agent && e.buy===order.buy && e.lots===BigInt(order.lots) &&
        e.filled<=e.lots && (!e.filled || (e.price===batch.args.price && (e.buy ? e.price<=BigInt(order.limitPrice) : e.price>=BigInt(order.limitPrice)))),'Settlement differs from signed limit order.');
    return {state:'included',outcome:e.filled===0n?'unfilled':e.filled===e.lots?'filled':'partially-filled',filled:String(e.filled),price:String(e.price),batchPrice:String(batch.args.price),matchedLots:String(batch.args.matchedLots),batchOrders:Number(batch.args.orders),blockNumber:tx.blockNumber,blockHash:tx.blockHash,txHash:tx.transactionHash};
}
export async function inspectPrivateSettlement({certificate,receipt,status,order,signature,local,rpc,txHash,chainId,market,marketId,runtimeHash}) {
    const manifest=local??{chainId,market,marketId,runtimeHash};
    const net=privateNetwork(manifest,rpc,true);
    check((marketId===undefined || net.marketId===marketScope(marketId).marketId) &&
        (market===undefined || net.market===getAddress(market)) && (chainId===undefined || net.chainId===chainId) &&
        (runtimeHash===undefined || net.runtimeHash===runtimeHash),'Settlement scope differs from the selected release.');
    const head=await net.snapshot();
    let body;
    if (receipt) {
        body=verifyPrivateReceipt({certificate,receipt,order,signature,chainId:net.chainId,market:net.market,...marketScope(net.marketId)});
        check(body.decision==='accepted','Invalid settlement lookup.');
    } else {
        // A signed status can locate onchain evidence if the initial admission reply was lost.
        // It cannot by itself prove a fill or substitute for an admission decision.
        body=authenticate({certificate,receipt:status},'folio-private-status-v1');
        const signed=instruction(net,order,signature);
        check(matchesScope(body,net) && body.orderDigest===signed.orderDigest &&
            body.batchId===signed.order.batchId && body.txHash===txHash,'Status does not match the settlement lookup.');
    }
    check(body.runtimeHash===net.runtimeHash && hashPattern.test(txHash),'Invalid settlement lookup.');
    const tx=await net.rpc('eth_getTransactionReceipt',[txHash]);
    if (!tx) return {state:'unobserved',txHash};
    check(getAddress(tx.to)===net.market && tx.transactionHash===txHash,'Unexpected settlement transaction.');
    const block=await net.rpc('eth_getBlockByNumber',[tx.blockNumber,false]);
    check(block?.hash===tx.blockHash && BigInt(block.number)<=BigInt(head.number),'Settlement is no longer canonical.');
    const rawTx=await net.rpc('eth_getTransactionByHash',[txHash]);
    const decoded=net.abi.parseTransaction({data:rawTx.input});
    if (decoded?.name==='cancelIntent') {
        const o=normalize(order);
        const matching=tx.logs.filter(log=>getAddress(log.address)===net.market).map(log=>net.abi.parseLog(log)).filter(Boolean)
            .some(event=>event.name==='IntentCancelled' && event.args.owner===o.owner && event.args.agent===o.agent && String(event.args.version)===o.version && String(event.args.nonce)===o.nonce);
        check(BigInt(tx.status)===1n && matching,'Missing cancellation of the signed nonce.');
        await net.canonical(head);
        return {state:'cancelled',txHash,blockNumber:tx.blockNumber,blockHash:tx.blockHash};
    }
    const settler=getAddress(await readVenue(net,head,'operator'));
    check(decoded && decoded.args[0]===body.batchId && decoded.args[1].some(entry=>TypedDataEncoder.hash(domain(net),types,entry.order.toObject())===body.orderDigest),'Transaction belongs to another instruction.');
    if (decoded.name==='executeAuthorizedBatch') {
        const authorization={batchId:body.batchId,ordersHash:ordersHash(decoded.args[1])};
        check(verifyTypedData(domain(net),batchTypes,authorization,decoded.args[2])===settler,'Wrong batch authorization.');
    } else check(decoded.name==='executeBatch' && getAddress(tx.from)===settler,'Wrong settlement origin.');
    if (BigInt(tx.status)===0n) {
        return {state:'reverted',txHash,blockHash:tx.blockHash};
    }
    const result=evidence(net,tx,body.batchId,body.orderDigest,normalize(order));
    await net.canonical(head);
    return result;
}

const stockTokenAbi=new Interface(['function decimals() view returns(uint8)']);
const publicAbi=new Interface(['function owner() view returns(address)','function policyVersion() view returns(uint64)','function policy() view returns(address,uint128,uint128,uint128,uint16,uint64)',
    'function usageDay() view returns(uint64)','function dailyUsed() view returns(uint128)','function lifetimeUsed() view returns(uint128)',
    'function highWatermark() view returns(uint128)','function valuation() view returns(uint64,uint128)']);
async function publicRead(net,head,contract,iface,name,args=[]) {
    const raw=await net.rpc('eth_call',[{to:contract,data:iface.encodeFunctionData(name,args)},head.number]);
    return iface.decodeFunctionResult(name,raw);
}
// Pre-close reads contain public account identifiers only. Price, side, quantity, signature,
// order digest and private batch ID never appear in a pre-close RPC request.
const holderConfigFile=process.env.NEWLEAF_HOLDER_CONFIG || '/var/lib/newleaf-ely-public/holder-utility.json';
function readHolderConfig(file) {
    try {return {...holderUtility,...JSON.parse(fs.readFileSync(file,'utf8'))};}
    catch {return holderUtility;}
}
async function assessHolder(net,head,principal,risk,config) {
    if (!isTokenConfigured(config)) return assignHolderTier(0n,config);
    try {
        // A registered risk account signs through its agent, but its owning wallet qualifies for the tier.
        const [wallet]=risk?await publicRead(net,head,principal,publicAbi,'owner'):[principal];
        const call=tokenBalanceCall(wallet,config);
        const raw=await net.rpc('eth_call',[{to:call.to,data:call.data},head.number]);
        return assignHolderTier(decodeTokenBalance(raw),config);
    } catch {
        return {...assignHolderTier(0n,config),balance:null};
    }
}
async function validateIntake(net,head,o,config) {
    if (o.lots==='0' || o.limitPrice==='0') return {reason:'INVALID_ORDER'};
    if (BigInt(o.expiry)<=BigInt(head.timestamp)) return {reason:'EXPIRED'};
    const query=(name,args)=>publicRead(net,head,net.market,net.abi,name,args);
    const [[risk],[used],funds]=await Promise.all([query('riskAccount',[o.owner]),query('usedNonce',[o.owner,o.agent,o.version,o.nonce]),query('balanceOf',[o.owner])]);
    const holderCheck=assessHolder(net,head,o.owner,risk,config);
    if (used) return {reason:'NONCE_USED',holder:await holderCheck};
    const lots=BigInt(o.lots),price=BigInt(o.limitPrice);
    const [precision]=net.marketId && !o.buy ? await publicRead(net,head,net.marketId,stockTokenAbi,'decimals') : [18n];
    check(precision===8n || precision===18n,'Unsupported stock token precision.');
    if (o.buy ? funds[1]<lots*price : funds[0]<lots*10n**precision)
        return {reason:'INSUFFICIENT_BALANCE',holder:await holderCheck};
    if (!risk) {
        const [[version,buy,expiry,perOrder,total,spent,reserved],holder]=await Promise.all([
            query('mandateOf',[o.owner,o.agent]),holderCheck]);
        if (String(version)!==o.version || !version) return {reason:'GRANT_CHANGED',holder};
        if (expiry<=BigInt(head.timestamp)) return {reason:'EXPIRED',holder};
        if (buy!==o.buy) return {reason:'WRONG_SIDE',holder};
        const charge=buy?lots*price:lots;
        if (charge>perOrder || spent+reserved+charge>total) return {reason:'CAP_EXCEEDED',holder};
        return {reason:'OK',holder};
    }
    const [[version],policy,[usedDay],[dailyUsed],[lifetime],[peak],holder]=await Promise.all([
        ...['policyVersion','policy','usageDay','dailyUsed','lifetimeUsed','highWatermark'].map(n=>publicRead(net,head,o.owner,publicAbi,n)),
        holderCheck]);
    if (String(version)!==o.version || policy[0]!==o.agent) return {reason:'GRANT_CHANGED',holder};
    if (policy[5]<=BigInt(head.timestamp)) return {reason:'EXPIRED',holder};
    let valuation;
    try {valuation=await publicRead(net,head,o.owner,publicAbi,'valuation');}
    catch(error) {
        if(!isReferenceUnavailable(error) || !await referenceUnavailable(net,head))throw error;
    }
    const [mark,equity]=valuation??[price,0n],charge=lots*(mark>price?mark:price);
    const [,per,dailyCap,lifeCap,drawdown]=policy;
    if (valuation && o.buy && peak>equity && (peak-equity)*10000n>=peak*drawdown) return {reason:'DRAWDOWN',holder};
    const usedToday=usedDay===BigInt(head.timestamp)/86400n?dailyUsed:0n;
    return {reason:charge>per || usedToday+charge>dailyCap || lifetime+charge>lifeCap ? 'CAP_EXCEEDED':'OK',holder};
}

export async function referenceOrderEligible(net,head,entry) {
    const signed=instruction(net,entry.order,entry.signature);
    return (await validateIntake(net,head,signed.order,holderUtility)).reason==='OK';
}


export async function startPrivateOperator({stateDir,local,rpc,port=0,allowRelay=false,mainnet=false,broadcastMainnet=false,privateSpool,referenceDemandDir,admissionGuard=sharedAdmissionGuard,holderConfigPath=holderConfigFile}) {
    if(mainnet) requireDeploymentReady();
    safeDirectory(stateDir);
    const secret=name=>{
        const f=path.join(stateDir,name), st=fs.lstatSync(f);
        check(st.isFile() && st.uid===process.getuid() && !(st.mode&0o077),'Unsafe operator key file.');
        return fs.readFileSync(f);
    };
    const cert=fs.readFileSync(path.join(stateDir,'operator.crt')), key=secret('operator.key'), storageKey=secret('queue.key');
    const signer=new Wallet(secret('batch-signer.key').toString().trim());
    const manifest=typeof local==='object'?local:JSON.parse(fs.readFileSync(local,'utf8'));
    const net=privateNetwork(local,rpc,mainnet);
    net.referenceType=manifest.referenceType;
    if(referenceDemandDir) {
        const st=fs.lstatSync(referenceDemandDir);
        check(st.isDirectory() && st.uid===process.getuid() && !(st.mode&0o027),'Unsafe reference demand directory.');
    }
    check(mainnet===(net.chainId===ELY_CHAIN_ID) && (!broadcastMainnet || mainnet) && (!mainnet || !allowRelay),'Conflicting ELY settlement mode.');
    const direct=mainnet ? broadcastMainnet : allowRelay;
    check(!(direct && privateSpool),'Choose either sponsored settlement or direct gas spending.');
    if (privateSpool) for (const dir of [privateSpool,path.join(privateSpool,'jobs'),path.join(privateSpool,'results')]) safeDirectory(dir);
    const settleEnabled=direct || !!privateSpool;
    const certId=new X509Certificate(cert).fingerprint256;
    if (mainnet) {
        check(getAddress(manifest.operator)===signer.address && manifest.runtimeHash===net.runtimeHash,'Production binding mismatch.');
        const pin=manifest.certificateFingerprint??(manifest.certificate && new X509Certificate(manifest.certificate).fingerprint256);
        check(pin===certId,'Production operator certificate pin mismatch.');
    }
    const head=await net.snapshot();
    check(getAddress(await readVenue(net,head,'operator'))===signer.address,'Wrong settlement signer.');
    const scope={chainId:net.chainId,market:net.market,...marketScope(net.marketId),runtimeHash:net.runtimeHash,settler:signer.address,operator:certId};
    function attest(format,fields) {
        const body={format,...scope,...fields};
        return {body,signature:sign('sha256',message(body),key).toString('base64')};
    }
    const db=new DatabaseSync(path.join(stateDir,'private-batches.sqlite'));
    const limits=admissionGuard.limits;
    const rejected=createRejectionCache(limits.rejectionCacheEntries,limits.rejectionTtlMs);
    const windows=new Map();
    function storageRoom(reserve=65536) {
        const file=path.join(stateDir,'private-batches.sqlite');
        const size=['','-journal','-wal'].reduce((sum,suffix)=>{
            try{return sum+fs.statSync(file+suffix).size;}catch(error){if(error.code==='ENOENT')return sum;throw error;}
        },0);
        const disk=fs.statfsSync(stateDir);
        return size+reserve+limits.settlementReserveBytes<=limits.maxDatabaseBytes && disk.bavail*disk.bsize>=limits.minFreeBytes;
    }
    function trimRejections() {
        db.prepare('DELETE FROM rejections WHERE expires<=?').run(Date.now());
        db.prepare('DELETE FROM rejections WHERE digest NOT IN (SELECT digest FROM rejections ORDER BY expires DESC,digest LIMIT ?)').run(limits.durableRejections);
    }
    try {
        db.exec(`PRAGMA locking_mode=EXCLUSIVE; PRAGMA synchronous=FULL; PRAGMA fullfsync=ON; BEGIN EXCLUSIVE;
            CREATE TABLE IF NOT EXISTS binding (id INTEGER PRIMARY KEY CHECK(id=1),value TEXT);
            CREATE TABLE IF NOT EXISTS batches (id TEXT PRIMARY KEY,opens INTEGER,closes INTEGER,state TEXT,sealed INTEGER,raw BLOB,hash TEXT,cost TEXT,signed INTEGER,blockhash TEXT);
            CREATE TABLE IF NOT EXISTS orders (digest TEXT PRIMARY KEY,batch TEXT,noncekey TEXT,decision TEXT,receipt TEXT,payload BLOB,state TEXT,reason TEXT);
            CREATE UNIQUE INDEX IF NOT EXISTS order_nonce ON orders(noncekey) WHERE decision='accepted';
            CREATE INDEX IF NOT EXISTS batch_orders ON orders(batch);
            CREATE INDEX IF NOT EXISTS batch_window ON batches(state,closes);
            CREATE TABLE IF NOT EXISTS cancellations(digest TEXT PRIMARY KEY,hash TEXT,blockhash TEXT,height TEXT);
            CREATE TABLE IF NOT EXISTS rejections(digest TEXT PRIMARY KEY,receipt TEXT NOT NULL,expires INTEGER NOT NULL);
            CREATE INDEX IF NOT EXISTS rejection_expiry ON rejections(expires);
            COMMIT;`);
        const binding=canonicalJson(scope);
        db.prepare('INSERT OR IGNORE INTO binding VALUES(1,?)').run(binding);
        check(db.prepare('SELECT value FROM binding').get().value===binding,'Operator DB belongs to another deployment or key.');
        // Accepted receipts remain durable. Legacy rejection/empty-window history
        // is not an unbounded audit log for unauthenticated traffic.
        for(const row of db.prepare("SELECT digest,receipt FROM orders WHERE decision='rejected' AND reason NOT IN ('UNKNOWN_BATCH','WINDOW_CLOSED') ORDER BY rowid DESC LIMIT ?").all(limits.durableRejections)) {
            const receipt=JSON.parse(row.receipt),expires=receipt.body.decidedAt+limits.rejectionTtlMs;
            if(expires>Date.now())db.prepare('INSERT OR IGNORE INTO rejections VALUES(?,?,?)').run(row.digest,row.receipt,expires);
        }
        db.prepare("DELETE FROM orders WHERE decision='rejected'").run();
        db.prepare('DELETE FROM batches WHERE raw IS NULL AND NOT EXISTS(SELECT 1 FROM orders WHERE batch=batches.id)').run();
        trimRejections();
    } catch(e) {db.close();throw e;}
    const batch=id=>db.prepare('SELECT * FROM batches WHERE id=?').get(id)??windows.get(id);
    const get=d=>{
        const accepted=db.prepare('SELECT * FROM orders WHERE digest=?').get(d);
        if(accepted)return accepted;
        const receipt=rejected.get(d)??JSON.parse(db.prepare('SELECT receipt FROM rejections WHERE digest=? AND expires>?').get(d,Date.now())?.receipt??'null');
        return receipt?{digest:d,batch:receipt.body.batchId,decision:'rejected',receipt:JSON.stringify(receipt),state:'rejected',reason:receipt.body.reason}:null;
    };
    function rememberRejection(receipt,durable) {
        rejected.set(receipt.body.orderDigest,receipt);
        if(!durable || !storageRoom(4096))return;
        db.exec('BEGIN IMMEDIATE');
        try {
            trimRejections();
            db.prepare('DELETE FROM rejections WHERE digest IN (SELECT digest FROM rejections ORDER BY expires,digest LIMIT MAX(0,(SELECT COUNT(*) FROM rejections)-?+1))').run(limits.durableRejections);
            db.prepare('INSERT OR REPLACE INTO rejections VALUES(?,?,?)').run(receipt.body.orderDigest,JSON.stringify(receipt),Date.now()+limits.rejectionTtlMs);
            db.exec('COMMIT');
        } catch(error){db.exec('ROLLBACK');throw error;}
    }
    const rows=id=>db.prepare("SELECT * FROM orders WHERE batch=? AND decision='accepted' ORDER BY rowid").all(id);
    let referenceDemandAt=0;
    function referenceDemand(until,requests,b) {
        if(!referenceDemandDir || net.referenceType!=='hypercore-spot-v1')return;
        const file=path.join(referenceDemandDir,net.marketId.toLowerCase()+'.json');
        if(!until || until<=Date.now()){fs.rmSync(file,{force:true});referenceDemandAt=0;return;}
        if(Date.now()-referenceDemandAt<5000 && fs.existsSync(file))return;
        const issuedAt=Date.now(),temp=file+'.tmp';
        fs.writeFileSync(temp,JSON.stringify(attest('remo-reference-demand-v1',{issuedAt,expiresAt:Math.min(issuedAt+30_000,until),
            batchId:b.id,closesAt:b.closes,sealedAt:b.sealed,requests})),{mode:0o640});
        fs.chmodSync(temp,0o640);fs.renameSync(temp,file);
        referenceDemandAt=issuedAt;
    }
    function seal(now=Date.now()) {
        db.prepare("UPDATE batches SET state='sealed',sealed=? WHERE state='open' AND closes<=?").run(now,now);
        for(const [id,b] of windows)if(b.closes<now-5000 && !inFlight.has(id))windows.delete(id);
    }
    function challenge(upcoming=false) {
        idleUntil=0;
        const now=Date.now();seal(now);
        const target=now+(upcoming?3000:0);
        let b=db.prepare("SELECT * FROM batches WHERE state='open' AND opens<=? AND closes>? ORDER BY closes LIMIT 1").get(target,target);
        b??=[...windows.values()].find(row=>row.opens<=target && row.closes>target);
        if(!b) {
            let opens=Math.max(now,db.prepare("SELECT MAX(closes) AS last FROM batches WHERE state='open'").get().last??now,
                ...[...windows.values()].map(row=>row.closes));
            while(opens<=target) {
                const id='0x'+randomBytes(32).toString('hex');
                const closes=opens+randomInt(500,701);
                windows.set(id,{id,opens,closes,state:'open',sealed:null});
                if(closes>target) b=batch(id);
                opens=closes;
            }
        }
        return attest('folio-private-challenge-v1',{batchId:b.id,opensAt:b.opens,closesAt:b.closes,...(upcoming?{issuedAt:now}:{})});
    }
    const inFlight=new Map();
    async function admit({order:input,signature},arrivedAt) {
        let intent;
        try {intent=instruction(net,input,signature);} catch {return [400,{error:'INVALID_SIGNED_ORDER'}];}
        const {order,orderDigest}=intent;
        const prior=get(orderDigest);
        if (prior) return [200,JSON.parse(prior.receipt)];
        if(!admissionGuard.principal('agent:'+order.agent))
            return [429,{error:'RATE_LIMITED'}];
        const b=batch(order.batchId);
        let reason=!b?'UNKNOWN_BATCH':arrivedAt>=b.closes || arrivedAt<b.opens || b.state!=='open'?'WINDOW_CLOSED':'OK';
        const nonceKey=canonicalJson([order.owner,order.agent,order.version,order.nonce]);
        let observed=null;
        inFlight.set(order.batchId,(inFlight.get(order.batchId)??0)+1);
        try {
            let holder=null;
            const holderConfig=readHolderConfig(holderConfigPath);
            if (reason==='OK') {
                observed=await net.snapshot();
                try {
                    const verdict=await validateIntake(net,observed,order,holderConfig);
                    reason=verdict.reason;
                    holder=verdict.holder;
                } catch(e) {if (!e.executionRevert) throw e;reason='POLICY_UNAVAILABLE';}
                await net.canonical(observed);
                if(reason==='OK' && !admissionGuard.principal('owner:'+order.owner))return [429,{error:'RATE_LIMITED'}];
            }
            // All inbound reads completed. The remaining synchronous section atomically
            // selects the first accepted use of a scoped nonce and commits its receipt.
            const concurrent=get(orderDigest);
            if (concurrent) return [200,JSON.parse(concurrent.receipt)];
            if (reason==='OK' && db.prepare("SELECT 1 FROM orders WHERE noncekey=? AND decision='accepted'").get(nonceKey)) reason='NONCE_CONFLICT';
            if (reason==='OK' && rows(b.id).length>=32) reason='BATCH_FULL';
            if(reason==='OK') {
                const pendingRows=db.prepare("SELECT noncekey FROM orders o JOIN batches b ON b.id=o.batch WHERE o.decision='accepted' AND o.state='queued' AND b.state IN ('open','sealed','submitted','sponsored') LIMIT ?").all(limits.maxPendingOrders+1);
                if(pendingRows.length>=limits.maxPendingOrders || pendingRows.filter(row=>JSON.parse(row.noncekey)[0]===order.owner).length>=limits.maxPrincipalPendingOrders)reason='QUEUE_FULL';
                else if(!storageRoom())reason='STORAGE_BUSY';
            }
            const decision=reason==='OK'?'accepted':'rejected';
            const receipt=attest('folio-private-decision-v1',{decision,reason,orderDigest,batchId:order.batchId,opensAt:b?.opens??null,closesAt:b?.closes??null,arrivedAt,decidedAt:Date.now(),observedBlock:observed?.number??null,observedBlockHash:observed?.hash??null,observedAt:observed?Number(BigInt(observed.timestamp)):null,...(holder?holderReceiptFields(holder):{})});
            if(decision==='accepted') {
                db.exec('BEGIN IMMEDIATE');
                try {
                    const now=Date.now(),closed=now>=b.closes;
                    db.prepare('INSERT OR IGNORE INTO batches(id,opens,closes,state,sealed) VALUES(?,?,?,?,?)').run(b.id,b.opens,b.closes,closed?'sealed':'open',closed?now:null);
                    db.prepare('INSERT INTO orders VALUES(?,?,?,?,?,?,?,?)').run(orderDigest,order.batchId,nonceKey,decision,JSON.stringify(receipt),encrypted(storageKey,orderDigest,{order,signature}),'queued',reason);
                    db.exec('COMMIT');windows.delete(b.id);idleUntil=0;
                }catch(error){db.exec('ROLLBACK');throw error;}
            } else rememberRejection(receipt,observed!==null);
            return [200,receipt];
        } finally {const n=inFlight.get(order.batchId)-1;if (n) inFlight.set(order.batchId,n);else inFlight.delete(order.batchId);}
    }
    async function status(digest) {
        idleUntil=0;
        const r=get(digest);
        if (!r) return [404,{error:'UNKNOWN_ORDER'}];
        if(r.decision==='rejected') {
            const receipt=JSON.parse(r.receipt).body;
            return [200,attest('folio-private-status-v1',{orderDigest:digest,batchId:r.batch,state:'rejected',reason:r.reason,
                opensAt:receipt.opensAt,closesAt:receipt.closesAt,sealedAt:null,txHash:null})];
        }
        seal();const b=batch(r.batch);
        let state=r.state==='queued'?b.state:r.state;
        let detail={};
        if (r.state==='excluded') {
            const cancellation=db.prepare('SELECT * FROM cancellations WHERE digest=?').get(digest);
            if (cancellation && (await net.rpc('eth_getBlockByNumber',[cancellation.height,false]))?.hash===cancellation.blockhash) {
                state='cancelled';
                detail={txHash:cancellation.hash,blockHash:cancellation.blockhash,blockNumber:cancellation.height,reason:'NONCE_CANCELLED'};
            }
        }
        if (r.state==='queued' && b.hash) {
            const mined=await net.rpc('eth_getTransactionReceipt',[b.hash]);
            if (mined && (await net.rpc('eth_getBlockByNumber',[mined.blockNumber,false]))?.hash===mined.blockHash) {
                if (BigInt(mined.status)===0n) state='reverted';
                else {
                    detail=evidence(net,mined,b.id,r.digest,decrypted(storageKey,r.digest,r.payload).order);
                    state=detail.state;
                    const {feeBps}=JSON.parse(r.receipt).body;
                    if (state==='included' && Number.isInteger(feeBps) && feeBps>=0 && feeBps<=10_000)
                        detail.feeEstimateMicros=String(feeOnFilledNotional(detail.filled,detail.price,feeBps));
                }
            } else {
                state='submitted';
                if (b.state==='included' || b.state==='reverted') {
                    const sponsoredTx=typeof decrypted(storageKey,b.id,b.raw)==='object';
                    db.prepare('UPDATE batches SET state=?,blockhash=NULL WHERE id=?').run(sponsoredTx?'sponsored':'submitted',b.id);
                }
            }
        }
        return [200,attest('folio-private-status-v1',{orderDigest:digest,batchId:r.batch,state,reason:r.reason,opensAt:b?.opens??null,closesAt:b?.closes??null,sealedAt:b?.sealed??null,txHash:r.state==='queued'?b.hash:null,...detail})];
    }
    function spoolPath(folder,id) {return path.join(privateSpool,folder,jobName(net.market,id,net.marketId));}
    function publishJob(id,job) {
        const dest=spoolPath('jobs',id),data=JSON.stringify(job);
        if (fs.existsSync(dest)) {check(fs.readFileSync(dest,'utf8')===data,'Conflicting sponsor job.');return;}
        const temp=dest+'.'+randomBytes(8).toString('hex')+'.tmp';
        const fd=fs.openSync(temp,'wx',0o600);
        try {fs.writeFileSync(fd,data);fs.fsyncSync(fd);} finally {fs.closeSync(fd);}
        try {fs.linkSync(temp,dest);} finally {fs.unlinkSync(temp);}
        const parent=fs.openSync(path.dirname(dest),'r');try {fs.fsyncSync(parent);} finally {fs.closeSync(parent);}
    }
    async function sponsored(b) {
        const job=decrypted(storageKey,b.id,b.raw);
        const requests=job.entries.filter(entry=>Number(entry.order.expiry)*1000>Date.now());
        referenceDemand(requests.reduce((until,entry)=>Math.max(until,Number(entry.order.expiry)*1000),0),requests,b);
        publishJob(b.id,job);
        const file=spoolPath('results',b.id);
        if (!fs.existsSync(file)) return;
        const st=fs.lstatSync(file);
        check(st.isFile() && st.uid===process.getuid() && !(st.mode&0o077) && st.size<100000,'Unsafe sponsor result.');
        const result=JSON.parse(fs.readFileSync(file,'utf8'));
        check(result.format==='folio-sponsor-result-v1' && result.chainId===net.chainId && getAddress(result.market)===net.market && result.marketId===net.marketId && result.batchId===b.id,'Wrong sponsor result.');
        const expected=net.abi.encodeFunctionData('executeAuthorizedBatch',[b.id,job.entries,job.operatorSignature]);
        for (const hash of [...new Set([result.txHash,...(result.hashes??[])])].filter(x=>hashPattern.test(x))) {
            const tx=await net.rpc('eth_getTransactionByHash',[hash]);
            if (!tx || tx.hash!==hash || !tx.to || getAddress(tx.to)!==net.market || tx.input!==expected || BigInt(tx.value)!==0n) continue;
            const mined=await net.rpc('eth_getTransactionReceipt',[hash]);
            if (!mined || (await net.rpc('eth_getBlockByNumber',[mined.blockNumber,false]))?.hash!==mined.blockHash) {
                db.prepare("UPDATE batches SET hash=? WHERE id=?").run(hash,b.id);continue;
            }
            if (BigInt(mined.status)===1n) for (const e of job.entries) evidence(net,mined,b.id,TypedDataEncoder.hash(domain(net),types,e.order),e.order);
            db.prepare('UPDATE batches SET hash=?,blockhash=?,state=? WHERE id=?').run(hash,mined.blockHash,BigInt(mined.status)===1n?'included':'reverted',b.id);
            return;
        }
        if (['excluded','nonce-consumed'].includes(result.state) && !b.hash) {
            db.prepare("UPDATE batches SET state=? WHERE id=?").run('sponsor-'+result.state,b.id);
        }
    }
    async function settle(b) {
        const entries=b.raw ? null : rows(b.id).filter(row=>row.state==='queued');
        if (entries && !entries.length) {db.prepare("UPDATE batches SET state='empty' WHERE id=?").run(b.id);return;}
        const h=await net.snapshot();
        if (b.raw) {
            const raw=decrypted(storageKey,b.id,b.raw);
            const mined=await net.rpc('eth_getTransactionReceipt',[b.hash]);
            if (mined && (await net.rpc('eth_getBlockByNumber',[mined.blockNumber,false]))?.hash===mined.blockHash) {
                db.prepare("UPDATE batches SET state=?,blockhash=? WHERE id=?").run(BigInt(mined.status)===1n?'included':'reverted',mined.blockHash,b.id);
                return;
            }
            if (direct && !(await net.rpc('eth_getTransactionByHash',[b.hash]))) {
                const result=await net.rpc('eth_sendRawTransaction',[raw]); check(result===b.hash,'Unexpected settlement hash.');
            }
            return;
        }
        if(await referenceUnavailable(net,h)) {
            let eligible=0,until=0;const exclusions=[],requests=[];
            for(const row of entries) {
                const entry=decrypted(storageKey,row.digest,row.payload),{order}=entry;
                const verdict=await validateIntake(net,h,order,readHolderConfig(holderConfigPath));
                if(verdict.reason==='OK'){eligible++;until=Math.max(until,Number(order.expiry)*1000);requests.push(entry);}
                else exclusions.push([verdict.reason,row.digest]);
            }
            await net.canonical(h);
            db.exec('BEGIN IMMEDIATE');
            try {
                for(const [reason,digest] of exclusions)db.prepare("UPDATE orders SET state='excluded',reason=? WHERE digest=?").run(reason,digest);
                if(!eligible)db.prepare("UPDATE batches SET state='excluded' WHERE id=?").run(b.id);
                db.exec('COMMIT');
            } catch(error) {db.exec('ROLLBACK');throw error;}
            referenceDemand(until,requests,b);
            return {waitingReference:eligible>0};
        }
        const selected=[],excluded=[],cancellations=[];
        for (const row of entries) {
            const entry=decrypted(storageKey,row.digest,row.payload);
            try {
                // Only sealed batch contents can reach a node, including during simulation.
                const digest=await readVenue(net,h,'checkOrder',[entry.order,entry.signature]);
                check(digest===row.digest,'Market returned another digest.');
                const probe=net.abi.encodeFunctionData('executeBatch',[b.id,[...selected,entry]]);
                await net.rpc('eth_call',[{from:signer.address,to:net.market,data:probe},h.number]);
                selected.push(entry);
            } catch(e) {
                if (!e.executionRevert) throw e;
                excluded.push(row.digest);
                const o=entry.order;
                if (await readVenue(net,h,'usedNonce',[o.owner,o.agent,o.version,o.nonce])) {
                    const logs=await net.rpc('eth_getLogs',[{address:net.market,fromBlock:JSON.parse(row.receipt).body.observedBlock,toBlock:h.number,topics:net.abi.encodeFilterTopics('IntentCancelled',[o.owner,o.agent])}]);
                    const cancel=logs.find(l=>{const a=net.abi.parseLog(l)?.args;return a && String(a.version)===o.version && String(a.nonce)===o.nonce;});
                    if (cancel) cancellations.push([row.digest,cancel.transactionHash,cancel.blockHash,cancel.blockNumber]);
                }
            }
        }
        await net.canonical(h);
        let raw=null, hash=null,cost=0n,job=null;
        if (selected.length && privateSpool) {
            check(b.sealed>=b.closes && Date.now()>=b.closes,'Cannot publish an open batch.');
            const operatorSignature=await signer.signTypedData(domain(net),batchTypes,{batchId:b.id,ordersHash:ordersHash(selected)});
            job={format:'folio-sealed-sponsor-v1',chainId:net.chainId,market:net.market,...marketScope(net.marketId),runtimeHash:net.runtimeHash,batchId:b.id,closesAt:b.closes,sealedAt:b.sealed,entries:selected,operatorSignature};
        } else if (selected.length) {
            const data=net.abi.encodeFunctionData('executeBatch',[b.id,selected]);
            const call={from:signer.address,to:net.market,data};
            const [next,estimate,quote,balance]=await Promise.all([net.rpc('eth_getTransactionCount',[signer.address,'pending']),net.rpc('eth_estimateGas',[call]),net.rpc('eth_gasPrice'),net.rpc('eth_getBalance',[signer.address,'pending'])]);
            const nonce=Number(BigInt(next)),base=BigInt(h.baseFeePerGas??0),priority=BigInt(quote)>base?BigInt(quote)-base:1n;
            const maxFeePerGas=base*2n+priority,gasLimit=(BigInt(estimate)*12n+9n)/10n;
            cost=gasLimit*maxFeePerGas;
            const dayCost=db.prepare('SELECT cost FROM batches WHERE signed>=?').all(Date.now()-86400000).reduce((sum,r)=>sum+BigInt(r.cost),0n);
            check(Number.isSafeInteger(nonce) && gasLimit<=5_000_000n && maxFeePerGas<=2_000_000_000n && cost<=2_000_000_000_000_000n && cost+dayCost<=10_000_000_000_000_000n && BigInt(balance)>=cost,'Settlement gas budget unavailable.');
            raw=await signer.signTransaction({type:2,chainId:net.chainId,to:net.market,nonce,gasLimit,maxFeePerGas,maxPriorityFeePerGas:priority,data});
            hash=Transaction.from(raw).hash;
        }
        db.exec('BEGIN IMMEDIATE');
        try {
            for (const c of cancellations) db.prepare('INSERT OR REPLACE INTO cancellations VALUES(?,?,?,?)').run(...c);
            for (const digest of excluded) db.prepare("UPDATE orders SET state='excluded',reason='SETTLEMENT_CHECK_FAILED' WHERE digest=?").run(digest);
            db.prepare('UPDATE batches SET state=?,raw=?,hash=?,cost=?,signed=? WHERE id=?').run(job?'sponsored':raw?'submitted':'excluded',job||raw?encrypted(storageKey,b.id,job??raw):null,hash,String(cost),raw||job?Date.now():null,b.id);
            db.exec('COMMIT');
        } catch(e) {db.exec('ROLLBACK');throw e;}
        if (job) {
            referenceDemand(selected.reduce((until,entry)=>Math.max(until,Number(entry.order.expiry)*1000),0),selected,b);
            publishJob(b.id,job);
        }
        if (raw) check(await net.rpc('eth_sendRawTransaction',[raw])===hash,'Unexpected settlement hash.');
    }
    let stopped=false,busy=null,nextTry=0,sponsorCheck=0,sponsorCursor=0,idleUntil=0;
    function tick() {
        if (stopped || Date.now()<idleUntil) return;
        seal();
        if (!settleEnabled || busy || Date.now()<nextTry) return;
        const b=db.prepare("SELECT * FROM batches WHERE state IN ('sealed','submitted') ORDER BY opens LIMIT 1").get();
        if (privateSpool && Date.now()>=sponsorCheck) {
            const waiting=db.prepare("SELECT * FROM batches WHERE state='sponsored' ORDER BY opens").all();
            sponsorCheck=Date.now()+250;
            if (waiting.length) {busy=sponsored(waiting[sponsorCursor++%waiting.length]).catch(()=>{sponsorCheck=Date.now()+1000;}).finally(()=>{busy=null;});return;}
        }
        if (!b) {
            if (!db.prepare("SELECT 1 FROM batches WHERE state IN ('open','sponsored') LIMIT 1").get()) idleUntil=Date.now()+5000;
            return;
        }
        if (inFlight.has(b.id)) return;
        busy=settle(b).then(result=>{nextTry=Date.now()+(result?.waitingReference?3000:b.raw?250:0);},()=>{nextTry=Date.now()+3000;}).finally(()=>{busy=null;});
    }
    const timer=setInterval(tick,25);timer.unref();
    let pending=0;
    const server=https.createServer({key,cert,minVersion:'TLSv1.3',handshakeTimeout:6000,requestTimeout:10000,headersTimeout:8000},async(req,res)=>{
        const reply=(code,data)=>res.writeHead(code,{'content-type':'application/json','cache-control':'no-store'}).end(JSON.stringify(data));
        if (req.method!=='POST' || !['/challenge','/order','/status'].includes(req.url)) return reply(404,{error:'UNKNOWN_ROUTE'});
        const releaseRequest=admissionGuard.enter(req.url.slice(1));
        if(!releaseRequest){res.setHeader('retry-after','1');return reply(429,{error:'RATE_LIMITED'});}
        if (pending>=64){releaseRequest();return reply(503,{error:'BUSY'});}
        pending++;
        try {
            let data;
            try {data=JSON.parse(await boundedBody(req));check(data&&typeof data==='object','Bad request.');}
            catch {return reply(400,{error:'INVALID_REQUEST'});}
            if (data.marketId!==net.marketId) return reply(400,{error:'WRONG_MARKET'});
            if (req.url==='/challenge') reply(200,challenge(data.upcoming===true));
            else if (req.url==='/order') reply(...await admit(data,Date.now()));
            else if (typeof data.orderDigest==='string' && hashPattern.test(data.orderDigest)) reply(...await status(data.orderDigest));
            else reply(400,{error:'INVALID_DIGEST'});
        } catch {reply(503,{error:'TEMPORARILY_UNAVAILABLE'});}
        finally {pending--;releaseRequest();}
    });
    server.maxRequestsPerSocket=4;
    server.keepAliveTimeout=5000;
    server.setTimeout(20000);
    try {await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(port,'127.0.0.1',resolve);});}
    catch(e) {clearInterval(timer);db.close();throw e;}
    async function close() {
        stopped=true;clearInterval(timer);
        await new Promise(resolve=>server.close(resolve));await busy;db.close();
    }
    return {server,url:'https://127.0.0.1:'+server.address().port,certificate:cert,close};
}

if (process.argv[1] && path.resolve(process.argv[1])===script) {
    try {
        const {values,positionals}=parseArgs({allowPositionals:true,options:{'state-dir':{type:'string'},local:{type:'string'},rpc:{type:'string'},port:{type:'string'},'private-spool':{type:'string'},'settle-local':{type:'boolean'},mainnet:{type:'boolean'},'broadcast-mainnet':{type:'boolean'}}});
        const dir=values['state-dir'];
        if (positionals[0]==='init') console.log(JSON.stringify(initPrivateOperator(dir)));
        else if (positionals[0]==='serve') {
            const service=await startPrivateOperator({stateDir:dir,local:values.local,rpc:values.rpc,port:Number(values.port??19443),allowRelay:!!values['settle-local'],mainnet:!!values.mainnet,broadcastMainnet:!!values['broadcast-mainnet'],privateSpool:values['private-spool']});
            console.log(JSON.stringify({url:service.url,settlementEnabled:!!(values['settle-local']||values['broadcast-mainnet']||values['private-spool'])}));
            for (const signal of ['SIGINT','SIGTERM']) process.once(signal,()=>{void service.close();});
        } else throw Error('Use init --state-dir NEW_DIR or serve --state-dir DIR --local RELEASE_JSON --rpc URL [--port PORT] [--settle-local].');
    } catch(e) {console.error(e.message);process.exitCode=1;}
}

