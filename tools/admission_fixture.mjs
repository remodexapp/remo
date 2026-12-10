// Disposable Anvil fixture shared by the private operator and SDK integration tests.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createServer} from 'node:http';
import {spawn,execFile} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {setTimeout as delay} from 'node:timers/promises';
import {ContractFactory,Interface,getAddress,keccak256} from '../app/vendor/ethers-6.17.0.js';
import {initPrivateOperator,startPrivateOperator} from './admission_private.mjs';

const protocol=fileURLToPath(new URL('../protocol/',import.meta.url));
const exec=promisify(execFile);
const listen=s=>new Promise(resolve=>s.listen(0,'127.0.0.1',resolve));
const shut=s=>new Promise(resolve=>s.close(resolve));

export async function waitForFixtureReceipt(rpc,hash) {
    // Automining can complete after the submission response under test load.
    for (let attempt=0;attempt<40;attempt++) {
        const receipt=await rpc('eth_getTransactionReceipt',[hash]);
        if (receipt) return receipt;
        await delay(25);
    }
    throw Error(`Local fixture transaction ${hash} did not mine within one second.`);
}

export async function setupPrivateVenue(t,{hub=false,sibling=false}={}) {
    const tmp=await fs.mkdtemp(path.join(os.tmpdir(),'folio-private-'));
    const stateDir=path.join(tmp,'operator');
    const {operator,certificate:certPath}=initPrivateOperator(stateDir);
    const certificate=await fs.readFile(certPath);
    await exec('forge',['build','--offline'],{cwd:protocol});
    const free=createServer();await listen(free);const port=free.address().port;await shut(free);
    const anvil=spawn('anvil',['--host','127.0.0.1','--port',String(port),'--chain-id','31337','--mnemonic-random','--silent'],{stdio:'ignore'});
    const exit=new Promise(resolve=>anvil.once('exit',resolve));
    const services=new Set();let proxy;
    t.after(async()=>{for (const s of services) await s.close();if (proxy) await shut(proxy);anvil.kill();await exit;await fs.rm(tmp,{recursive:true,force:true});});
    async function rpc(method,params=[]) {
        const res=await fetch('http://127.0.0.1:'+port,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})});
        const reply=await res.json();if (reply.error) throw Error(reply.error.message);return reply.result;
    }
    for (let i=0;i<60;i++) {try {if (await rpc('eth_chainId')==='0x7a69') break;} catch {} await delay(50);}
    const accounts=(await rpc('eth_accounts')).map(getAddress);
    const [owner,seller]=accounts;
    const requests=[];
    proxy=createServer(async(req,res)=>{
        let input='';for await (const c of req) input+=c;
        const msg=JSON.parse(input);requests.push({time:Date.now(),method:msg.method,params:msg.params});
        try {res.end(JSON.stringify({jsonrpc:'2.0',id:msg.id,result:await rpc(msg.method,msg.params)}));}
        catch(e) {res.end(JSON.stringify({jsonrpc:'2.0',id:msg.id,error:{code:-32000,message:e.message}}));}
    });
    await listen(proxy);const rpcUrl='http://127.0.0.1:'+proxy.address().port;
    async function send(from,data,to) {
        const hash=await rpc('eth_sendTransaction',[{from,data,gas:'0xb71b00',...(to?{to}:{})}]);
        const r=await waitForFixtureReceipt(rpc,hash);
        if (r.status!=='0x1') throw Error('Local fixture transaction reverted.');return r;
    }
    async function deploy(name,source,args) {
        const artifact=JSON.parse(await fs.readFile(path.join(protocol,'out',source,name+'.json'),'utf8'));
        const factory=new ContractFactory(artifact.abi,artifact.bytecode.object),tx=await factory.getDeployTransaction(...args);
        const address=getAddress((await send(owner,tx.data)).contractAddress),abi=new Interface(artifact.abi);
        return {address,abi,write:(name,args,from=owner)=>send(from,abi.encodeFunctionData(name,args),address)};
    }
    const base=await deploy('PrivateToken','FolioPrivateMarket.t.sol',[18]),quote=await deploy('PrivateToken','FolioPrivateMarket.t.sol',[6]);
    const now=Number(BigInt((await rpc('eth_getBlockByNumber',['latest',false])).timestamp));
    const sf=await deploy('FeedFixture','GuardedFolioBatchMarket.t.sol',[8,100n*10n**8n,now]),qf=await deploy('FeedFixture','GuardedFolioBatchMarket.t.sol',[8,10n**8n,now]);
    const other=hub && sibling ? await deploy('PrivateToken','FolioPrivateMarket.t.sol',[18]) : null;
    const stocks=[[base.address,sf.address,operator]];
    if(other) stocks.push([other.address,sf.address,operator]);
    const venue=hub
        ? await deploy('FolioStockHub','FolioStockHub.sol',[quote.address,qf.address,stocks])
        : await deploy('FolioPrivateMarket','FolioPrivateMarket.sol',[operator,base.address,quote.address,sf.address,qf.address,3600,86400,100]);
    const market=venue.address,runtime=await rpc('eth_getCode',[market,'latest']);
    const scoped=hub?{marketId:base.address}:{};
    const write=(method,args,from)=>venue.write(method,hub?[base.address,...args]:args,from);
    const manifest={chainId:31337,market,...scoped,operator,runtime,runtimeHash:keccak256(runtime),base:base.address,quote:quote.address,certificate:certificate.toString()};
    const local=path.join(tmp,'market.json');
    await fs.writeFile(local,JSON.stringify(manifest));
    await rpc('anvil_setBalance',[operator,'0xde0b6b3a7640000']);
    async function fundGrant({owner:from=owner,agent,buy=true,expiry=now+1800,perOrder=buy?250000000:3,total=buy?500000000:6}) {
        const token=buy?quote:base,amount=buy?BigInt(total):BigInt(total)*10n**18n;
        await token.write('faucet',[amount],from);
        await token.write('approve',[market,amount],from);
        await write('deposit',[!buy,amount],from);
        return write('setMandate',[agent,buy,expiry,perOrder,total],from);
    }
    async function start(allowRelay=false,options={}) {
        const service=await startPrivateOperator({stateDir,local,rpc:rpcUrl,allowRelay,...options});
        const close=service.close;service.close=async()=>{if (services.delete(service)) await close();};
        services.add(service);return service;
    }
    return {tmp,stateDir,operator,certificate,local,manifest,market,rpc,rpcUrl,rawRpcUrl:'http://127.0.0.1:'+port,owner,seller,start,fundGrant,requests,now,write,deploy,accounts,otherStock:other?.address,...scoped};
}
