import http from 'node:http';
import {randomBytes,createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {readFile,mkdir,realpath} from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {getAddress,verifyMessage,FetchRequest,JsonRpcProvider} from '../app/vendor/ethers-6.17.0.js';
import {holderUtility,assignHolderTier,isTokenConfigured,tokenBalanceCall,decodeTokenBalance} from '../app/holder-utility.js';
import {createRadarData} from './holder_radar_data.mjs';
import {chainId as ELY_CHAIN_ID, rpcUrl as ELY_RPC_URL, chainConfig} from '../app/chain-config.js';

const seconds = () => Math.floor(Date.now()/1000);
const hash = value => createHash('sha256').update(value).digest('hex');
const secret = () => randomBytes(32).toString('hex');
export const limits = {
    base:{alerts:0,apiHourly:0,batch:false,export:false},
    mid:{alerts:3,apiHourly:60,batch:false,export:false},
    core:{alerts:50,apiHourly:300,batch:true,export:true}
};
class RequestError extends Error {
    constructor(status,message) { super(message); this.status=status; }
}
const requireThat = (ok,status,message) => { if (!ok) throw new RequestError(status,message); };

export async function createEligibility(file,options={}) {
    const expectedChain=options.localChainId??ELY_CHAIN_ID;
    if(options.localChainId!==undefined && (![31337,31338].includes(expectedChain) || !options.provider))throw Error('Local eligibility requires an explicit isolated provider.');
    const connection = new FetchRequest(ELY_RPC_URL);
    connection.timeout = 8000;
    const rpc = options.provider??new JsonRpcProvider(connection,undefined,{cacheTimeout:-1});
    const cache = new Map();
    return {
        async assess(wallet) {
            let config = {...holderUtility};
            try { config={...config,...JSON.parse(await readFile(file,'utf8'))}; }
            catch (e) { if (e.code!=='ENOENT') throw e; }
            if (config.chainId!==expectedChain) throw Error('Invalid ELY token network');
            if (!isTokenConfigured(config)) return {...assignHolderTier(0n,config),tokenAddress:null};
            const key=wallet+':'+JSON.stringify(config);
            const saved=cache.get(key);
            if (saved?.expires>Date.now()) return saved.value;
            const [chain,block] = await Promise.all([rpc.getNetwork(),rpc.getBlock('latest')]);
            if (Number(chain.chainId)!==expectedChain || !block || Math.abs(seconds()-block.timestamp)>90) throw Error('Current Elysium chain unavailable');
            const raw=await rpc.call({...tokenBalanceCall(wallet,config),blockTag:block.number});
            const value={...assignHolderTier(decodeTokenBalance(raw),config),tokenAddress:config.address};
            if (cache.size>5000) cache.clear();
            cache.set(key,{value,expires:Date.now()+(options.localChainId?0:15000)});
            return value;
        },
        close() { if(!options.provider)rpc.destroy(); }
    };
}

export function filterRows(snapshot,params) {
    const number=(key,fallback,min,max)=>{
        if (!params.has(key) || params.get(key)==='') return fallback;
        const value=Number(params.get(key));
        requireThat(Number.isFinite(value)&&value>=min&&value<=max,400,'Invalid '+key);
        return value;
    };
    const minimum=number('minSpread',0,0,1000000);
    const minPrice=number('minPrice',0,0,1e12);
    const maxPrice=number('maxPrice',1e12,0,1e12);
    const fresh=number('freshMinutes',15,1,1440);
    const direction=params.get('direction')||'any';
    requireThat(['any','premium','discount'].includes(direction)&&minPrice<=maxPrice,400,'Invalid filter');
    const selected=params.get('symbols')?.split(',')??[];
    requireThat(selected.every(s=>snapshot.rows.some(row=>row.symbol===s)),400,'Unknown stock symbol');
    return snapshot.rows.map(row=>{
        if ((row.referenceExpires??0)<=seconds() || (row.spreadExpires??Infinity)<=seconds() || (row.underlyingAsOf??0)<seconds()-fresh*60) {
            return {...row,available:false,spreadPct:null,reason:'Current comparison unavailable'};
        }
        return Number.isFinite(row.spreadPct)?{...row,available:true,reason:null}:row;
    }).filter(row=>(!selected.length||selected.includes(row.symbol))
        && (row.underlying??0)>=minPrice && (row.underlying??0)<=maxPrice
        && (!minimum||row.spreadPct!==null&&Math.abs(row.spreadPct)>=minimum)
        && (direction==='any'||row.spreadPct!==null&&(direction==='premium'?row.spreadPct>0:row.spreadPct<0)));
}

export async function startRadar({stateDir,origin='http://127.0.0.1:49273',port=49276,
    tokenFile=process.env.NEWLEAF_HOLDER_CONFIG??'/var/lib/remo-public/holder-utility.json',assess,data,secure=true,interval=30000}={}) {
    const parsedOrigin=new URL(origin);
    const loopbackOrigin=parsedOrigin.protocol==='http:' && ['127.0.0.1','[::1]','localhost'].includes(parsedOrigin.hostname);
    if(parsedOrigin.origin!==origin || !(loopbackOrigin || origin===chainConfig.publicOrigin))
        throw Error('Use a loopback origin until the ELY public origin is configured.');
    await mkdir(stateDir,{recursive:true,mode:0o700});
    const db=new DatabaseSync(path.join(stateDir,'radar.sqlite'));
    db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS challenges(id TEXT PRIMARY KEY,wallet TEXT,message TEXT,expires INTEGER);
      CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY,wallet TEXT,expires INTEGER);
      CREATE TABLE IF NOT EXISTS usage(wallet TEXT,hour INTEGER,used INTEGER,PRIMARY KEY(wallet,hour));
      CREATE TABLE IF NOT EXISTS alerts(id TEXT PRIMARY KEY,wallet TEXT,symbol TEXT,metric TEXT,condition TEXT,
        threshold REAL,status TEXT,createdAt INTEGER,triggeredAt INTEGER,triggerValue REAL);
      CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY,alertId TEXT UNIQUE,wallet TEXT,symbol TEXT,
        metric TEXT,condition TEXT,threshold REAL,value REAL,at INTEGER);
    `);
    const eligibility=assess?null:await createEligibility(tokenFile);
    const assessWallet=assess??eligibility.assess;
    const marketData=data??await createRadarData();
    const allowedOrigins=new Set([origin]);
    const cookieName=secure?'__Host-newleaf-ely-radar':'newleaf-ely-radar';
    const cookie=token=>cookieName+'='+token+'; Path=/; HttpOnly; SameSite=Strict'+(secure?'; Secure':'')+'; Max-Age='+(token?3600:0);
    const ipWindows=new Map();
    function ipLimit(req) {
        const ip=req.headers['x-forwarded-for']??req.socket.remoteAddress;
        const minute=Math.floor(seconds()/60), key=ip+':'+minute;
        const used=(ipWindows.get(key)??0)+1;
        if (ipWindows.size>5000) ipWindows.clear();
        ipWindows.set(key,used);
        requireThat(used<=120,429,'Too many requests. Try again in a minute.');
    }
    async function body(req) {
        requireThat(req.headers['content-type']?.startsWith('application/json'),415,'Send application/json');
        let text='';
        for await (const chunk of req) {
            text+=chunk;
            requireThat(Buffer.byteLength(text)<=16384,413,'Request too large');
        }
        try { return JSON.parse(text); } catch { throw new RequestError(400,'Invalid JSON'); }
    }
    const queryUsage=(wallet,limit)=>{
        const hour=Math.floor(seconds()/3600);
        return {used:db.prepare('SELECT used FROM usage WHERE wallet=? AND hour=?').get(wallet,hour)?.used??0,
            limit,resetsAt:(hour+1)*3600};
    };
    async function entitlement(wallet) {
        try { return await assessWallet(wallet); } catch { throw new RequestError(503,'Could not verify your current token balance. Try again.'); }
    }
    async function session(req) {
        const token=req.headers.cookie?.split(';').map(v=>v.trim()).find(v=>v.startsWith(cookieName+'='))?.slice(cookieName.length+1);
        const row=token&&db.prepare('SELECT wallet,expires FROM sessions WHERE id=?').get(hash(token));
        requireThat(row&&row.expires>seconds(),401,'Verify your wallet to use holder benefits.');
        const tier=await entitlement(row.wallet);
        return {address:row.wallet,tier:tier.id,balance:tier.balance,tokenAddress:tier.tokenAddress,
            tokenConfigured:tier.configured,limits:limits[tier.id],usage:queryUsage(row.wallet,limits[tier.id].apiHourly)};
    }
    function consume(user) {
        const usage=queryUsage(user.address,user.limits.apiHourly);
        requireThat(usage.used<usage.limit,429,'Hourly API limit reached. Try again after the hour.');
        db.prepare('INSERT INTO usage VALUES(?,?,1) ON CONFLICT(wallet,hour) DO UPDATE SET used=used+1')
            .run(user.address,Math.floor(seconds()/3600));
    }
    const send=(res,status,value,headers={})=>{
        res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store',
            'X-Content-Type-Options':'nosniff',...headers});
        res.end(JSON.stringify(value));
    };
    const alertRows=wallet=>db.prepare('SELECT * FROM alerts WHERE wallet=? ORDER BY createdAt DESC,id').all(wallet);
    let checking=false,closed=false;
    async function checkAlerts() {
        if (checking||closed) return;
        checking=true;
        try {
            const all=db.prepare("SELECT * FROM alerts WHERE status='active' ORDER BY createdAt,id").all();
            if (!all.length) return;
            const snapshot=await marketData.snapshot();
            if (seconds()-snapshot.asOf>60) return;
            const owners=[...new Set(all.map(a=>a.wallet))];
            for (const wallet of owners) {
                let tier;
                try { tier=await entitlement(wallet); } catch { continue; }
                const allowed=limits[tier.id].alerts;
                for (const alert of all.filter(a=>a.wallet===wallet).slice(0,allowed)) {
                    const row=snapshot.rows.find(row=>row.symbol===alert.symbol);
                    if (!row || (row.underlyingAsOf??0)<seconds()-900 || row.underlyingAsOf>seconds()+30) continue;
                    const value=alert.metric==='price'?row.underlying
                        :row.available&&row.referenceExpires>seconds()&&(row.spreadExpires??Infinity)>seconds()?row.spreadPct:null;
                    if (value===null||!Number.isFinite(value) || (alert.condition==='above'?value<alert.threshold:value>alert.threshold)) continue;
                    db.exec('BEGIN IMMEDIATE');
                    try {
                        const changed=db.prepare("UPDATE alerts SET status='triggered',triggeredAt=?,triggerValue=? WHERE id=? AND status='active'")
                            .run(seconds(),value,alert.id).changes;
                        if (changed) db.prepare('INSERT INTO events(alertId,wallet,symbol,metric,condition,threshold,value,at) VALUES(?,?,?,?,?,?,?,?)')
                            .run(alert.id,wallet,alert.symbol,alert.metric,alert.condition,alert.threshold,value,seconds());
                        db.exec('COMMIT');
                    } catch (e) { db.exec('ROLLBACK'); throw e; }
                }
            }
        } finally { checking=false; }
    }
    const server=http.createServer(async(req,res)=>{
        try {
            ipLimit(req);
            const url=new URL(req.url,'http://localhost'),method=req.method;
            requireThat(!req.headers.origin||allowedOrigins.has(req.headers.origin),403,'Origin not allowed');
            requireThat(!req.headers['sec-fetch-site']||['same-origin','none'].includes(req.headers['sec-fetch-site']),403,'Cross-site access denied');
            if (['POST','DELETE'].includes(method)) requireThat(allowedOrigins.has(req.headers.origin),403,'Origin required');
            const route=url.pathname.replace(/^\/api\/radar/,'');
            if (route==='/health'&&method==='GET') return send(res,200,{ok:true});
            if (route==='/challenge'&&method==='POST') {
                const input=await body(req);
                let wallet;
                try { wallet=getAddress(input.address); } catch { throw new RequestError(400,'Invalid wallet address'); }
                const id=secret(),expires=seconds()+300;
                const signOrigin=req.headers.origin;
                const message=new URL(signOrigin).host+' wants you to sign in with your Ethereum account:\n'+wallet
                    +'\n\nAccess REMO radar tools and alerts.\n\nURI: '+signOrigin+'/app/\nVersion: 1\nChain ID: '+ELY_CHAIN_ID
                    +'\nNonce: '+id+'\nIssued At: '+new Date().toISOString()+'\nExpiration Time: '+new Date(expires*1000).toISOString();
                db.prepare('DELETE FROM challenges WHERE wallet=? OR expires<?').run(wallet,seconds());
                db.prepare('INSERT INTO challenges VALUES(?,?,?,?)').run(id,wallet,message,expires);
                return send(res,200,{id,message});
            }
            if (route==='/session'&&method==='POST') {
                const {id,signature}=await body(req);
                requireThat(typeof id==='string'&&typeof signature==='string'&&signature.length<=132,400,'Invalid signature');
                const challenge=db.prepare('SELECT * FROM challenges WHERE id=?').get(id);
                requireThat(challenge&&challenge.expires>seconds(),401,'Sign-in request expired. Try again.');
                db.prepare('DELETE FROM challenges WHERE id=?').run(id);
                let recovered;
                try { recovered=verifyMessage(challenge.message,signature); } catch { throw new RequestError(401,'Invalid signature'); }
                requireThat(recovered===challenge.wallet,401,'Signature does not match wallet');
                const token=secret();
                db.prepare('DELETE FROM sessions WHERE expires<?').run(seconds());
                db.prepare('INSERT INTO sessions VALUES(?,?,?)').run(hash(token),recovered,seconds()+3600);
                req.headers.cookie=cookieName+'='+token;
                return send(res,200,await session(req),{'Set-Cookie':cookie(token)});
            }
            if (route==='/session'&&method==='DELETE') {
                const token=req.headers.cookie?.split(';').map(v=>v.trim()).find(v=>v.startsWith(cookieName+'='))?.slice(cookieName.length+1);
                if (token) db.prepare('DELETE FROM sessions WHERE id=?').run(hash(token));
                return send(res,200,{ok:true},{'Set-Cookie':cookie('')});
            }
            const user=await session(req);
            if (route==='/session'&&method==='GET') return send(res,200,user);
            if (route==='/alerts'&&method==='GET') {
                return send(res,200,{alerts:alertRows(user.address),events:db.prepare('SELECT * FROM events WHERE wallet=? ORDER BY id DESC LIMIT 100').all(user.address)});
            }
            if (route.startsWith('/alerts/')&&method==='DELETE') {
                const id=route.slice(8);
                db.prepare('DELETE FROM alerts WHERE id=? AND wallet=?').run(id,user.address);
                return send(res,200,{ok:true});
            }
            requireThat(user.tier!=='base',403,user.tokenConfigured?'Hold at least 1M tokens to unlock radar tools.':'Holder tools activate after the project token launches.');
            if (route==='/alerts'&&method==='POST') {
                const {symbols,metric,condition,threshold}=await body(req);
                requireThat(Array.isArray(symbols)&&symbols.length>0&&symbols.length<=marketData.symbols.length
                    &&new Set(symbols).size===symbols.length&&symbols.every(s=>marketData.symbols.includes(s)),400,'Choose valid stock symbols');
                requireThat(['price','spread'].includes(metric)&&['above','below'].includes(condition)
                    &&typeof threshold==='number'&&Number.isFinite(threshold)&&Math.abs(threshold)<=1e12
                    &&(metric!=='price'||threshold>0),400,'Invalid alert threshold');
                requireThat(symbols.length===1||user.limits.batch,403,'Batch alerts require 5M tokens.');
                const active=alertRows(user.address).filter(row=>row.status==='active').length;
                requireThat(active+symbols.length<=user.limits.alerts,409,'Active alert limit reached. Remove an alert first.');
                const created=symbols.map(symbol=>({id:secret(),symbol,metric,condition,threshold}));
                db.exec('BEGIN IMMEDIATE');
                try {
                    for (const a of created) db.prepare("INSERT INTO alerts VALUES(?,?,?,?,?,?,'active',?,NULL,NULL)")
                        .run(a.id,user.address,a.symbol,a.metric,a.condition,a.threshold,seconds());
                    db.exec('COMMIT');
                } catch (e) { db.exec('ROLLBACK'); throw e; }
                return send(res,201,{alerts:alertRows(user.address)});
            }
            if ((route==='/data'||route==='/export')&&method==='GET') {
                requireThat(route!=='/export'||user.limits.export,403,'Data exports require 5M tokens.');
                const snapshot=await marketData.snapshot();
                requireThat(seconds()-snapshot.asOf<=60,503,'Radar data is refreshing. Try again shortly.');
                const rows=filterRows(snapshot,url.searchParams);
                consume(user);
                res.setHeader('X-RateLimit-Limit',user.limits.apiHourly);
                res.setHeader('X-RateLimit-Remaining',Math.max(0,user.limits.apiHourly-queryUsage(user.address,user.limits.apiHourly).used));
                if (route==='/data') return send(res,200,{asOf:snapshot.asOf,rows});
                const keys=['symbol','name','underlying','underlyingSource','underlyingAsOf','reference','referenceExpires','spreadPct','available','reason'];
                const cell=value=>{
                    let text=String(value??'');
                    if (/^[=+\-@\t\r]/.test(text)) text="'"+text;
                    return '"'+text.replaceAll('"','""')+'"';
                };
                res.writeHead(200,{'Content-Type':'text/csv; charset=utf-8','Cache-Control':'no-store',
                    'Content-Disposition':'attachment; filename="newleaf-ely-radar.csv"','X-Content-Type-Options':'nosniff'});
                return res.end(keys.join(',')+'\r\n'+rows.map(row=>keys.map(key=>cell(row[key])).join(',')).join('\r\n'));
            }
            throw new RequestError(404,'Unknown radar endpoint');
        } catch (error) {
            if (!res.headersSent) send(res,error.status??503,{error:error.status?error.message:'Radar service unavailable. Try again shortly.'});
            else res.end();
        }
    });
    server.headersTimeout=10000;
    server.requestTimeout=15000;
    await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(port,'127.0.0.1',resolve);});
    const timer=setInterval(()=>{void checkAlerts().catch(error=>console.error('Alert check failed:',error.message));},interval);
    timer.unref();
    void checkAlerts().catch(error=>console.error('Alert check failed:',error.message));
    const cleanup=setInterval(()=>{
        db.prepare('DELETE FROM challenges WHERE expires<?').run(seconds());
        db.prepare('DELETE FROM sessions WHERE expires<?').run(seconds());
        db.prepare('DELETE FROM usage WHERE hour<?').run(Math.floor(seconds()/3600)-24);
    },300000);
    cleanup.unref();
    return {server,checkAlerts,url:'http://127.0.0.1:'+server.address().port,
        async close() {
            closed=true;clearInterval(timer);clearInterval(cleanup);
            await new Promise(resolve=>server.close(resolve));
            while (checking) await new Promise(resolve=>setTimeout(resolve,10));
            eligibility?.close();marketData.close?.();db.close();
        }};
}

if (process.argv[1]&&pathToFileURL(await realpath(process.argv[1])).href===import.meta.url) {
    const origin=process.env.RADAR_ORIGIN??chainConfig.publicOrigin??'http://127.0.0.1:49273';
    const parsed=new URL(origin);
    if (!(parsed.protocol==='http:' && ['127.0.0.1','[::1]','localhost'].includes(parsed.hostname)) && origin!==chainConfig.publicOrigin)
        throw Error('Use a loopback origin until the ELY public origin is configured.');
    const service=await startRadar({stateDir:process.env.RADAR_STATE_DIR??'/var/lib/remo-radar',
        tokenFile:process.env.NEWLEAF_HOLDER_CONFIG??'/var/lib/remo-public/holder-utility.json',
        origin,port:Number(process.env.PORT??49276)});
    console.log('REMO holder radar listening on '+service.url);
    for (const event of ['SIGINT','SIGTERM']) process.once(event,()=>{void service.close().then(()=>process.exit(0));});
}
