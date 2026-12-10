// Node-only private order signer. The RPC path performs reads. Settlement is submitted by the operator.
import fs from 'node:fs';
import {Agent as HttpsAgent} from 'node:https';
import {setTimeout as delay} from 'node:timers/promises';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {createHash,X509Certificate} from 'node:crypto';
import {Interface,TypedDataEncoder,getAddress,keccak256,verifyTypedData} from '../app/vendor/ethers-6.17.0.js';
import {venueInterface,venueDomain,marketScope} from '../app/private-hub-scope.js';
import {activePrivateMarkets,privateStockSymbol} from '../app/private-market-config.js';
import {chainId as ELY_CHAIN_ID, rpcUrl as ELY_RPC_URL} from '../app/chain-config.js';
import {check,uint64,requestId,withSessionState,sessionSigner} from './session_state.mjs';
import {isReferenceUnavailable,referenceUnavailable} from './reference_policy.mjs';

import {dailySchema,nextDue,changeBinding,isStrategyOrder,listStrategies,modifyStrategy,tickStrategy} from './daily_strategy.mjs';

const script=fileURLToPath(import.meta.url);
const root=path.dirname(path.dirname(script));
const mainRpc=ELY_RPC_URL;
export const privateOrderTypes={Order:[
    ['owner','address'],['agent','address'],['buy','bool'],['lots','uint64'],['limitPrice','uint64'],
    ['version','uint64'],['nonce','uint64'],['expiry','uint64'],['batchId','bytes32']
].map(([name,type])=>({name,type}))};
const abi=new Interface([
    'function operator() view returns(address)','function base() view returns(address)','function quote() view returns(address)',
    'function riskAccount(address) view returns(bool)',
    'function mandateOf(address,address) view returns(uint64 version,bool buy,uint64 expiry,uint128 maxOrderSpend,uint128 totalSpend,uint128 spent,uint128 reserved)',
    'function balanceOf(address) view returns(uint256 baseFree,uint256 quoteFree,uint256 baseLocked,uint256 quoteLocked)',
    'function policy() view returns(address session,uint128 perOrderLimit,uint128 dailyLimit,uint128 lifetimeLimit,uint16 maxDrawdownBps,uint64 expiry)',
    'function decimals() view returns(uint8)','function marketId() view returns(address)','function policyVersion() view returns(uint64)','function market() view returns(address)',
    'function valuation() view returns(uint64,uint128)','function usageDay() view returns(uint64)','function dailyUsed() view returns(uint128)',
    'function lifetimeUsed() view returns(uint128)','function highWatermark() view returns(uint128)',
]);
const serialize=v=>JSON.stringify(v,(_,x)=>typeof x==='bigint'?String(x):x);
const schema=`CREATE TABLE IF NOT EXISTS signed_orders (
    id TEXT PRIMARY KEY, version TEXT NOT NULL, instruction TEXT NOT NULL, order_json TEXT NOT NULL,
    signature TEXT NOT NULL, digest TEXT UNIQUE NOT NULL, nonce TEXT NOT NULL, receipt TEXT,
    retry_safe INTEGER NOT NULL DEFAULT 0, UNIQUE(version,nonce));
    CREATE TABLE IF NOT EXISTS status_observations (
        digest TEXT PRIMARY KEY, attestation TEXT NOT NULL, settlement TEXT, observed_at TEXT NOT NULL);
    ${dailySchema}`;
export function loadPrivateMarkets(local) {
    const read=file=>JSON.parse(fs.readFileSync(file,'utf8'));
    const config=read(local || path.join(root,'app/private-markets.json'));
    const chainId=config.chainId;
    check(local?[31337,31338].includes(chainId):chainId===ELY_CHAIN_ID,'Unexpected private market chain.');
    const catalog=local?null:read(path.join(root,'app/private-stock-catalog.json'));
    return {chainId,markets:activePrivateMarkets(config,chainId,catalog)};
}
function configuration(args,stock,entry,chainId) {
    const local=Boolean(args.local), market=getAddress(entry.market), settler=getAddress(entry.operator);
    const url=new URL(args.rpc??(local?'http://127.0.0.1:19545':mainRpc));
    if (local) {
        check([31337,31338].includes(chainId) && url.protocol==='http:' && ['localhost','127.0.0.1','[::1]'].includes(url.hostname),'Use a loopback local RPC and a development chain ID.');
    } else {
        check(url.href===new URL(mainRpc).href,'Unexpected ELY RPC.');
    }
    check(/^0x[0-9a-fA-F]{64}$/.test(entry.runtimeHash),'Invalid private market runtime hash.');
    const endpoint=args['operator-url']??entry.operatorUrl;
    const relayUrl=args['operator-url']===undefined ? entry.operatorRelayUrl : undefined;
    const cert=entry.certificate;
    if (endpoint) {
        const u=new URL(endpoint);
        check(cert && u.protocol==='https:' && !u.username && !u.password && !u.hash && !u.search,'HTTPS operator URL with a pinned certificate required.');
    }
    const identity={stock,chainId,market,...marketScope(entry.marketId),runtimeHash:entry.runtimeHash.toLowerCase(),settler,
        fingerprint:cert?new X509Certificate(cert).fingerprint256:null};
    if ((!local && relayUrl!==undefined) || entry.certificateFingerprint!==undefined)
        check(identity.fingerprint && entry.certificateFingerprint===identity.fingerprint,'Private operator certificate fingerprint mismatch.');
    const domain=venueDomain(identity), marketAbi=venueInterface(abi,entry.marketId);
    async function rpc(method,params=[]) {
        const res=await fetch(url,{method:'POST',headers:{'content-type':'application/json'},redirect:'error',
            body:serialize({jsonrpc:'2.0',id:1,method,params}),signal:AbortSignal.timeout(20000)});
        check(res.ok,'RPC returned HTTP '+res.status);
        const msg=await res.json();
        check(msg.id===1 && msg.jsonrpc==='2.0',method+' rejected or returned no result.');
        if (msg.error) throw Object.assign(Error(method+' rejected or returned no result.'),{revertData:msg.error.data});
        check(Object.hasOwn(msg,'result'),method+' rejected or returned no result.');
        return msg.result;
    }
    async function call(to,method,params=[],tag='latest') {
        const targetAbi=to===market ? marketAbi : abi;
        const data=await rpc('eth_call',[{to,data:targetAbi.encodeFunctionData(method,params)},tag]);
        return targetAbi.decodeFunctionResult(method,data);
    }
    return {identity,domain,entry,call,rpc,rpcUrl:url.href,transport:{chainId,market,...marketScope(entry.marketId),url:endpoint,relayUrl,publicRelay:!local,certificate:cert}};
}

async function observedChain(net) {
    const {market,chainId,runtimeHash,settler}=net.identity;
    const head=await net.rpc('eth_getBlockByNumber',['latest',false]);
    const [chain,code,[base],[quote],[operator]]=await Promise.all([net.rpc('eth_chainId'),net.rpc('eth_getCode',[market,head.number]),
        net.call(market,'base',[],head.number),net.call(market,'quote',[],head.number),net.call(market,'operator',[],head.number)]);
    check(BigInt(chain)===BigInt(chainId) && keccak256(code)===runtimeHash && base===getAddress(net.entry.base) &&
        quote===getAddress(net.entry.quote) && operator===settler,'Chain, runtime, asset pair or settlement operator differs from the verified market.');
    return head;
}
function activeGrant(ok,message) {
    if(!ok) throw Object.assign(new Error(message),{code:'INACTIVE_GRANT'});
}
async function grant(net,head,owner,agent,version) {
    const {market,marketId}=net.identity, tag=head.number;
    const [risk]=await net.call(market,'riskAccount',[owner],tag);
    if (risk) {
        const [policy,[v],[boundMarket],[stock]]=await Promise.all([net.call(owner,'policy',[],tag),net.call(owner,'policyVersion',[],tag),
            net.call(owner,'market',[],tag),marketId?net.call(owner,'marketId',[],tag):[]]);
        activeGrant(boundMarket===market && stock===marketId && policy.session===agent && v===BigInt(version),'Private risk policy changed or another session is authorized.');
        activeGrant(policy.expiry>BigInt(head.timestamp),'Private risk policy expired.');
        return {risk:true,expiry:policy.expiry,perOrderLimit:policy.perOrderLimit,dailyLimit:policy.dailyLimit,lifetimeLimit:policy.lifetimeLimit,maxDrawdownBps:policy.maxDrawdownBps};
    }
    const m=await net.call(market,'mandateOf',[owner,agent],tag);
    activeGrant(m.version===BigInt(version) && m.expiry>BigInt(head.timestamp),'Private mandate version changed, expired or revoked.');
    return {risk:false,expiry:m.expiry,buy:m.buy,perOrderLimit:m.maxOrderSpend,available:m.totalSpend-m.spent-m.reserved};
}
function assertOrigin(body,net,batchId) {
    const {chainId,market,settler}=net.identity;
    check(BigInt(body.chainId)===BigInt(chainId) && getAddress(body.market)===market && getAddress(body.settler)===settler &&
        marketScope(body.marketId).marketId===net.identity.marketId && body.runtimeHash===net.identity.runtimeHash &&
        (!batchId || body.batchId.toLowerCase()===batchId.toLowerCase()),'Operator response is for a different chain, market, settler or batch.');
}
function validateSigned(row,net,binding) {
    const order=JSON.parse(row.order_json);
    check(order.owner===binding.owner && order.agent===binding.agent && order.version===row.version &&
        TypedDataEncoder.hash(net.domain,privateOrderTypes,order)===row.digest &&
        verifyTypedData(net.domain,privateOrderTypes,order,row.signature)===binding.agent,'Invalid saved private order or signature.');
    return order;
}

export function privateSessionDir(args,stock,entry,chainId) {
    const rootDir=path.resolve(args['state-dir']??path.join(os.homedir(),'Library/Application Support/Folio-ELY','private-session-'+(args.local?'local':'99901')+'-'+stock.toLowerCase()));
    return entry.marketId ? path.join(rootDir,String(chainId),getAddress(entry.market),entry.marketId) : rootDir;
}
export async function runPrivateAgent(command,args={}) {
    const stock=args.stock??'NVDA';
    check(['init','info','bind','order','status','history','strategies','strategy-start','strategy-pause','strategy-resume','strategy-tick'].includes(command),'Unknown private agent command.');
    check(typeof stock==='string' && privateStockSymbol.test(stock),'Invalid private stock symbol.');
    check(args.submit===undefined || typeof args.submit==='boolean','submit must be a boolean.');
    const release=loadPrivateMarkets(args.local),entry=release.markets.get(stock);
    check(entry,'No active verified private market for '+stock+'.');
    const dir=privateSessionDir(args,stock,entry,release.chainId);
    if(command==='strategy-tick' && !fs.existsSync(path.join(dir,'private-session.sqlite'))) return false;
    return withSessionState(dir,'private-session.sqlite',schema,async db=>{
        if(!db.prepare('PRAGMA table_info(signed_orders)').all().some(column=>column.name==='retry_safe'))
            db.exec('ALTER TABLE signed_orders ADD COLUMN retry_safe INTEGER NOT NULL DEFAULT 0');
        if(command==='strategy-tick' && !nextDue(db)) return false;
        const {wallet,binding}=sessionSigner(db,command==='info'?'init':command), agent=wallet.address;
        if(command==='init') return {agent,stateDir:dir};
        const net=configuration(args,stock,entry,release.chainId), {market,marketId,chainId}=net.identity;
        const scoped=marketScope(marketId);
        const publicInfo={stock,market,...scoped,chainId,agent,owner:binding?.owner??null,version:binding?.version??null};
        const scope=args.browserScope;
        if(scope) {
            check(marketScope(scope.marketId).marketId===marketId && getAddress(scope.market)===market && getAddress(scope.agent)===agent,'Selected market or signer changed.');
            if(command!=='bind') check(binding && getAddress(scope.owner)===binding.owner,'The session is bound to a different owner.');
            if(command==='order') check(scope.version===binding.version,'Selected grant version changed.');
        }
        const bindHead=command==='bind'?await observedChain(net):null;
        if(binding) {
            check(binding.stock===stock && binding.market===market && binding.marketId===marketId && binding.chainId===chainId && binding.runtimeHash===net.identity.runtimeHash &&
                binding.agent===agent && binding.settler===net.identity.settler,'Private session is pinned to another market, runtime or operator.');
            if(command!=='bind' && command!=='info') check(binding.fingerprint===net.identity.fingerprint,'Operator certificate changed. Confirm the release and explicitly rebind.');
        }
        if(command==='info') return publicInfo;
        if(command==='bind') {
            const owner=getAddress(args.owner), version=uint64(args.version,'--version');
            check(owner!==agent && (!binding || binding.owner===owner),'Private signer and owner must be distinct and one owner is allowed per session.');
            const limits=await grant(net,bindHead,owner,agent,version);
            const record={...net.identity,agent,owner,version};
            changeBinding(db,version,()=>db.prepare('UPDATE session SET binding=? WHERE id=1').run(serialize(record)));
            return {...record,limits:JSON.parse(serialize(limits))};
        }
        check(binding,'Bind the confirmed owner grant first.');
        const {owner,version}=binding;
        if(command==='history') {
            const limit=args.limit??25, cursor=args.cursor;
            check(Number.isInteger(limit) && limit>=1 && limit<=100,'Invalid history page size.');
            check(cursor===undefined || (typeof cursor==='string' && /^[1-9]\d{0,18}$/.test(cursor) &&
                BigInt(cursor)<=9223372036854775807n),'Invalid history cursor.');
            const rows=db.prepare(`SELECT *,CAST(rowid AS TEXT) AS cursor FROM signed_orders
                WHERE (? IS NULL OR rowid < CAST(? AS INTEGER)) ORDER BY rowid DESC LIMIT ?`)
                .all(cursor??null,cursor??null,limit+1);
            return {...(marketId?publicInfo:{}),orders:rows.slice(0,limit).map(browserRow),nextCursor:rows.length>limit?rows[limit-1].cursor:null};
        }
        function browserRow(signed) {
            const order=validateSigned(signed,net,binding);
            const admissionReceipt=signed.receipt?JSON.parse(signed.receipt):null;
            const receipt=admissionReceipt?.body;
            const cached=db.prepare('SELECT * FROM status_observations WHERE digest=?').get(signed.digest);
            const status=cached && JSON.parse(cached.attestation).body;
            return {...publicInfo,version:order.version,requestId:signed.id,side:order.buy?'buy':'sell',lots:order.lots,
                limitPriceMicros:order.limitPrice,expiry:order.expiry,orderDigest:signed.digest,batchId:order.batchId,
                decision:receipt?.decision??null,operatorState:status?.state??(receipt?.decision==='rejected'?'rejected':null),reason:status?.reason??receipt?.reason??null,
                settlement:cached?.settlement?JSON.parse(cached.settlement):null,txHash:status?.txHash??null,
                observedAt:cached?.observed_at??null,admittedAt:receipt?.decidedAt??null,admissionReceipt};
        }
        if(command==='strategies') return {...(marketId?publicInfo:{}),...listStrategies(db,browserRow)};
        if(['strategy-start','strategy-resume','strategy-pause'].includes(command)) {
            const result=await modifyStrategy(db,command,args,binding,async spec=>{
                const limits=await grant(net,await observedChain(net),owner,agent,version);
                const last=BigInt(spec.startAt)+(BigInt(spec.days)-1n)*86400n;
                if(last>=limits.expiry) throw Object.assign(new Error('The final execution must precede grant expiry.'),{code:'INVALID_STRATEGY'});
                const spend=BigInt(spec.lots)*(limits.risk || spec.side==='buy'?BigInt(spec.limitPriceMicros):1n);
                if(spend>limits.perOrderLimit || (!limits.risk && ((spec.side==='buy')!==limits.buy || spend>limits.available)))
                    throw Object.assign(new Error('Private instruction exceeds the mandate scope.'),{code:'INVALID_STRATEGY'});
                if(!net.transport.url || !net.transport.certificate)
                    throw Object.assign(new Error('The verified private operator endpoint and certificate are required.'),{code:'INVALID_STRATEGY'});
            });
            return {...(marketId?publicInfo:{}),...result};
        }
        const {url,certificate}=net.transport;
        const requireEndpoint=()=>check(url && certificate,'The verified private operator endpoint and certificate are required.');
        const client=await import('./admission_private.mjs');
        async function accepted(signed,order,receipt) {
            const body=client.verifyPrivateReceipt({order,signature:signed.signature,certificate,receipt,chainId,market,...scoped});
            assertOrigin(body,net,order.batchId);
            check(body.orderDigest===signed.digest && ['accepted','rejected'].includes(body.decision),'Invalid private admission decision.');
            return {requestId:signed.id,orderDigest:signed.digest,batchId:order.batchId,decision:body.decision,receipt};
        }
        if(command==='strategy-tick') return tickStrategy(db,binding,(run,beforeSign)=>signAndSubmit(run.requestId,null,
            {side:run.side,lots:run.lots,'limit-price-micros':run.limitPriceMicros,submit:true},beforeSign));
        const id=requestId(args);
        const row=db.prepare('SELECT * FROM signed_orders WHERE id=?').get(id);
        if(command==='status') {
            requireEndpoint();
            check(row,'Unknown private request ID.');
            await observedChain(net);
            const order=validateSigned(row,net,binding);
            const receipt=row.receipt?JSON.parse(row.receipt):null;
            if(receipt) {
                const decision=await accepted(row,order,receipt);
                // A signed rejection is already final evidence. Its server-side
                // cache is bounded; the local signer retains its original proof.
                if(decision.decision==='rejected')return scope?browserRow(row):decision;
            }
            const status=await client.getPrivateStatus({...net.transport,orderDigest:row.digest});
            assertOrigin(status.body,net,order.batchId);
            check(status.body.orderDigest===row.digest,'Status digest differs from the signed order.');
            let settlement;
            if(status.body.txHash && (!receipt || receipt.body.decision==='accepted')) settlement=await client.inspectPrivateSettlement({chainId,market,...scoped,runtimeHash:net.identity.runtimeHash,
                certificate,receipt,status,order,signature:row.signature,rpc:net.rpcUrl,txHash:status.body.txHash});
            db.prepare(`INSERT INTO status_observations(digest,attestation,settlement,observed_at) VALUES(?,?,?,?)
                ON CONFLICT(digest) DO UPDATE SET attestation=excluded.attestation,settlement=excluded.settlement,observed_at=excluded.observed_at`)
                .run(row.digest,serialize(status),settlement?serialize(settlement):null,new Date().toISOString());
            if(scope) return browserRow(row);
            return {requestId:id,orderDigest:row.digest,receipt,status,settlement};
        }
        try {
            check(!isStrategyOrder(db,id),'Request ID belongs to a scheduled strategy.');
            return await signAndSubmit(id,row,args);
        } catch (error) {
            // The lock spans both checks and the durable pre-transmission journal write.
            if(scope && !row && !db.prepare('SELECT id FROM signed_orders WHERE id=?').get(id)) error.code='NOT_SUBMITTED';
            throw error;
        }
        async function signAndSubmit(id,row,args,beforeSign) {
            if(row || !args.submit || !net.transport.relayUrl) return performOrder(id,row,args,beforeSign,net.transport);
            const connectionAgent=new HttpsAgent({keepAlive:true,maxSockets:1,maxCachedSessions:0});
            try {return await performOrder(id,row,args,beforeSign,{...net.transport,connectionAgent});}
            finally {connectionAgent.destroy();}
        }
        async function performOrder(id,row,args,beforeSign,transport) {
            requireEndpoint();
            const side=args.side, lots=uint64(args.lots,'--lots'), limitPrice=uint64(args['limit-price-micros'],'--limit-price-micros');
            check(['buy','sell'].includes(side),'Use --side buy or sell.');
            const chosenExpiry=args.expiry===undefined?null:uint64(args.expiry,'--expiry');
            const instruction=serialize({side,lots,limitPrice,expiry:chosenExpiry});
            let signed=row, order;
            if(signed) {
                check(signed.version===version && signed.instruction===instruction,'Request ID belongs to another instruction or grant.');
                if(scope && (signed.receipt || !args.submit || !signed.retry_safe)) return browserRow(signed);
                await observedChain(net);
                order=validateSigned(signed,net,binding);
                if(signed.receipt) return accepted(signed,order,JSON.parse(signed.receipt));
                if(!args.submit) return {requestId:id,status:'signed-awaiting-receipt',orderDigest:signed.digest,batchId:order.batchId};
            } else {
                const head=await observedChain(net);
                const limits=await grant(net,head,owner,agent,version), buy=side==='buy';
                const defaultExpiry=BigInt(head.timestamp)+120n;
                const expiry=chosenExpiry?BigInt(chosenExpiry):(defaultExpiry<limits.expiry?defaultExpiry:limits.expiry);
                check(expiry<=limits.expiry && expiry>BigInt(head.timestamp),'Order expiry must be inside the current grant.');
                const balance=await net.call(market,'balanceOf',[owner],head.number);
                // Before cutoff only public account/market state goes to RPC. All calculations
                // involving this order's size, side, price or signature stay on the agent host.
                if(limits.risk) {
                    const [valuation,[day],[daily],[lifetime],[peak]]=await Promise.all([
                        net.call(owner,'valuation',[],head.number).catch(async error=>{
                            // Only a confirmed missing Hub reference can defer the mark-dependent checks.
                            if(!args.submit || !isReferenceUnavailable(error) ||
                                !await referenceUnavailable({market,marketId,rpc:net.rpc,referenceType:net.entry.referenceType},head)) throw error;
                            return null;
                        }),
                        ...['usageDay','dailyUsed','lifetimeUsed','highWatermark'].map(method=>net.call(owner,method,[],head.number))
                    ]);
                    const limit=BigInt(limitPrice),mark=valuation?.[0];
                    const budgetPrice=mark!==undefined && mark>limit?mark:limit;
                    const charge=BigInt(lots)*budgetPrice;
                    check((!valuation || mark>0n) && charge<=limits.perOrderLimit && charge+lifetime<=limits.lifetimeLimit &&
                        charge+(day===BigInt(head.timestamp)/86400n?daily:0n)<=limits.dailyLimit,'Private order exceeds a risk policy budget.');
                    if(valuation) {
                        const equity=valuation[1];
                        check(!buy || peak<=equity || (peak-equity)*10000n<peak*limits.maxDrawdownBps,'Private risk policy drawdown reached.');
                    }
                } else {
                    const spend=BigInt(lots)*(buy?BigInt(limitPrice):1n);
                    check(buy===limits.buy && spend<=limits.perOrderLimit && spend<=limits.available,'Private instruction exceeds the mandate scope.');
                }
                const [precision]=marketId && !buy ? await net.call(marketId,'decimals',[],head.number) : [18n];
                check(precision===8n || precision===18n,'Unsupported stock token precision.');
                check(buy?balance.quoteFree>=BigInt(lots)*BigInt(limitPrice):balance.baseFree>=BigInt(lots)*10n**precision,'Insufficient private market collateral.');
                const seed=serialize([chainId,market,...(marketId?[marketId]:[]),owner,agent,version,id]);
                const nonce=createHash('sha256').update(seed).digest().readBigUInt64BE().toString();
                let challenge=await client.getPrivateChallenge(transport);
                assertOrigin(challenge.body,net);
                if(transport.connectionAgent) {
                    // Anchor the send time to the preceding request on the same TLS socket.
                    // The return leg and any difference between the two clocks cancel out.
                    const sent=performance.now();
                    challenge=await client.getPrivateChallenge({...transport,upcoming:true});
                    assertOrigin(challenge.body,net);
                    const b=challenge.body, middle=b.opensAt+(b.closesAt-b.opensAt)/2;
                    check(expiry*1000n>BigInt(b.closesAt),'Order expires before the upcoming batch can close.');
                    const sendAt=sent+middle-b.issuedAt, wait=sendAt-performance.now();
                    check(wait>=0,'Network delay exceeded the available batch lead time. Order was not signed.');
                    await delay(wait);
                    check(performance.now()-sendAt<(b.closesAt-b.opensAt)/2,'Missed the send window before signing.');
                }
                const {batchId,opensAt,closesAt}=challenge.body;
                const now=Date.now();
                check(/^0x[0-9a-fA-F]{64}$/.test(batchId) && Number.isSafeInteger(opensAt) && Number.isSafeInteger(closesAt) &&
                    (transport.connectionAgent || (opensAt<=now && now<closesAt)) && expiry*1000n>BigInt(closesAt),'Batch is closed or order expires before settlement can start.');
                if(!args.submit) return {requestId:id,status:'checked',owner,agent,market,...scoped,chainId,version,batchId,side,lots,limitPrice,expiry:String(expiry)};
                order={owner,agent,buy,lots,limitPrice,version,nonce,expiry:String(expiry),batchId};
                beforeSign?.();
                const signature=await wallet.signTypedData(net.domain,privateOrderTypes,order);
                const digest=TypedDataEncoder.hash(net.domain,privateOrderTypes,order);
                db.prepare('INSERT INTO signed_orders(id,version,instruction,order_json,signature,digest,nonce) VALUES(?,?,?,?,?,?,?)')
                    .run(id,version,instruction,serialize(order),signature,digest,nonce);
                signed={id,signature,digest};
            }
            // Only an authenticated HTTP 429 proves this submission was not
            // admitted. A lost ACK remains uncertain and is reconciled by status.
            db.prepare('UPDATE signed_orders SET retry_safe=0 WHERE id=?').run(id);
            let receipt;
            try {receipt=await client.submitPrivateOrder({...transport,order,signature:signed.signature});}
            catch(error) {
                if(error.httpStatus===429)db.prepare('UPDATE signed_orders SET retry_safe=1 WHERE id=?').run(id);
                throw error;
            }
            const result=await accepted(signed,order,receipt);
            db.prepare('UPDATE signed_orders SET receipt=? WHERE id=?').run(serialize(receipt),id);
            if(scope) return browserRow(db.prepare('SELECT * FROM signed_orders WHERE id=?').get(id));
            return result;
        }
    });
}
if(process.argv[1] && path.resolve(process.argv[1])===script) {
    try {
        const strings=['id','limitPriceMicros','startAt','days','state-dir','owner','version','stock','local','rpc','operator-url','request-id','side','lots','limit-price-micros','expiry'];
        const options=Object.fromEntries(strings.map(k=>[k,{type:'string'}]));
        const {values,positionals}=parseArgs({allowPositionals:true,options:{...options,submit:{type:'boolean'},help:{type:'boolean'}}});
        if(values.help) console.log('private_agent.mjs init | bind --owner ADDRESS --version N | order --request-id ID --side buy|sell --lots N --limit-price-micros N [--expiry UNIX_SECONDS] [--submit] | status --request-id ID\nGlobal: [--stock SYMBOL] [--state-dir DIR] [--operator-url HTTPS_URL] [--local CONFIG_JSON --rpc LOOPBACK_URL]');
        else {check(positionals.length===1,'Specify one command. See --help.');console.log(serialize(await runPrivateAgent(positionals[0],values)));}
    } catch(e) { console.error(e.message);process.exitCode=1; }
}
