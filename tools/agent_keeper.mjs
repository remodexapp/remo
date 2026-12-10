// Run with Node.js 22.13+; all secrets and durable state live outside the site.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {setTimeout as delay} from 'node:timers/promises';
import {DatabaseSync} from 'node:sqlite';
import {openSponsorSpool,sponsorReleases,readSealedJob,jobName,sponsorFilename,privateActionTx,verifyPrivateTarget,publicAction} from './private_sponsor.mjs';
import {chainId as ELY_CHAIN_ID,rpcUrl as ELY_RPC_URL,requireDeploymentReady} from '../app/chain-config.js';
import {venueInterface} from '../app/private-hub-scope.js';
import {sendKeeperRpcBatch} from './keeper_rpc.mjs';
import {sponsorAbi} from './private_sponsor.mjs';
import {Wallet, Interface, Transaction, getAddress, keccak256, parseEther, parseUnits, toQuantity} from '../app/vendor/ethers-6.17.0.js';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const MAIN_RPC = ELY_RPC_URL;
const DAY = 86_400_000;
const marketAbi = new Interface(['function epoch() view returns(uint64)', 'function closesAt() view returns(uint64)',
    'function orderCount() view returns(uint256)', 'function clear(uint64)']);
const agentAbi = new Interface(['function market() view returns(address)', 'function nextId() view returns(uint256)',
    'function instructions(uint256) view returns(address,bool,uint64,uint64,uint64,uint64,uint8,uint64,uint64)',
    'function execute(uint256)']);
const options = Object.fromEntries(['rpc','state-dir','private-spool','local','release','poll-ms','max-gas','max-gwei','max-tx-eth','daily-eth','max-tx-native','daily-native'].map(k => [k,{type:'string'}]));
for (const k of ['init','once','status','broadcast-mainnet','legacy-exits-only','private-only','help']) options[k] = {type:'boolean'};
const {values: args} = parseArgs({options});
if (args.help) {
    console.log(`node tools/agent_keeper.mjs [--init | --status | --once] [--state-dir DIR]
  --local PAIR_JSON --rpc http://127.0.0.1:PORT    isolated 31337/31338, permits local sends
  --private-only --release FILE  sponsor native Elysium private batches without a legacy public market
  --broadcast-mainnet           explicitly permit sends after deployment readiness validation
  --legacy-exits-only    keep clearing public batches and suppress new public agent executions
  --private-spool DIR  sponsor sealed jobs for reviewed private venues with this same signer and fee budget
  --poll-ms N          delay between passes (local 5000, mainnet 15000, minimum 1000)
  --max-gas N          per transaction gas ceiling (5000000)
  --max-gwei N         gas price ceiling (2)
  --max-tx-native N    per transaction HYPE fee ceiling (0.002)
  --daily-native N     rolling 24-hour HYPE fee ceiling (0.01)
  --init               generate a dedicated signer offline, print only its address
  --status             read the latest local snapshot
  --once               run a single pass with the selected mode
  Dropped stale submissions get a five-minute grace period after failed revalidation.
  Recovery can spend gas on a revert to unblock the same previously submitted nonce.`);
    process.exit(0);
}
const json = obj => JSON.stringify(obj, (_,v) => typeof v === 'bigint' ? v.toString() : v);
const read = file => JSON.parse(fs.readFileSync(file,'utf8'));
const check = (condition,message) => { if (!condition) throw Error(message); };
const min = (...ns) => ns.reduce((a,b) => a < b ? a : b);
const local = args.local !== undefined;
const privateOnly=!!args['private-only'];
const manifest = local ? path.resolve(args.local) : path.resolve(args.release??path.join(ROOT,'app/private-markets.json'));
check(local || privateOnly, 'Public ELY settlement requires --private-only.');
const url = new URL(args.rpc ?? (local ? 'http://127.0.0.1:19545' : MAIN_RPC));
check(!local || (url.protocol === 'http:' && ['127.0.0.1','[::1]','localhost'].includes(url.hostname)), 'Local mode requires loopback HTTP.');
check(local || url.href === new URL(MAIN_RPC).href, 'Public mode uses the pinned ELY RPC.');
check(!local || !args['broadcast-mainnet'], 'Conflicting chain options.');
check([args.init,args.status,args.once].filter(Boolean).length <= 1, 'Select one command.');
const pollMs = Number(args['poll-ms'] ?? (local ? 5000 : 15000));
const maxGas = BigInt(args['max-gas'] ?? 5000000);
const maxFee = parseUnits(args['max-gwei'] ?? '2','gwei');
check(!args['max-tx-native'] || !args['max-tx-eth'] || args['max-tx-native']===args['max-tx-eth'],'Conflicting native transaction fee caps.');
const txCap = parseEther(args['max-tx-native'] ?? args['max-tx-eth'] ?? '0.002');
check(!args['daily-native'] || !args['daily-eth'] || args['daily-native']===args['daily-eth'],'Conflicting native daily fee caps.');
const dailyCap = parseEther(args['daily-native'] ?? args['daily-eth'] ?? '0.01');
check(Number.isSafeInteger(pollMs) && pollMs >= 1000 && pollMs <= 3600000, 'Invalid poll interval.');
check([maxGas,maxFee,txCap,dailyCap].every(v => v > 0n), 'Gas ceilings must be positive.');
process.umask(0o077);
const stateDir = path.resolve(args['state-dir'] ?? path.join(os.homedir(),'Library/Application Support/Folio-ELY',
    'keeper-' + (local ? (fs.existsSync(manifest) ? read(manifest).chainId : 31337) : 99901)));
function realDestination(p) {
    if (fs.existsSync(p)) return fs.realpathSync(p);
    return path.join(realDestination(path.dirname(p)),path.basename(p));
}
const physical = realDestination(stateDir);
check(physical !== ROOT && !physical.startsWith(ROOT + path.sep),'State and keys must live outside the website.');
fs.mkdirSync(stateDir,{recursive:true,mode:0o700});
const dirInfo = fs.lstatSync(stateDir);
check(dirInfo.isDirectory() && dirInfo.uid === process.getuid() && !(dirInfo.mode & 0o077), 'Use an owner-only state directory (0700).');
const keyPath = path.join(stateDir,'operator.key');
const statusPath = path.join(stateDir,'status.json');
function atomicWrite(file,data) {
    const tmp = file + '.' + process.pid + '.tmp';
    const fd = fs.openSync(tmp,fs.constants.O_EXCL | fs.constants.O_CREAT | fs.constants.O_WRONLY,0o600);
    try {
        fs.writeFileSync(fd,data);
        fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    try { fs.renameSync(tmp,file); } finally { fs.rmSync(tmp,{force:true}); }
}
if (args.status) { console.log(json(read(statusPath))); process.exit(0); }
if (args.init && !fs.existsSync(keyPath)) {
    // Hard-linking the completed file prevents concurrent initializers replacing a signer.
    const tmp = keyPath + '.' + process.pid + '.new';
    atomicWrite(tmp,Wallet.createRandom().privateKey + '\n');
    try { fs.linkSync(tmp,keyPath); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    finally { fs.rmSync(tmp,{force:true}); }
}
check(fs.existsSync(keyPath), 'Initialize the dedicated operator with --init.');
const fd = fs.openSync(keyPath,fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
let wallet;
try {
    const stat = fs.fstatSync(fd);
    check(stat.isFile() && stat.uid === process.getuid() && (stat.mode & 0o777) === 0o600, 'Operator key requires owner and mode 0600.');
    const key = fs.readFileSync(fd,'utf8').trim();
    check(/^0x[0-9a-fA-F]{64}$/.test(key),'Invalid dedicated operator key.');
    wallet = new Wallet(key);
} finally { fs.closeSync(fd); }
if (args.init) { console.log(json({operator:wallet.address,stateDir})); process.exit(0); }

const pair = read(manifest);
const chainId = pair.chainId;
check(local ? [31337,31338].includes(chainId) : chainId===ELY_CHAIN_ID,'Keeper manifest belongs to another chain.');
if(!local)requireDeploymentReady();
const initialPrivateReleases=privateOnly?sponsorReleases(pair,chainId):null;
check(!privateOnly || initialPrivateReleases.length>0,'No reviewed private venues are configured.');
const market = privateOnly?null:getAddress(pair.deployment);
check(privateOnly || pair.automation, 'No verified order-agent deployment is configured.');
const agent = privateOnly?null:getAddress(pair.automation);
check(privateOnly || market !== agent,'Market and agent must be distinct.');
class RetiredDeployment extends Error {}
function requireActivePair() {
    let current;
    try { current = read(manifest); }
    catch (e) { if (e.code !== 'ENOENT') throw e; }
    if(privateOnly){
        if(current?.chainId!==chainId || json(sponsorReleases(current,chainId))!==json(initialPrivateReleases))
            throw new RetiredDeployment('The reviewed private deployment changed.');
        return;
    }
    if (current?.chainId !== chainId || current.deployment?.toLowerCase() !== market.toLowerCase() ||
        current.automation?.toLowerCase() !== agent.toLowerCase()) {
        throw new RetiredDeployment('The configured deployment changed.');
    }
}
function release(address) {
    const file = path.join(path.dirname(manifest),'releases',address.toLowerCase() + '.json');
    const r = read(file);
    check(r.chainId === chainId && getAddress(r.market) === address && /^0x(?:[0-9a-fA-F]{2})+$/.test(r.runtime),
        'Invalid pinned release for ' + address);
    return {r,hash:keccak256(r.runtime)};
}
const marketRelease = privateOnly?null:release(market), agentRelease = privateOnly?null:release(agent);
check(privateOnly || getAddress(agentRelease.r.targetMarket) === market,'Adapter release targets a different market.');
const canSend = local || !!args['broadcast-mainnet'];
const spool = args['private-spool'] ? openSponsorSpool(args['private-spool'],ROOT) : null;
check(!privateOnly || spool,'Private-only settlement requires --private-spool.');
const privateManifest = privateOnly?manifest:path.join(path.dirname(manifest),'private-markets.json');
const privateReleases = () => sponsorReleases(read(privateManifest),chainId);
// Process death releases the SQLite OS lock automatically, including after SIGKILL.
const lock = new DatabaseSync(path.join(stateDir,'worker-lock.sqlite'));
try { lock.exec('BEGIN EXCLUSIVE'); } catch { throw Error('A keeper is already using this state directory.'); }
const db = new DatabaseSync(path.join(stateDir,'worker.sqlite'));
db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS metadata(k TEXT PRIMARY KEY,v TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS queue(id TEXT PRIMARY KEY,turn INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX IF NOT EXISTS queue_turn ON queue(turn);
    CREATE TABLE IF NOT EXISTS fees(hash TEXT PRIMARY KEY,at INTEGER NOT NULL,wei TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS sponsor_results(name TEXT PRIMARY KEY, body TEXT NOT NULL, terminal INTEGER NOT NULL, dirty INTEGER NOT NULL);`);
const get = k => { const row = db.prepare('SELECT v FROM metadata WHERE k=?').get(k); return row && JSON.parse(row.v); };
const set = (k,v) => db.prepare('INSERT OR REPLACE INTO metadata(k,v) VALUES(?,?)').run(k,json(v));
const transact = fn => {
    db.exec('BEGIN IMMEDIATE');
    try { fn(); db.exec('COMMIT'); } catch(e) { db.exec('ROLLBACK'); throw e; }
};
const identity = privateOnly?[chainId,'private-only',initialPrivateReleases,wallet.address]:[chainId,market,marketRelease.hash,agent,agentRelease.hash,wallet.address];
check(!get('identity') || json(get('identity')) === json(identity),'State belongs to a different signer or release. Use a distinct state directory.');
set('identity',identity);
const spent = () => db.prepare('SELECT wei FROM fees WHERE at >= ?').all(Date.now()-DAY).reduce((n,r) => n+BigInt(r.wei),0n);

let serial = 0;
async function batch(calls) {
    const requests = calls.map(([method,params]) => ({jsonrpc:'2.0',method,params,id:++serial}));
    return sendKeeperRpcBatch(url,requests);
}
const rpc = async (method,params=[]) => (await batch([[method,params]]))[0];
const call = (abi,to,name,args,tag) => ['eth_call',[{to,data:abi.encodeFunctionData(name,args)},tag]];
const decode = (abi,name,data) => abi.decodeFunctionResult(name,data);
async function verifyCode(tag) {
    if(privateOnly){
        let first=true;
        const codeByMarket=new Map();
        for(const release of privateReleases()){
            if(!first)await delay(750);
            first=false;
            const abi=venueInterface(sponsorAbi,release.marketId);
            const fields=['operator','base','quote'];
            let code=codeByMarket.get(release.market);
            if(code===undefined){code=await rpc('eth_getCode',[release.market,tag]);codeByMarket.set(release.market,code);}
            const words=await batch(fields.map(key=>call(abi,release.market,key,[],tag)));
            check(keccak256(code)===release.runtimeHash && fields.every((key,i)=>decode(abi,key,words[i])[0]===release[key]),'Private settlement runtime or token scope changed.');
        }
        return;
    }
    const [m,a,target] = await batch([['eth_getCode',[market,tag]],['eth_getCode',[agent,tag]],call(agentAbi,agent,'market',[],tag)]);
    check(keccak256(m) === marketRelease.hash && keccak256(a) === agentRelease.hash &&
          getAddress(decode(agentAbi,'market',target)[0]) === market,'Chain runtime or adapter target differs from release.');
}
function recordSponsorResult(action,state,hashes=[],hash=null) {
    if (action.kind !== 'private') return;
    const body = {format:'folio-sponsor-result-v1',chainId,...(action.marketId===undefined?{}:{marketId:action.marketId}),market:action.market,batchId:action.id,
        state,txHash:hash,hashes};
    db.prepare('INSERT OR REPLACE INTO sponsor_results VALUES(?,?,?,1)').run(
        jobName(action.market,action.id,action.marketId),json(body),state === 'submitted' ? 0 : 1);
}
function flushSponsorResults() {
    if (!spool) return;
    for (const r of db.prepare('SELECT name,body FROM sponsor_results WHERE dirty=1 LIMIT 16').all()) {
        check(sponsorFilename.test(r.name),'Invalid sponsor result journal.');
        atomicWrite(path.join(spool,'results',r.name),r.body+'\n');
        db.prepare('UPDATE sponsor_results SET dirty=0 WHERE name=?').run(r.name);
    }
}
function sponsorCandidates(s) {
    if (!spool) return [];
    const names = fs.readdirSync(path.join(spool,'jobs')).filter(n=>sponsorFilename.test(n)).sort();
    if (!names.length) return [];
    const releases = privateReleases(), actions = [];
    const cursor = Number(get('sponsorCursor') ?? 0) % names.length;
    let examined = 0;
    while (examined < Math.min(names.length,32) && actions.length < 4) {
        const name = names[(cursor+examined++) % names.length];
        if (db.prepare('SELECT 1 FROM sponsor_results WHERE name=? AND terminal=1').get(name)) continue;
        let action;
        try { action = readSealedJob(spool,name,releases,chainId); }
        catch { s.ignoredSponsorFiles = (s.ignoredSponsorFiles ?? 0)+1; continue; }
        if (BigInt(action.expiry) <= BigInt(s.timestamp)) {
            if (canSend) recordSponsorResult(action,'excluded');
        } else actions.push(action);
    }
    set('sponsorCursor',(cursor+examined)%names.length);
    return actions;
}
function actionTx(action) {
    if (action.kind === 'private') return privateActionTx(action,chainId);
    check(['clear','execute'].includes(action.kind) && /^\d+$/.test(action.id),'Invalid journal action.');
    return action.kind === 'clear' ? {to:market,data:marketAbi.encodeFunctionData('clear',[action.id])}
                                   : {to:agent,data:agentAbi.encodeFunctionData('execute',[action.id])};
}
function checkedPending(p) {
    const tx = Transaction.from(p.raw);
    const route = actionTx(p.action);
    check(tx.hash === p.hash && tx.from === wallet.address && tx.chainId === BigInt(chainId) && tx.to === route.to &&
        tx.data === route.data && tx.value === 0n && tx.type === 2 && tx.accessList.length === 0 && tx.nonce === p.nonce &&
        tx.gasLimit * tx.maxFeePerGas === BigInt(p.reserve),'Invalid pending transaction journal.');
    return tx;
}
function settle(p,cost,result,hash=p.hash) {
    transact(() => {
        db.prepare('INSERT OR REPLACE INTO fees VALUES(?,?,?)').run(hash,Date.now(),String(cost));
        db.prepare('DELETE FROM fees WHERE at < ?').run(Date.now()-DAY);
        const hashes = pendingInfo(p).hashes;
        set('lastTx',{hash,hashes,action:publicAction(p.action),result,feeWei:String(cost)});
        recordSponsorResult(p.action,result,hashes,hash);
        set('pending',null);
    });
}
const confirmations = local ? 1 : 6;
const resendMs = 60_000;
const staleGraceMs = 5*60_000;
const max = (...ns) => ns.reduce((a,b) => a > b ? a : b);
const bump = n => max(n+1n,(n*9n+7n)/8n);
// Sponsor jobs share the public keeper's ledger and can only tighten these hard maxima.
const sponsorCaps = {gas:5_000_000n,gwei:parseUnits('2','gwei'),tx:parseEther('0.002'),day:parseEther('0.01')};
const gasCap = a => a.kind === 'private' ? min(maxGas,sponsorCaps.gas) : maxGas;
const dailyRoom = a => max(0n,(a.kind === 'private' ? min(dailyCap,sponsorCaps.day) : dailyCap)-spent());
const ceiling = (gas,balance,remaining,a) => a.kind === 'private'
    ? min(maxFee,sponsorCaps.gwei,txCap/gas,sponsorCaps.tx/gas,remaining/gas,balance/gas)
    : min(maxFee,txCap/gas,remaining/gas,balance/gas);
function pendingInfo(p) {
    return {hash:p.hash,hashes:[...(p.previous ?? []).map(old => old.hash),p.hash],action:publicAction(p.action),nonce:p.nonce};
}
async function signAction(action,nonce,gasLimit,fee,tip,previous=[]) {
    const raw = await wallet.signTransaction({...actionTx(action),chainId,nonce,type:2,value:0n,gasLimit,
        maxFeePerGas:fee,maxPriorityFeePerGas:tip});
    return {hash:keccak256(raw),raw,nonce,reserve:String(gasLimit*fee),action,sentAt:0,previous};
}
async function maintainPending(p,head,s) {
    const tx = checkedPending(p);
    const previous = p.previous ?? []; // Older journals contain only the original transaction.
    for (const old of previous) {
        const prior = checkedPending({...old,nonce:p.nonce,action:p.action});
        check(prior.gasLimit === tx.gasLimit && prior.maxFeePerGas < tx.maxFeePerGas &&
              prior.maxPriorityFeePerGas < tx.maxPriorityFeePerGas,'Invalid replacement lineage.');
    }
    if (args['legacy-exits-only'] && p.action.kind === 'execute' && !p.sentAt && !previous.length) {
        // The write-ahead record predates submission. Reconciliation of any attempted send continues below.
        set('pending',null); s.pending=null; return 'discarded-unsent';
    }
    s.pending = pendingInfo(p);
    // Only one hash for this signer/nonce can have a canonical receipt. Check older
    // attempts too: they can win the race even after the replacement RPC succeeds.
    const hashes = [...s.pending.hashes].reverse();
    for (let i=0; i<hashes.length; i+=16) {
        const group = hashes.slice(i,i+16);
        const results = await batch(group.map(hash => ['eth_getTransactionReceipt',[hash]]));
        for (const [index,receipt] of results.entries()) {
            if (!receipt) continue;
            const canonical = await rpc('eth_getBlockByNumber',[receipt.blockNumber,false]);
            if (canonical?.hash !== receipt.blockHash) continue;
            if (BigInt(head.number)-BigInt(receipt.blockNumber)+1n < BigInt(confirmations)) return 'confirming';
            check(receipt.transactionHash === group[index] && getAddress(receipt.from) === wallet.address &&
                  getAddress(receipt.to) === tx.to,'Unexpected receipt.');
            const cost = BigInt(receipt.gasUsed) * BigInt(receipt.effectiveGasPrice) + BigInt(receipt.l1Fee ?? 0);
            settle(p,cost,receipt.status === '0x1' ? 'confirmed' : 'reverted',group[index]);
            s.pending = null; s.lastTx = get('lastTx');
            return s.lastTx.result;
        }
    }
    if (BigInt(await rpc('eth_getTransactionCount',[wallet.address,head.number])) > BigInt(p.nonce)) {
        const safeHeight = BigInt(head.number) - BigInt(confirmations-1);
        if (safeHeight < 0n || BigInt(await rpc('eth_getTransactionCount',[wallet.address,toQuantity(safeHeight)])) <= BigInt(p.nonce)) return 'confirming';
        // An external transaction consumed the nonce. Reserve the highest signed fee once.
        settle(p,p.reserve,'nonce-consumed'); s.pending = null; s.lastTx = get('lastTx');
        return 'nonce-consumed';
    }
    if (p.action.kind === 'private' && BigInt(s.timestamp) >= BigInt(p.action.expiry)) {
        if (!p.sentAt && !previous.length) {
            set('pending',null); s.pending=null; return 'discarded-unsent';
        }
        const safe = BigInt(head.number)-BigInt(confirmations-1);
        if (safe >= 0n && Date.now()-p.sentAt >= resendMs) {
            const [finalHead,next,known] = await batch([['eth_getBlockByNumber',[toQuantity(safe),false]],
                ['eth_getTransactionCount',[wallet.address,'pending']],['eth_getTransactionByHash',[p.hash]]]);
            // A copy that resurfaces after expiry can only consume gas. Account for its full
            // signed fee before returning the nonce to the shared worker.
            if (!known && finalHead?.timestamp && BigInt(finalHead.timestamp) >= BigInt(p.action.expiry) &&
                BigInt(next) === BigInt(p.nonce)) {
                settle(p,p.reserve,'excluded');
                s.pending=null; s.lastTx=get('lastTx');
                return 'expired-sponsor';
            }
        }
        return 'waiting-contract';
    }
    if (!canSend || (p.action.kind === 'private' && !spool)) return 'observe-only';
    const base = BigInt(head.baseFeePerGas), quote = BigInt(await rpc('eth_gasPrice'));
    const tip = max(quote-base,0n);
    const underpriced = tx.maxFeePerGas < base+tip || tx.maxPriorityFeePerGas < tip;
    const due = Date.now()-p.sentAt >= resendMs;
    if (!underpriced && !due) return 'pending';
    let known = await rpc('eth_getTransactionByHash',[p.hash]);
    if (known?.blockHash) {
        const block = await rpc('eth_getBlockByNumber',[known.blockNumber,false]);
        if (block?.hash === known.blockHash) return 'confirming';
        known = null;
    }
    // An affordable transaction already in the pool can use its nonce without another send.
    if (known && !underpriced) return 'pending';
    if (p.action.kind === 'private') {
        // Never deliberately broadcast a stale private batch to clear a nonce. A canonical
        // independent transaction or the earlier signed attempt can still be observed.
        await verifyPrivateTarget(p.action,privateReleases(),head.number,rpc);
        if (!await executable(p.action,s)) {
            if (!p.sentAt && !previous.length) {
                set('pending',null); s.pending=null; return 'discarded-unsent';
            }
            return 'waiting-contract';
        }
    }
    let stale = false;
    if (due) {
        stale = p.action.kind !== 'private' && !await executable(p.action,s);
        if (stale && !p.sentAt && !previous.length) {
            // The write-ahead entry predates the first send attempt. No signed bytes left this worker.
            set('pending',null); s.pending = null;
            return 'discarded-unsent';
        }
        if (stale) {
            if (!p.staleSince) { p.staleSince = Date.now(); set('pending',p); }
            s.pending.recoveryAfter = new Date(p.staleSince+staleGraceMs).toISOString();
            if (Date.now()-p.staleSince < staleGraceMs) return 'waiting-contract';
            // A dropped replacement can leave an affordable earlier attempt in the pool.
            const affordable = previous.filter(old => {
                const prior = Transaction.from(old.raw);
                return prior.maxFeePerGas >= base+tip && prior.maxPriorityFeePerGas >= tip;
            });
            for (let i=0; i<affordable.length; i+=16) {
                const knownOlder = await batch(affordable.slice(i,i+16).map(old => ['eth_getTransactionByHash',[old.hash]]));
                if (knownOlder.some(attempt => attempt && !attempt.blockHash)) return 'pending';
            }
        } else if (p.staleSince) {
            delete p.staleSince; set('pending',p);
        }
    }
    const remaining = dailyRoom(p.action), balance = BigInt(s.balanceWei);
    const cap = ceiling(tx.gasLimit,balance,remaining,p.action);
    if (tx.gasLimit > gasCap(p.action)) return 'waiting-gas-limit';
    const replace = underpriced;
    const newTip = replace ? max(tip,bump(tx.maxPriorityFeePerGas)) : tx.maxPriorityFeePerGas;
    const minimum = replace ? max(bump(tx.maxFeePerGas),base+newTip) : tx.maxFeePerGas;
    if (minimum > cap) {
        s.pending.requiredFeePerGas = String(minimum);
        s.pending.allowedFeePerGas = String(cap);
        s.pending.blockedBy = cap === remaining/tx.gasLimit ? 'daily-eth' : cap === balance/tx.gasLimit ?
            'balance' : cap === txCap/tx.gasLimit ? 'max-tx-eth' : 'max-gwei';
        return 'waiting-gas-price';
    }
    if (!due) return 'pending';
    // Once the grace period expires, only the previously submitted intent may consume
    // this nonce. A revert settles the nonce and its actual fee just like any mined receipt.
    let attempt = p;
    if (replace) {
        const fee = min(cap,max(minimum,2n*base+newTip));
        attempt = await signAction(p.action,p.nonce,tx.gasLimit,fee,newTip,
            [...previous,{hash:p.hash,raw:p.raw,reserve:p.reserve}]);
        if (stale) attempt.staleSince = p.staleSince;
    }
    await submit(attempt);
    s.pending = pendingInfo(attempt);
    return stale ? 'recovering-nonce' : replace ? 'repriced' : 'submitted';
}
async function executable(action,s) {
    if (action.kind === 'clear' && (action.id !== s.epoch || s.orderCount === '0' || BigInt(s.timestamp)<BigInt(s.closesAt))) return false;
    try { await rpc('eth_call',[{from:wallet.address,...actionTx(action)},'latest']); return true; }
    catch (e) { if (e.reverted) return false; throw e; }
}
async function submit(p) {
    check(canSend && Number(BigInt(await rpc('eth_chainId'))) === chainId,'Broadcast on this chain is disabled.');
    await verifyCode('latest');
    const signed = checkedPending(p);
    if (p.action.kind === 'private') {
        check(spool,'Private sponsorship disabled.');
        const balance = BigInt(await rpc('eth_getBalance',[wallet.address,'latest']));
        check(signed.gasLimit <= gasCap(p.action) && signed.maxFeePerGas <= ceiling(signed.gasLimit,balance,dailyRoom(p.action),p.action),
            'Private sponsorship budget changed.');
        await verifyPrivateTarget(p.action,privateReleases(),'latest',rpc);
        check(await executable(p.action,{}),'Private batch is no longer executable.');
    }
    requireActivePair();
    transact(() => {
        set('pending',{...p,sentAt:Date.now()});
        recordSponsorResult(p.action,'submitted',pendingInfo(p).hashes,p.hash);
    });
    const hash = await rpc('eth_sendRawTransaction',[p.raw]);
    check(hash === p.hash,'RPC returned an unexpected transaction hash.');
}
let verifiedAt = 0;
async function scan(head,nextId) {
    const checkpoint = get('checkpoint');
    let rewind = false;
    if (checkpoint && head.hash !== checkpoint.hash && head.parentHash !== checkpoint.hash) {
        const canonical = await rpc('eth_getBlockByNumber',[checkpoint.number,false]);
        rewind = canonical?.hash !== checkpoint.hash;
    }
    let cursor = rewind ? 1n : BigInt(get('cursor') ?? '1');
    if (cursor > nextId) { rewind = true; cursor = 1n; }
    // New tasks and retries both get bounded shares. Store only unresolved IDs.
    const ids = [];
    for (; cursor < nextId && ids.length < 8; cursor++) ids.push(String(cursor));
    if (!rewind) ids.push(...db.prepare('SELECT id FROM queue ORDER BY turn,rowid LIMIT 4').all().map(r => r.id));
    const rows = ids.length ? await batch(ids.map(id => call(agentAbi,agent,'instructions',[id],head.number))) : [];
    transact(() => {
        if (rewind) db.exec('DELETE FROM queue');
        for (const [i,raw] of rows.entries()) {
            const task = decode(agentAbi,'instructions',raw);
            const id = ids[i];
            if (task[6] === 1n && task[5] > BigInt(head.timestamp)) {
                db.prepare('INSERT OR IGNORE INTO queue(id,turn) VALUES(?,?)').run(id,Date.now());
            } else db.prepare('DELETE FROM queue WHERE id=?').run(id);
        }
        set('cursor',cursor); set('checkpoint',{number:head.number,hash:head.hash});
    });
    return db.prepare('SELECT id FROM queue ORDER BY turn,rowid LIMIT 4').all().map(row => row.id);
}
async function tick(s) {
    requireActivePair();
    const [chain,head] = await batch([['eth_chainId',[]],['eth_getBlockByNumber',['latest',false]]]);
    check(Number(BigInt(chain)) === chainId,'RPC chain differs from selected chain.');
    check(head?.hash && head.number && head.baseFeePerGas,'Invalid EIP-1559 head.');
    s.block = BigInt(head.number).toString(); s.timestamp = BigInt(head.timestamp).toString();
    if (Date.now()-verifiedAt > 3600000) { await verifyCode(head.number); verifiedAt = Date.now(); }
    let ids=[];
    if(privateOnly){
        const [bal]=await batch([['eth_getBalance',[wallet.address,head.number]]]);
        s.balanceWei=BigInt(bal).toString();s.epoch='0';s.closesAt='0';s.orderCount='0';s.trackedQueued=0;s.privateOnly=true;
    } else {
    const [bal,ep,end,count,next] = await batch([['eth_getBalance',[wallet.address,head.number]],call(marketAbi,market,'epoch',[],head.number),
        call(marketAbi,market,'closesAt',[],head.number),call(marketAbi,market,'orderCount',[],head.number),call(agentAbi,agent,'nextId',[],head.number)]);
    s.balanceWei = BigInt(bal).toString(); s.epoch = String(decode(marketAbi,'epoch',ep)[0]);
    s.closesAt = String(decode(marketAbi,'closesAt',end)[0]); s.orderCount = String(decode(marketAbi,'orderCount',count)[0]);
    const nextId = decode(agentAbi,'nextId',next)[0];
    check(nextId >= 1n,'Invalid adapter cursor.');
    ids = args['legacy-exits-only'] ? [] : await scan(head,nextId);
    if (args['legacy-exits-only']) s.legacyExitsOnly=true;
    s.nextId = String(nextId); s.scanCursor = get('cursor'); s.trackedQueued = db.prepare('SELECT count(*) AS n FROM queue').get().n;
    }
    s.lastTx = get('lastTx') ?? null; s.pending = null;
    const pending = get('pending');
    if (pending) return maintainPending(pending,head,s);
    const closing = s.orderCount !== '0' && BigInt(s.timestamp) >= BigInt(s.closesAt);
    let sponsored=[];
    try { sponsored=sponsorCandidates(s); }
    catch { s.privateSponsor='private release or spool unavailable'; }
    const ordinary=ids.map(id=>({kind:'execute',id}));
    // An active private market and public queue alternate first chance at the same nonce.
    const candidates = closing ? [{kind:'clear',id:s.epoch}] :
        get('lastTx')?.action?.kind === 'private' ? [...ordinary,...sponsored] : [...sponsored,...ordinary];
    s.action = candidates[0] ?? null;
    if (!canSend) return 'observe-only';
    if (s.balanceWei === '0') return 'waiting-funds';
    if (!s.action) return 'watching';
    if (dailyCap <= spent()) return 'waiting-fee-budget';
    // Retry the oldest unresolved instructions first, rotating even when an action exceeds its gas ceiling.
    let gasLimit, blocked = 'waiting-contract';
    for (const action of candidates) {
        s.action = action;
        if (dailyRoom(action) <= 0n) { blocked='waiting-fee-budget'; continue; }
        if (action.kind === 'execute') db.prepare('UPDATE queue SET turn=? WHERE id=?').run(Date.now(),action.id);
        if (action.kind === 'private') {
            try { await verifyPrivateTarget(action,privateReleases(),head.number,rpc); }
            catch { s.privateSponsor='private venue verification pending'; continue; }
        }
        try {
            const gas = BigInt(await rpc('eth_estimateGas',[{from:wallet.address,...actionTx(action)},'pending']));
            const buffered = (gas*12n+9n)/10n;
            if (buffered > gasCap(action)) { blocked = 'waiting-gas-limit'; continue; }
            gasLimit = buffered;
            break;
        } catch (e) { if (!e.reverted) throw e; }
    }
    if (gasLimit === undefined) return blocked;
    const [quote,nonce,pendingNonce] = await batch([['eth_gasPrice',[]],['eth_getTransactionCount',[wallet.address,'latest']],
        ['eth_getTransactionCount',[wallet.address,'pending']]]);
    if (BigInt(nonce) !== BigInt(pendingNonce)) return 'waiting-operator-nonce';
    const remaining=dailyRoom(s.action);
    const cap = ceiling(gasLimit,BigInt(s.balanceWei),remaining,s.action);
    const price = BigInt(quote), base = BigInt(head.baseFeePerGas);
    if (cap < (price > base ? price : base) || cap === 0n) {
        if (BigInt(s.balanceWei)/gasLimit === cap) return 'waiting-funds';
        return remaining/gasLimit === cap ? 'waiting-fee-budget' : 'waiting-gas-price';
    }
    const n = Number(BigInt(nonce));
    check(Number.isSafeInteger(n),'Unsupported account nonce.');
    const tip = max(price-base,0n);
    const p = await signAction(s.action,n,gasLimit,min(cap,max(2n*base+tip,1n)),tip);
    set('pending',p); // Write-ahead journal precedes network I/O.
    s.pending = pendingInfo(p);
    await submit(p);
    return 'submitted';
}

let stopping = false;
const sleep = new AbortController();
for (const signal of ['SIGINT','SIGTERM']) process.on(signal,() => { stopping = true; sleep.abort(); });
let previous = '', failures = 0;
do {
    const s = {chainId,market,agent,operator:wallet.address,mode:local?'local':canSend?'public-broadcast':'observe-only'};
    try { s.status = await tick(s); failures = 0; }
    catch (e) {
        if (e instanceof RetiredDeployment) {
            s.status = 'retired'; stopping = true;
            const p = get('pending');
            s.pending = p ? pendingInfo(p) : null;
        } else { s.status = 'error'; s.error = String(e.message).slice(0,240); failures++; }
    }
    s.updatedAt = new Date().toISOString(); s.spent24hWei = String(spent());
    s.action=publicAction(s.action);
    try { flushSponsorResults(); }
    catch { s.privateSponsor='result export pending'; }
    atomicWrite(statusPath,json(s)+'\n');
    const change = json([s.status,s.error,s.pending?.hash,s.lastTx?.hash,s.balanceWei]);
    if (change !== previous || args.once) console.log(json(s));
    previous = change;
    if (args.once) { if (failures) process.exitCode = 1; break; }
    if (!stopping) await delay(Math.max(pollMs,Math.min(60000,pollMs * 2**Math.min(failures,5))),null,{signal:sleep.signal}).catch(e => { if (e.name !== 'AbortError') throw e; });
} while (!stopping);
db.close(); lock.close();
