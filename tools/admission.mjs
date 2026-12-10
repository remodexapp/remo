import {marketScope} from '../app/private-hub-scope.js';
// Local Folio admission operator and client. Node.js 22.13+.
import fs from "node:fs";
import path from "node:path";
import https from "node:https";
import tls from "node:tls";
import dns from "node:dns";
import {BlockList, isIP} from "node:net";
import {X509Certificate, sign, verify, timingSafeEqual} from "node:crypto";
import {execFileSync} from "node:child_process";
import {DatabaseSync} from "node:sqlite";
import {fileURLToPath} from "node:url";
import {parseArgs} from "node:util";
import {Interface, Transaction, getAddress, keccak256, toQuantity} from "../app/vendor/ethers-6.17.0.js";
import {chainId as ELY_CHAIN_ID, rpcUrl as ELY_RPC_URL, requireDeploymentReady} from "../app/chain-config.js";

const script = fileURLToPath(import.meta.url);
const root = path.dirname(path.dirname(script));
const abi = new Interface([
    "function submitOrder(uint64,uint64,address,bool,uint64,uint64) returns(uint64)",
    "function epoch() view returns(uint64)",
    "function mandateOf(address,address) view returns(uint64 version,bool buy,uint64 expiry,uint128 maxOrderSpend,uint128 totalSpend,uint128 spent,uint128 reserved)",
    "event OrderSubmitted(uint64 indexed epochId,uint64 indexed id,address indexed owner,address agent,bool buy,uint64 lots,uint64 limitPrice,uint64 version)",
    "event OrderVoided(uint64 indexed epochId,uint64 indexed id)",
    "event OrderFilled(uint64 indexed epochId,uint64 indexed id,address indexed owner,bool buy,uint64 lots,uint64 price)",
    "event BatchCleared(uint64 indexed epochId,uint64 price,uint256 matchedLots)"
]);
const check = (ok,message) => { if (!ok) throw Error(message); };
const read = file => JSON.parse(fs.readFileSync(file,"utf8"));
const hashPattern = /^0x[0-9a-f]{64}$/;
const reasons = new Set(["OK","WRONG_DEPLOYMENT","UNSUPPORTED_TX","INVALID_ORDER","STALE_EPOCH","GRANT_CHANGED","EXPIRED","WRONG_SIDE","CAP_EXCEEDED","NONCE_UNAVAILABLE","NONCE_CONFLICT","INSUFFICIENT_GAS_FUNDS","FEE_LIMIT","MARKET_REVERT"]);
function localUrl(value,protocol) {
    const u = new URL(value);
    check(u.protocol === protocol && ["127.0.0.1","[::1]"].includes(u.hostname) && !u.username && !u.password && !u.search && !u.hash && u.pathname === "/", "Use a loopback IP origin.");
    return u;
}
function network(local,rpcUrl,allowMainnet=false) {
    const manifest = typeof local === "object" ? local : read(local);
    const market = getAddress(manifest.market ?? manifest.deployment), chainId = manifest.chainId;
    const publicChain=allowMainnet && chainId===ELY_CHAIN_ID;
    if(publicChain) requireDeploymentReady();
    const url = publicChain ? new URL(rpcUrl) : localUrl(rpcUrl,"http:");
    check(publicChain ? chainId===ELY_CHAIN_ID && url.href===new URL(ELY_RPC_URL).href : [31337,31338].includes(chainId),"Wrong chain for RPC origin.");
    const release = manifest.runtime || manifest.runtimeHash ? manifest : read(path.join(path.dirname(local),"releases",market.toLowerCase()+".json"));
    check(getAddress(release.market) === market && release.chainId === chainId && (/^0x([a-fA-F0-9]{2})+$/.test(release.runtime) || hashPattern.test(release.runtimeHash)),"Invalid market release.");
    const runtimeHash = release.runtime ? keccak256(release.runtime) : release.runtimeHash;
    check(!release.runtimeHash || release.runtimeHash === runtimeHash,"Invalid runtime hash.");
    async function rpc(method,params=[]) {
        const retryable=new Set(['eth_chainId','eth_getBlockByNumber','eth_getCode','eth_call',
            'eth_getTransactionReceipt','eth_getTransactionCount','eth_estimateGas','eth_gasPrice','eth_getBalance','eth_getLogs']);
        const canRetry=retryable.has(method);
        for(let attempt=0;;attempt++) {
            let response;
            try {
                response=await fetch(url,{method:"POST",redirect:"error",signal:AbortSignal.timeout(6000),
                    headers:{"content-type":"application/json"},body:JSON.stringify({method,params,id:1,jsonrpc:"2.0"})});
            } catch(error) {
                if(!canRetry || attempt>=2)throw error;
                await new Promise(done=>setTimeout(done,500*2**attempt));continue;
            }
            if(canRetry && attempt<2 && (response.status===429 || response.status>=500)) {
                await response.body?.cancel();await new Promise(done=>setTimeout(done,500*2**attempt));continue;
            }
            check(response.ok,"RPC transport unavailable.");
            const msg=await response.json();
            check(msg.jsonrpc==="2.0" && msg.id===1,"Invalid RPC response.");
            if(msg.error) {
                if(canRetry && attempt<2 && msg.error.code===-32017) {
                    await new Promise(done=>setTimeout(done,500*2**attempt));continue;
                }
                // Only execution reverts are order decisions. Writes are never retried here.
                const err=Error("RPC declined "+method+".");
                err.executionRevert=msg.error.code===3 || /execution reverted|out of gas|intrinsic gas too low/i.test(String(msg.error.message));
                err.revertData=msg.error.data;
                throw err;
            }
            check(Object.hasOwn(msg,"result"),"RPC omitted result.");
            return msg.result;
        }
    }
    async function snapshot() {
        const [id,head] = await Promise.all([rpc("eth_chainId"),rpc("eth_getBlockByNumber",["latest",false])]);
        check(BigInt(id) === BigInt(chainId) && hashPattern.test(head.hash),"Chain mismatch.");
        check(keccak256(await rpc("eth_getCode",[market,head.number])) === runtimeHash,"Market runtime mismatch.");
        return head;
    }
    async function canonical(head) {
        check((await rpc("eth_getBlockByNumber",[head.number,false]))?.hash === head.hash,"Snapshot changed. Retry.");
    }
    async function call(name,args,head) {
        return abi.decodeFunctionResult(name,await rpc("eth_call",[{to:market,data:abi.encodeFunctionData(name,args)},head.number]));
    }
    const scope = marketScope(manifest.marketId);
    if (scope.marketId && manifest.base) check(scope.marketId === getAddress(manifest.base),"Hub market identifier differs from base token.");
    return {chainId,market,...scope,runtimeHash,rpc,snapshot,canonical,call};
}
function decode(raw) {
    check(typeof raw === "string" && raw.length <= 8194 && /^0x(?:[0-9a-fA-F]{2})+$/.test(raw),"Invalid signed transaction.");
    const tx = Transaction.from(raw);
    check(tx.isSigned() && tx.hash === keccak256(raw) && tx.from,"Invalid signed transaction.");
    let order = null;
    try {
        const fields = abi.decodeFunctionData("submitOrder",tx.data);
        if (abi.encodeFunctionData("submitOrder",fields) === tx.data) {
            const [epoch,version,owner,buy,lots,price] = fields;
            order = {epoch:String(epoch),version:String(version),owner,side:buy?"buy":"sell",lots:String(lots),limitPriceMicros:String(price)};
        }
    } catch {}
    return {tx,order};
}
function canonicalJson(value) {
    if (value === null || typeof value !== "object") return JSON.stringify(value);
    if (Array.isArray(value)) return "["+value.map(canonicalJson).join(",")+"]";
    return "{"+Object.keys(value).sort().map(k=>JSON.stringify(k)+":"+canonicalJson(value[k])).join(",")+"}";
}
const signingBytes = body => Buffer.from("FOLIO-ADMISSION-DECISION/v1\n"+canonicalJson(body));
export function verifyAdmission({certificate,raw,receipt}) {
    const {body,signature} = receipt;
    const cert = new X509Certificate(certificate);
    check(body.format === "folio-admission-v1" && body.operator === cert.fingerprint256 && hashPattern.test(body.txHash) &&
        reasons.has(body.reason) && body.decision === (body.reason === "OK" ? "accepted" : "rejected") &&
        verify("sha256",signingBytes(body),cert.publicKey,Buffer.from(signature,"base64")),"Invalid operator decision or signature.");
    if (raw !== undefined) {
        const {tx,order} = decode(raw);
        check(tx.hash === body.txHash && tx.from === body.agent && tx.nonce === body.nonce && canonicalJson(order) === canonicalJson(body.order),"Decision does not match signed instruction.");
        if (body.decision === "accepted") check(tx.to === body.market && tx.chainId === BigInt(body.chainId) && tx.type === 2 && tx.value === 0n && order,"Decision scope mismatch.");
    }
    return body;
}
async function evaluate(net,head,{tx,order}) {
    if (tx.chainId !== BigInt(net.chainId) || tx.to !== net.market) return "WRONG_DEPLOYMENT";
    if (tx.type !== 2 || tx.value !== 0n || tx.accessList?.length) return "UNSUPPORTED_TX";
    if (!order || order.owner === tx.from || order.lots === "0" || order.limitPriceMicros === "0") return "INVALID_ORDER";
    const [m,[epoch],nonce,balance] = await Promise.all([net.call("mandateOf",[order.owner,tx.from],head),net.call("epoch",[],head),net.rpc("eth_getTransactionCount",[tx.from,head.number]),net.rpc("eth_getBalance",[tx.from,head.number])]);
    if (String(epoch) !== order.epoch) return "STALE_EPOCH";
    if (String(m.version) !== order.version || m.version === 0n) return "GRANT_CHANGED";
    if (m.expiry <= BigInt(head.timestamp)) return "EXPIRED";
    if (m.buy !== (order.side === "buy")) return "WRONG_SIDE";
    const spend = BigInt(order.lots)*(m.buy?BigInt(order.limitPriceMicros):1n);
    if (spend > m.maxOrderSpend || spend + m.spent + m.reserved > m.totalSpend) return "CAP_EXCEEDED";
    if (BigInt(nonce) !== BigInt(tx.nonce)) return "NONCE_UNAVAILABLE";
    if (tx.maxFeePerGas < BigInt(head.baseFeePerGas ?? 0) || tx.maxPriorityFeePerGas > tx.maxFeePerGas || tx.maxFeePerGas > 2_000_000_000n || tx.gasLimit > 5_000_000n || tx.gasLimit*tx.maxFeePerGas > 2_000_000_000_000_000n) return "FEE_LIMIT";
    if (BigInt(balance) < tx.gasLimit*tx.maxFeePerGas) return "INSUFFICIENT_GAS_FUNDS";
    try {
        const data = await net.rpc("eth_call",[{from:tx.from,to:tx.to,data:tx.data,gas:toQuantity(tx.gasLimit),maxFeePerGas:toQuantity(tx.maxFeePerGas),maxPriorityFeePerGas:toQuantity(tx.maxPriorityFeePerGas)},head.number]);
        check(abi.decodeFunctionResult("submitOrder",data)[0] > 0n,"Invalid simulation response.");
    } catch (e) { if (e.executionRevert) return "MARKET_REVERT"; throw e; }
    return "OK";
}
function safeDirectory(dir) {
    const resolved = fs.realpathSync(dir), info = fs.lstatSync(dir);
    check(resolved !== root && !resolved.startsWith(root+path.sep) && info.isDirectory() && info.uid === process.getuid() && !(info.mode & 0o077),"Use an owner-only directory outside the project.");
}
export function initOperator(dir) {
    const parent = fs.realpathSync(path.dirname(path.resolve(dir)));
    check(parent !== root && !parent.startsWith(root+path.sep),"Keep operator state outside the project.");
    fs.mkdirSync(dir,{mode:0o700});
    safeDirectory(dir);
    const cert = path.join(dir,"operator.crt"), key = path.join(dir,"operator.key");
    execFileSync("openssl",["req","-new","-x509","-newkey","ec","-pkeyopt","ec_paramgen_curve:P-256","-noenc","-sha256","-days","365","-subj","/CN=Folio local admission","-addext","subjectAltName=IP:127.0.0.1,IP:::1","-keyout",key,"-out",cert],{stdio:"ignore"});
    fs.chmodSync(key,0o600);
    return {certificate:cert,fingerprint:new X509Certificate(fs.readFileSync(cert)).fingerprint256};
}
async function bounded(stream,limit=20000) {
    const chunks = []; let length=0;
    for await (const chunk of stream) { length+=chunk.length; check(length<=limit,"Message too large."); chunks.push(chunk); }
    return Buffer.concat(chunks).toString("utf8");
}
export async function startOperator({stateDir,local,rpc,port=0,allowRelay=false}) {
    safeDirectory(stateDir);
    const key = fs.readFileSync(path.join(stateDir,"operator.key")), cert = fs.readFileSync(path.join(stateDir,"operator.crt"));
    const fingerprint = new X509Certificate(cert).fingerprint256;
    const net = network(local,rpc);
    await net.snapshot();
    const db = new DatabaseSync(path.join(stateDir,"admission.sqlite"));
    try {
        db.exec(`PRAGMA locking_mode=EXCLUSIVE; PRAGMA synchronous=FULL; PRAGMA fullfsync=ON;
            BEGIN EXCLUSIVE;
            CREATE TABLE IF NOT EXISTS decisions (hash TEXT PRIMARY KEY,receipt TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS identity (id INTEGER PRIMARY KEY CHECK(id=1),binding TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS active (agent TEXT,nonce INTEGER,hash TEXT NOT NULL,PRIMARY KEY(agent,nonce)); COMMIT;`);
        const binding = JSON.stringify([fingerprint,net.chainId,net.market,net.runtimeHash]);
        db.prepare("INSERT OR IGNORE INTO identity VALUES(1,?)").run(binding);
        check(db.prepare("SELECT binding FROM identity").get().binding === binding,"Operator state belongs to another key or market.");
    } catch(e) { db.close(); throw e; }
    const saved = hash => { const row=db.prepare("SELECT receipt FROM decisions WHERE hash=?").get(hash); return row && JSON.parse(row.receipt); };
    async function decision(request) {
        const {raw} = request;
        let parsed;
        try { parsed=decode(raw); } catch { return [400,{error:"INVALID_SIGNED_TRANSACTION"}]; }
        const {tx,order} = parsed;
        const prior = saved(tx.hash);
        if (prior) return [200,prior];
        const head = await net.snapshot();
        let reason = await evaluate(net,head,parsed);
        if (reason === "OK") {
            const other = db.prepare("SELECT hash FROM active WHERE agent=? AND nonce=?").get(tx.from,tx.nonce);
            if (other) {
                const existing = saved(other.hash).body.order;
                if (existing.epoch === order.epoch) {
                    const grant = await net.call("mandateOf",[existing.owner,tx.from],head);
                    if (String(grant.version) === existing.version && grant.expiry > BigInt(head.timestamp)) reason = "NONCE_CONFLICT";
                }
            }
        }
        await net.canonical(head);
        const body={format:"folio-admission-v1",operator:fingerprint,chainId:net.chainId,market:net.market,runtimeHash:net.runtimeHash,txHash:tx.hash,agent:tx.from,nonce:tx.nonce,order,observedBlock:head.number,observedBlockHash:head.hash,observedAt:Number(BigInt(head.timestamp)),decidedAt:new Date().toISOString(),decision:reason === "OK" ? "accepted" : "rejected",reason};
        const receipt={body,signature:sign("sha256",signingBytes(body),key).toString("base64")};
        db.exec("BEGIN IMMEDIATE");
        try {
            db.prepare("INSERT INTO decisions VALUES(?,?)").run(tx.hash,JSON.stringify(receipt));
            if (reason === "OK") db.prepare("INSERT OR REPLACE INTO active VALUES(?,?,?)").run(tx.from,tx.nonce,tx.hash);
            db.exec("COMMIT");
        } catch (e) { db.exec("ROLLBACK"); throw e; }
        return [200,receipt];
    }
    async function relay({raw,receipt}) {
        if (!allowRelay) return [403,{error:"RELAY_DISABLED"}];
        let body;
        try { body=verifyAdmission({certificate:cert,raw,receipt}); } catch { return [400,{error:"INVALID_RECEIPT"}]; }
        if (body.decision !== "accepted" || saved(body.txHash)?.signature !== receipt.signature) return [409,{error:"ADMISSION_REQUIRED"}];
        const head = await net.snapshot();
        const known = await net.rpc("eth_getTransactionByHash",[body.txHash]);
        if (known?.hash === body.txHash) return [200,{status:known.blockHash ? "mined" : "submitted",txHash:body.txHash}];
        const active = db.prepare("SELECT hash FROM active WHERE agent=? AND nonce=?").get(body.agent,body.nonce);
        if (active?.hash !== body.txHash) return [409,{error:"NONCE_CONFLICT"}];
        const reason = await evaluate(net,head,decode(raw));
        if (reason !== "OK") return [409,{error:reason}];
        if (BigInt(await net.rpc("eth_getTransactionCount",[body.agent,"pending"])) !== BigInt(body.nonce)) return [409,{error:"NONCE_UNAVAILABLE"}];
        await net.canonical(head);
        const hash = await net.rpc("eth_sendRawTransaction",[raw]);
        check(hash === body.txHash,"RPC hash mismatch.");
        return [200,{status:"submitted",txHash:hash}];
    }
    let queue = Promise.resolve(), waiting=0;
    const server = https.createServer({key,cert,minVersion:"TLSv1.3",requestTimeout:10000,headersTimeout:8000},async(req,res)=>{
        const reply=(code,data)=>res.writeHead(code,{"content-type":"application/json","cache-control":"no-store"}).end(JSON.stringify(data));
        if (req.method !== "POST" || !["/admit","/relay"].includes(req.url)) return reply(404,{error:"UNKNOWN_ROUTE"});
        if (waiting>=16) return reply(503,{error:"BUSY"});
        waiting++;
        try {
            let input;
            try { input=JSON.parse(await bounded(req)); check(input && typeof input === "object","body"); }
            catch { return reply(400,{error:"INVALID_REQUEST"}); }
            const result=queue.then(()=>req.url === "/admit" ? decision(input) : relay(input));
            queue=result.catch(()=>{});
            reply(...await result);
        } catch { reply(503,{error:"OPERATOR_UNAVAILABLE"}); }
        finally { waiting--; }
    });
    server.once("close",()=>db.close());
    try { await new Promise((resolve,reject)=>{server.once("error",reject); server.listen(port,"127.0.0.1",resolve);}); }
    catch(e) { db.close(); throw e; }
    return {server,url:"https://127.0.0.1:"+server.address().port,certificate:cert};
}
const unbracket = host => host.replace(/^\[|\]$/g,"");
const specialAddresses = new BlockList();
for (const [ip,bits] of [
    ["0.0.0.0",8],["10.0.0.0",8],["100.64.0.0",10],["127.0.0.0",8],["169.254.0.0",16],["172.16.0.0",12],
    ["192.0.0.0",24],["192.0.2.0",24],["192.31.196.0",24],["192.52.193.0",24],["192.88.99.0",24],["192.168.0.0",16],
    ["192.175.48.0",24],["198.18.0.0",15],["198.51.100.0",24],["203.0.113.0",24],["224.0.0.0",3],
    ["2001::",23],["2001:db8::",32],["2002::",16],["2620:4f:8000::",48],["3ffe::",16],["3fff::",20]
]) specialAddresses.addSubnet(ip,bits,isIP(ip)===6?"ipv6":"ipv4");
function publicAddress(ip) {
    const family=isIP(ip);
    return (family===4 || (family===6 && /^[23][a-f0-9]{3}:/i.test(ip) && !ip.includes("%"))) &&
        !specialAddresses.check(ip,family===6?"ipv6":"ipv4");
}
function httpsOrigin(value) {
    const u=new URL(value);
    check(u.protocol==="https:" && !u.username && !u.password && u.href===u.origin+"/","Use a pinned HTTPS origin.");
    return u;
}
export function relayOrigin(value,publicOnly) {
    const u=httpsOrigin(value), host=unbracket(u.hostname).replace(/\.$/,"");
    if (publicOnly) {
        const publicName=host.includes(".") && !/(^|\.)(localhost|local|internal|invalid|test|example|onion|arpa|alt)$/.test(host);
        check(isIP(host)?publicAddress(host):publicName,"Use a publicly routable operator relay origin.");
    }
    return u;
}
// Check every resolved address, and pass only those very addresses to the TCP connection.
function publicLookup(host,options,callback) {
    dns.lookup(host,{all:true},(error,records)=>{
        if (error) return callback(error);
        if (!records.length || !records.every(r=>publicAddress(r.address))) return callback(Error("Relay DNS returned a non-public address."));
        const candidates=records.filter(r=>!options.family || options.family===r.family);
        if (!candidates.length) return callback(Error("No matching public relay address."));
        if (options.all) return callback(null,candidates);
        callback(null,candidates[0].address,candidates[0].family);
    });
}
async function post({url,certificate,relayUrl,publicRelay=false,connectionAgent},route,payload,allowRemote=false) {
    const origin=allowRemote ? httpsOrigin(url) : localUrl(url,"https:"), pin=new X509Certificate(certificate);
    // A relay changes the TCP destination only. The HTTP host, operator identity and certificate pin stay scoped to the release.
    let dial=origin, relayOptions={};
    if (relayUrl!==undefined) {
        check(allowRemote,"Relays are supported only by the private market transport.");
        localUrl(url,"https:");
        dial=relayOrigin(relayUrl,publicRelay);
        relayOptions={servername:"",...(publicRelay?{lookup:publicLookup}:{})};
    }
    return new Promise((resolve,reject)=>{
        const req=https.request(new URL(route,dial),{method:"POST",agent:connectionAgent??false,minVersion:"TLSv1.3",ca:certificate,allowPartialTrustChain:true,rejectUnauthorized:true,signal:AbortSignal.timeout(30000),...relayOptions,checkServerIdentity(host,peer){
            const error=tls.checkServerIdentity(relayUrl!==undefined?unbracket(origin.hostname):host,peer);
            if (error) return error;
            if (!peer.raw || peer.raw.length !== pin.raw.length || !timingSafeEqual(peer.raw,pin.raw)) return Error("Operator pin mismatch.");
        },headers:{host:origin.host,"content-type":"application/json"}},async res=>{
            try {
                const result=JSON.parse(await bounded(res));
                if(res.statusCode!==200)throw Object.assign(Error("Operator request failed: "+String(result.error)),{httpStatus:res.statusCode});
                resolve(result);
            } catch(e) { reject(e); }
        });
        req.on("error",reject); req.end(JSON.stringify(payload));
    });
}
export async function submitAdmission(options) {
    const {raw,certificate} = options;
    const receipt=await post(options,"/admit",{raw});
    verifyAdmission({certificate,raw,receipt});
    return receipt;
}
export async function relayAdmission(options) {
    const {certificate,raw,receipt}=options;
    const body=verifyAdmission({certificate,raw,receipt});
    check(body.decision === "accepted","Order was rejected.");
    const result=await post(options,"/relay",{raw,receipt});
    check(result.txHash === body.txHash && ["submitted","mined"].includes(result.status),"Unexpected relay response.");
    return result;
}

export {network as localNetwork, post as pinnedPost, bounded as boundedBody, canonicalJson, safeDirectory};


export async function inspectAdmission({certificate,raw,receipt,local,rpc}) {
    const body=verifyAdmission({certificate,raw,receipt}),net=network(local,rpc);
    check(body.market===net.market && body.chainId===net.chainId && body.runtimeHash===net.runtimeHash,'Different admission market.');
    if (body.decision==='rejected') return {state:'rejected',reason:body.reason,txHash:body.txHash};
    const h=await net.snapshot(),tx=await net.rpc('eth_getTransactionReceipt',[body.txHash]);
    if (!tx) return {state:(await net.rpc('eth_getTransactionByHash',[body.txHash]))?'submitted':'unobserved',txHash:body.txHash};
    check(getAddress(tx.to)===net.market && getAddress(tx.from)===body.agent && tx.transactionHash===body.txHash &&
        (await net.rpc('eth_getBlockByNumber',[tx.blockNumber,false]))?.hash===tx.blockHash,'Unexpected mined transaction.');
    if (BigInt(tx.status)===0n) return {state:'reverted',txHash:body.txHash,blockHash:tx.blockHash};
    const o=body.order;
    const events=tx.logs.filter(l=>getAddress(l.address)===net.market).map(l=>abi.parseLog(l)).filter(Boolean);
    const event=events.find(e=>e.name==='OrderSubmitted' && String(e.args.epochId)===o.epoch && e.args.owner===o.owner && e.args.agent===body.agent && e.args.buy===(o.side==='buy') && String(e.args.lots)===o.lots && String(e.args.limitPrice)===o.limitPriceMicros && String(e.args.version)===o.version);
    check(event,'Missing signed order inclusion.');
    const id=event.args.id;
    async function logs(name,indexed) {
        const result=await net.rpc('eth_getLogs',[{address:net.market,fromBlock:tx.blockNumber,toBlock:h.number,topics:abi.encodeFilterTopics(name,indexed)}]);
        return result.map(l=>({args:abi.parseLog(l).args,hash:l.transactionHash}));
    }
    const [fills,voids,clears]=await Promise.all([logs('OrderFilled',[o.epoch,id]),logs('OrderVoided',[o.epoch,id]),logs('BatchCleared',[o.epoch])]);
    await net.canonical(h);
    const proof={txHash:body.txHash,epoch:o.epoch,orderId:String(id),blockHash:tx.blockHash};
    if (voids.length) return {...proof,state:'cancelled',resultHash:voids[0].hash};
    if (fills.length) {
        const f=fills[0];
        check(f.args.owner===o.owner && f.args.buy===(o.side==='buy') && f.args.lots<=BigInt(o.lots) && clears[0]?.hash===f.hash,'Unexpected fill evidence.');
        return {...proof,state:f.args.lots===BigInt(o.lots)?'filled':'partially-filled',filled:String(f.args.lots),price:String(f.args.price),resultHash:f.hash};
    }
    return clears.length?{...proof,state:'unfilled',resultHash:clears[0].hash}:{...proof,state:'included'};
}
if (process.argv[1] && path.resolve(process.argv[1])===script) {
    try {
        const options=Object.fromEntries(['state-dir','local','rpc','url','cert','receipt','port'].map(k=>[k,{type:'string'}]));
        const {values,positionals}=parseArgs({allowPositionals:true,options:{...options,'allow-relay':{type:'boolean'}}});
        const [cmd]=positionals;
        if (cmd==='init') console.log(JSON.stringify(initOperator(values['state-dir'])));
        else if (cmd==='serve') {
            const s=await startOperator({stateDir:values['state-dir'],local:values.local,rpc:values.rpc,port:Number(values.port??19444),allowRelay:!!values['allow-relay']});
            console.log(JSON.stringify({url:s.url}));
        } else {
            check(['submit','verify','relay','inspect'].includes(cmd),'Use init, serve, submit, verify, relay or inspect.');
            const args={...values,certificate:fs.readFileSync(values.cert),raw:(await bounded(process.stdin,8196)).trim(),receipt:values.receipt?read(values.receipt):undefined};
            const result=cmd==='submit'?await submitAdmission(args):cmd==='verify'?verifyAdmission(args):cmd==='relay'?await relayAdmission(args):await inspectAdmission(args);
            console.log(JSON.stringify(result));
        }
    } catch(e) {console.error(e.message);process.exitCode=1;}
}

