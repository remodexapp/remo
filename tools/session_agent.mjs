// Node.js 22.13+. The Node agent and its signing state run outside the browser.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {parseArgs} from 'node:util';
import {fileURLToPath} from 'node:url';
const script=fileURLToPath(import.meta.url);
import {check,uint64,requestId,withSessionState,sessionSigner} from './session_state.mjs';
import {Interface, Transaction, getAddress, keccak256} from '../app/vendor/ethers-6.17.0.js';

const marketAbi = new Interface([
    'function epoch() view returns (uint64)',
    'function mandateOf(address,address) view returns (uint64 version,bool buy,uint64 expiry,uint128 maxOrderSpend,uint128 totalSpend,uint128 spent,uint128 reserved)',
    'function submitOrder(uint64,uint64,address,bool,uint64,uint64) returns (uint64)',
    'event OrderSubmitted(uint64 indexed epochId,uint64 indexed id,address indexed owner,address agent,bool buy,uint64 lots,uint64 limitPrice,uint64 version)',
]);
const json = value => JSON.stringify(value, (_,v) => typeof v === 'bigint' ? String(v) : v);
const read = file => JSON.parse(fs.readFileSync(file,'utf8'));
function network(args) {
    const local = args.local !== undefined;
    check(local,'The retired public session agent is unavailable; use the REMO private agent with a verified release.');
    const url = new URL(args.rpc ?? 'http://127.0.0.1:19545');
    check(url.protocol === 'http:' && ['localhost','127.0.0.1','[::1]'].includes(url.hostname),
        'The legacy session agent only accepts a loopback local deployment.');
    const manifest = read(args.local);
    const market = getAddress(manifest.deployment ?? manifest.market);
    const chainId = manifest.chainId;
    check([31337,31338].includes(chainId),'Unexpected local deployment.');
    const release = manifest.runtime ? manifest : read(path.join(path.dirname(path.resolve(args.local)),'releases',market.toLowerCase()+'.json'));
    check(release.chainId === chainId && getAddress(release.market) === market && /^0x(?:[a-fA-F0-9]{2})+$/.test(release.runtime),'Invalid market release.');
    async function rpc(method,params=[]) {
        const response = await fetch(url,{method:'POST',redirect:'error',headers:{'content-type':'application/json'},
            body:json({id:1,jsonrpc:'2.0',method,params}),signal:AbortSignal.timeout(12000)});
        check(response.ok,'RPC HTTP error '+response.status);
        const reply = await response.json();
        check(reply.id === 1 && reply.jsonrpc === '2.0' && Object.hasOwn(reply,'result') && !reply.error,
            method+' rejected by RPC'+(reply.error ? ' ('+reply.error.code+')' : '')+'.');
        return reply.result;
    }
    async function call(name,args,block) {
        const response = await rpc('eth_call',[{to:market,data:marketAbi.encodeFunctionData(name,args)},block]);
        return marketAbi.decodeFunctionResult(name,response);
    }
    return {market,chainId,runtimeHash:keccak256(release.runtime),rpc,call};
}

function validateGrant(mandate,version,timestamp) {
    check(mandate.version === BigInt(version),'Mandate version changed. Inspect the owner grant and explicitly bind its version.');
    check(mandate.expiry > BigInt(timestamp),'Mandate has expired or was revoked.');
}
async function observed(net,row,owner,agent) {
    const tx = Transaction.from(row.raw);
    const {side,lots,limitPriceMicros} = JSON.parse(row.instruction);
    const data = marketAbi.encodeFunctionData('submitOrder',[row.epoch,row.version,owner,side==='buy',lots,limitPriceMicros]);
    check(tx.from === agent && tx.to === net.market && tx.value === 0n && tx.chainId === BigInt(net.chainId) &&
        tx.nonce === row.nonce && tx.data === data,'Journaled transaction does not match its instruction.');
    const summary = {requestId:row.id,hash:tx.hash,nonce:tx.nonce,epoch:row.epoch,version:row.version};
    const receipt = await net.rpc('eth_getTransactionReceipt',[tx.hash]);
    if (receipt) {
        check(receipt.transactionHash === tx.hash && getAddress(receipt.to) === net.market && getAddress(receipt.from) === agent,'Unexpected transaction receipt.');
        if (BigInt(receipt.status) === 0n) return {...summary,status:'reverted',block:receipt.blockNumber};
        const events = receipt.logs.filter(l => getAddress(l.address) === net.market).map(l => marketAbi.parseLog(l)).filter(Boolean);
        const event = events.find(e => e.name === 'OrderSubmitted' && e.args.owner === owner && e.args.agent === agent &&
            e.args.version === BigInt(row.version) && e.args.epochId === BigInt(row.epoch) && e.args.buy === (side==='buy') &&
            e.args.lots === BigInt(lots) && e.args.limitPrice === BigInt(limitPriceMicros));
        check(BigInt(receipt.status) === 1n && event,'Missing OrderSubmitted evidence.');
        return {...summary,status:'included',orderId:String(event.args.id),block:receipt.blockNumber};
    }
    const seen = await net.rpc('eth_getTransactionByHash',[tx.hash]);
    return {...summary,status:seen ? 'submitted' : 'unobserved'};
}

export async function runSession(command,args={}) {
    check(['init','bind','order','status'].includes(command),'Select init, bind, order or status.');
    check(args.stock === undefined || ['NVDA','AAPL'].includes(args.stock),'Select --stock NVDA or AAPL.');
    const dir = path.resolve(args['state-dir'] ?? path.join(os.homedir(),'Library/Application Support/Folio-ELY/session-'+(args.local?'local':'99901')+(args.stock==='AAPL'?'-aapl':'')));
    check(args.broadcast === undefined || typeof args.broadcast === 'boolean','broadcast must be a boolean.');
    return withSessionState(dir,'session.sqlite',`CREATE TABLE IF NOT EXISTS orders (id TEXT PRIMARY KEY, instruction TEXT NOT NULL, version TEXT NOT NULL,
                    epoch TEXT NOT NULL, nonce INTEGER NOT NULL, raw TEXT NOT NULL);
                CREATE INDEX IF NOT EXISTS by_nonce ON orders(nonce);`,async db => {
        const {wallet,binding}=sessionSigner(db,command), agent=wallet.address;
        if (command === 'init') return {agent,stateDir:dir};
        const net = network(args), {rpc,market,chainId,runtimeHash} = net;
        const [chain,head,code] = await Promise.all([rpc('eth_chainId'),rpc('eth_getBlockByNumber',['latest',false]),rpc('eth_getCode',[market,'latest'])]);
        check(BigInt(chain) === BigInt(chainId) && keccak256(code) === runtimeHash,'RPC chain or market runtime differs from release.');
        if (binding) check(binding.market === market && binding.chainId === chainId && binding.agent === agent && binding.runtimeHash === runtimeHash,
            'Session is bound to another signer, chain or market release.');
        if (command === 'bind') {
            const owner = getAddress(args.owner), version = uint64(args.version,'--version');
            check(owner !== agent && (!binding || binding.owner === owner),'This session requires a separate owner and binds to one owner.');
            const m = await net.call('mandateOf',[owner,agent],head.number);
            validateGrant(m,version,head.timestamp);
            db.prepare('UPDATE session SET binding=? WHERE id=1').run(json({owner,agent,market,chainId,runtimeHash,version}));
            return {owner,agent,market,chainId,version,side:m.buy?'buy':'sell',expiry:String(m.expiry),maxOrderSpend:String(m.maxOrderSpend),totalSpend:String(m.totalSpend)};
        }
        check(binding,'Bind the confirmed mandate version first.');
        const {owner,version} = binding, id = requestId(args);
        let row = db.prepare('SELECT * FROM orders WHERE id=?').get(id);
        if (command === 'status') {
            check(row,'No signed order with this request ID.');
            return observed(net,row,owner,agent);
        }
        const {side} = args;
        check(['buy','sell'].includes(side),'Use --side buy or sell.');
        const lots = uint64(args.lots,'--lots'), limitPriceMicros = uint64(args['limit-price-micros'],'--limit-price-micros');
        const instruction = json({side,lots,limitPriceMicros});
        if (row) {
            check(row.instruction === instruction && row.version === version,'Request ID already belongs to another instruction or grant.');
            const prior = await observed(net,row,owner,agent);
            if (prior.status !== 'unobserved' || !args.broadcast) return prior;
        }
        const [m,[epoch]] = await Promise.all([net.call('mandateOf',[owner,agent],head.number),net.call('epoch',[],head.number)]);
        validateGrant(m,version,head.timestamp);
        check((side==='buy') === m.buy,'Side outside mandate.');
        const spend = BigInt(lots)*(m.buy ? BigInt(limitPriceMicros) : 1n);
        check(spend <= m.maxOrderSpend && spend+m.reserved+m.spent <= m.totalSpend,'Order exceeds mandate cap.');
        check(!row || row.epoch === String(epoch),'Journaled order belongs to an earlier epoch.');
        const data = marketAbi.encodeFunctionData('submitOrder',[epoch,version,owner,m.buy,lots,limitPriceMicros]);
        const tx = {from:agent,to:market,data};
        await rpc('eth_call',[tx,'pending']);
        if (!args.broadcast) return {status:'simulated',requestId:id,owner,agent,market,chainId,version,epoch:String(epoch),side,lots,limitPriceMicros};
        if (!row) {
            const [next,estimate,quote,balance] = await Promise.all([rpc('eth_getTransactionCount',[agent,'pending']),
                rpc('eth_estimateGas',[tx]),rpc('eth_gasPrice'),rpc('eth_getBalance',[agent,'pending'])]);
            const nonce = Number(BigInt(next));
            check(Number.isSafeInteger(nonce),'Unsafe account nonce.');
            // If an ambiguous send never reached the pool, only its exact bytes may use this
            // nonce while its grant and epoch can still execute. Other IDs must wait.
            const conflict = db.prepare('SELECT id FROM orders WHERE nonce>=? AND version=? AND epoch=? LIMIT 1').get(nonce,version,String(epoch));
            check(!conflict,'Retry the previous request ID first: '+conflict?.id);
            const gasLimit = (BigInt(estimate)*12n+9n)/10n, base = BigInt(head.baseFeePerGas ?? 0);
            const priority = BigInt(quote)>base ? BigInt(quote)-base : 1n;
            const maxFeePerGas = 2n*base+priority;
            check(maxFeePerGas <= 2_000_000_000n && gasLimit <= 5_000_000n && gasLimit*maxFeePerGas <= 2_000_000_000_000_000n,
                'Estimated execution fees exceed session limits.');
            check(BigInt(balance) >= gasLimit*maxFeePerGas,'Session needs native ETH for execution gas.');
            const raw = await wallet.signTransaction({type:2,chainId:net.chainId,nonce,to:market,data,gasLimit,maxFeePerGas,maxPriorityFeePerGas:priority});
            db.prepare('INSERT INTO orders VALUES(?,?,?,?,?,?)').run(id,instruction,version,String(epoch),nonce,raw);
            row = db.prepare('SELECT * FROM orders WHERE id=?').get(id);
        }
        // The immutable raw transaction is committed before contacting the RPC. A lost
        // submit response is recoverable by repeating this ID and identical instruction.
        const hash = await rpc('eth_sendRawTransaction',[row.raw]);
        check(hash === keccak256(row.raw),'RPC returned an unexpected transaction hash.');
        const result = await observed(net,row,owner,agent);
        return result.status === 'unobserved' ? {...result,status:'submitted'} : result;
    });
}

if (process.argv[1] && path.resolve(process.argv[1]) === script) {
    try {
        const options = Object.fromEntries(['state-dir','stock','owner','version','local','rpc','request-id','side','lots','limit-price-micros'].map(k => [k,{type:'string'}]));
        const {values,positionals} = parseArgs({allowPositionals:true,options:{...options,broadcast:{type:'boolean'},help:{type:'boolean'}}});
        if (values.help) {
            console.log('session_agent.mjs init | bind --owner ADDRESS --version N | order --request-id ID --side buy|sell --lots N --limit-price-micros N [--broadcast] | status --request-id ID\nGlobal: [--stock NVDA|AAPL] [--state-dir DIR] [--local DEPLOYMENT_JSON --rpc LOOPBACK_URL]');
        } else {
            check(positionals.length===1,'Specify one command. See --help.');
            console.log(json(await runSession(positionals[0],values)));
        }
    } catch (e) {
        console.error(e.message);
        process.exitCode=1;
    }
}
