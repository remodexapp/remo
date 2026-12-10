// Session keys and signed orders stay inside the existing host-local SDK.
import {readSessionBinding} from './session_state.mjs';
import {createServer} from 'node:http';
import {randomBytes,timingSafeEqual} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import path from 'node:path';
import {marketScope} from '../app/private-hub-scope.js';
import {chainConfig} from '../app/chain-config.js';
import {loadPrivateMarkets,privateSessionDir,runPrivateAgent} from './private_agent.mjs';

const host='127.0.0.1', defaultPort=49274, defaultOrigin='http://127.0.0.1:49273';
const scope=['stock','market','agent','owner'];
const endpoints=new Map([
    ['/v1/sessions', {command:'sessions',required:[]}],
    ['/v1/info', {command:'info',required:['stock']}],
    ['/v1/bind', {command:'bind',required:[...scope,'version']}],
    ['/v1/order', {command:'order',required:[...scope,'version','requestId','side','lots','limitPriceMicros'],optional:['expiry']}],
    ['/v1/status', {command:'status',required:[...scope,'requestId']}],
    ['/v1/history', {command:'history',required:scope,optional:['cursor','limit']}],
    ['/v1/strategies',{command:'strategies',required:scope}],
    ['/v1/strategy-start',{command:'strategy-start',required:[...scope,'id','version','side','lots','limitPriceMicros','startAt','days']}],
    ...['strategy-pause','strategy-resume'].map(command=>['/v1/'+command,{command,required:[...scope,'id','version']}])
]);
function requireInput(ok,message,status=400) {
    if(!ok) throw Object.assign(new Error(message),{httpStatus:status});
}
function validateOrigin(origin) {
    const u=new URL(origin);
    const loopback=u.protocol==='http:' && ['localhost','127.0.0.1','[::1]'].includes(u.hostname);
    const approved=chainConfig.publicOrigin && u.origin===chainConfig.publicOrigin;
    requireInput(u.origin===origin && (loopback || approved),
        'Use a loopback origin until the ELY public origin is configured.');
}
async function readInput(req,route,markets) {
    requireInput(req.headersDistinct['content-type']?.length===1 &&
        /^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers['content-type']),'JSON required.',415);
    requireInput(!req.headers['content-length'] || Number(req.headers['content-length'])<=4096,'Request too large.',413);
    const chunks=[];
    let length=0;
    for await(const chunk of req.iterator({destroyOnReturn:false})) {
        length+=chunk.length;
        requireInput(length<=4096,'Request too large.',413);
        chunks.push(chunk);
    }
    let data;
    try {data=JSON.parse(Buffer.concat(chunks).toString('utf8'));} catch {throw new Error('Malformed JSON.');}
    requireInput(data && typeof data==='object' && !Array.isArray(data),'Expected a JSON object.');
    if(route.command==='sessions') {
        requireInput(Object.keys(data).length===0,'Unexpected request fields.');
        return data;
    }
    requireInput(markets.has(data.stock),'Unknown stock.');
    const fields=[...route.required,...(route.optional??[])];
    if(route.command!=='info' && markets.get(data.stock).marketId){
        fields.push('marketId');
        requireInput(Object.hasOwn(data,'marketId'),'Missing stock market ID.');
    }
    requireInput(Object.keys(data).every(k=>fields.includes(k)) && route.required.every(k=>Object.hasOwn(data,k)),
        'Unexpected or missing request fields.');
    for(const [k,value] of Object.entries(data)) {
        requireInput(k==='limit'?Number.isInteger(value):typeof value==='string' && value.length>0 && value.length<=128,'Invalid field '+k+'.');
    }
    return data;
}
// Poll persisted slots even when no browser is connected. Each stock releases the
// session lock between orders so a pause, rebind or another bridge can interleave safely.
function startScheduler(args) {
    let timer,running,closed=false,wakeRequested=false,previousError='';
    function wake(delay=0) {
        if(closed) return;
        if(running) {wakeRequested=true;return;}
        clearTimeout(timer);
        timer=setTimeout(()=>{
            running=runPrivateAgent('strategy-tick',args).then(more=>{
                previousError='';
                return more;
            }).catch(error=>{
                const message=String(error.message).slice(0,500);
                if(message!==previousError) console.error(args.stock+' daily schedule: '+message);
                previousError=message;
                return false;
            }).then(more=>{
                running=null;
                const immediate=more || wakeRequested;
                wakeRequested=false;
                wake(immediate?0:5000);
            });
        },delay);
        timer.unref();
    }
    wake();
    return {wake,async close(){closed=true;clearTimeout(timer);await running;}};
}
export async function startAgentBridge({port=defaultPort,origin=defaultOrigin,local,rpc,stateRoot}={}) {
    validateOrigin(origin);
    requireInput(Number.isInteger(port) && port>=0 && port<=65535,'Invalid bridge port.');
    const token=randomBytes(32).toString('base64url'), expected=Buffer.from('Bearer '+token);
    const sdkArgs=stock=>({local,rpc,stock,...(stateRoot?{'state-dir':path.join(path.resolve(stateRoot),stock.toLowerCase())}:{})});
    const {markets,chainId}=loadPrivateMarkets(local);
    const schedulers=new Map();
    const server=createServer({requestTimeout:10000,headersTimeout:10000,maxHeaderSize:8192},async(req,res)=>{
        res.setHeader('Cache-Control','no-store');
        res.setHeader('X-Content-Type-Options','nosniff');
        res.setHeader('Vary','Origin');
        const header=(name,value)=>req.headersDistinct[name]?.length===1 && req.headers[name]===value;
        try {
            requireInput(req.socket.remoteAddress===host && header('host',host+':'+server.address().port) &&
                header('origin',origin),'Invalid browser origin or host.',403);
            const route=endpoints.get(req.url);
            requireInput(route,'Unknown endpoint.',404);
            res.setHeader('Access-Control-Allow-Origin',origin);
            if(req.method==='OPTIONS') {
                const headers=(req.headers['access-control-request-headers']??'').toLowerCase().split(',').map(h=>h.trim());
                requireInput(header('access-control-request-method','POST') && headers.includes('authorization') &&
                    headers.includes('content-type') && headers.every(h=>h==='authorization' || h==='content-type'),
                    'Invalid preflight.',403);
                res.setHeader('Access-Control-Allow-Headers','Authorization, Content-Type');
                res.setHeader('Access-Control-Allow-Methods','POST');
                if(header('access-control-request-private-network','true')) res.setHeader('Access-Control-Allow-Private-Network','true');
                res.writeHead(204);res.end();return;
            }
            requireInput(req.method==='POST','POST required.',405);
            const supplied=Buffer.from(req.headers.authorization??'');
            requireInput(req.headersDistinct.authorization?.length===1 && supplied.length===expected.length &&
                timingSafeEqual(supplied,expected),'Invalid pairing code.',401);
            const data=await readInput(req,route,markets);
            if(route.command==='sessions') {
                // /info initializes a signer. Only inspect databases already created by this agent.
                const sessions=[],unavailable=[];
                for(const [stock,entry] of markets) {
                    const args=sdkArgs(stock);
                    try {
                        const binding=readSessionBinding(privateSessionDir(args,stock,entry,chainId),'private-session.sqlite');
                        if(!binding || binding.stock!==stock || binding.chainId!==chainId || binding.market.toLowerCase()!==entry.market.toLowerCase() ||
                            binding.marketId?.toLowerCase()!==entry.marketId?.toLowerCase() || binding.runtimeHash!==entry.runtimeHash) continue;
                        const {market,agent,owner,version}=binding;
                        sessions.push({stock,market,...marketScope(entry.marketId),chainId,agent,owner,version});
                    } catch { unavailable.push(stock); }
                }
                res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({chainId,sessions,unavailable}));return;
            }
            const args=sdkArgs(data.stock);
            if(route.command!=='info') args.browserScope={market:data.market,...marketScope(data.marketId),agent:data.agent,owner:data.owner,version:data.version};
            if(route.command==='bind') Object.assign(args,{owner:data.owner,version:data.version});
            if(route.command==='status' || route.command==='order') args['request-id']=data.requestId;
            if(route.command==='order') Object.assign(args,{side:data.side,lots:data.lots,'limit-price-micros':data.limitPriceMicros,expiry:data.expiry,submit:true});
            if(route.command==='history') Object.assign(args,{cursor:data.cursor,limit:data.limit});
            if(route.command.startsWith('strategy-')) Object.assign(args,data);
            let result=await runPrivateAgent(route.command,args);
            if(route.command==='strategy-start' || route.command==='strategy-resume') schedulers.get(data.stock)?.wake();
            if(route.command==='bind') {
                const {stock,market,chainId,agent,owner,version}=result;
                result={stock,market,...marketScope(result.marketId),chainId,agent,owner,version};
            }
            res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify(result));
        } catch(error) {
            if(!req.readableEnded) {req.resume();res.setHeader('Connection','close');}
            const detail={error:String(error.message??'Request failed.').slice(0,500)};
            if(req.url==='/v1/strategy-start' && ['INVALID_STRATEGY','INACTIVE_GRANT'].includes(error.code))
                detail.code='STRATEGY_NOT_CREATED';
            if(error.code==='NOT_SUBMITTED') detail.code=error.code;
            res.writeHead(error.httpStatus??400,{'Content-Type':'application/json'});res.end(JSON.stringify(detail));
        }
    });
    await new Promise((resolve,reject)=>{
        server.once('error',reject);
        server.listen(port,host,()=>{server.off('error',reject);resolve();});
    });
    for(const stock of markets.keys()) schedulers.set(stock,startScheduler(sdkArgs(stock)));
    const assigned=server.address().port;
    return {url:'http://'+host+':'+assigned,port:assigned,token,pairingCode:assigned===defaultPort?token:assigned+'.'+token,
        async close() {
            await Promise.all([...schedulers.values()].map(s=>s.close()));
            await new Promise((resolve,reject)=>server.close(err=>err?reject(err):resolve()));
        }};

}
if(process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
    try {
        const {values}=parseArgs({options:{port:{type:'string'},origin:{type:'string'},'state-root':{type:'string'},
            local:{type:'string'},rpc:{type:'string'},help:{type:'boolean'}}});
        if(values.help) console.log('node tools/agent_bridge.mjs [--port PORT] [--origin EXACT_ORIGIN] [--state-root PRIVATE_DIRECTORY] [--local VERIFIED_CONFIG --rpc LOOPBACK_URL]');
        else {
            const bridge=await startAgentBridge({port:values.port===undefined?defaultPort:Number(values.port),origin:values.origin,
                stateRoot:values['state-root'],local:values.local,rpc:values.rpc});
            console.log('Folio bridge '+bridge.url+' for '+(values.origin??defaultOrigin)+'\nPairing code: '+bridge.pairingCode);
        }
    } catch(error) {console.error(error.message);process.exitCode=1;}
}
