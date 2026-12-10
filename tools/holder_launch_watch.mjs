import fs from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {Interface, ZeroAddress, getAddress, keccak256, toQuantity, toUtf8Bytes} from '../app/vendor/ethers-6.17.0.js';
import {chainId as ELY_CHAIN_ID, rpcUrl as ELY_RPC_URL} from '../app/chain-config.js';
import {createElysLaunchAdapter} from './elysium_launch_adapter.mjs';

export const pollIntervalMs=5000;
const address=/^0x[0-9a-fA-F]{40}$/;
const hash=/^0x[0-9a-fA-F]{64}$/;
const tokenAbi=new Interface([
    'function name() view returns(string)', 'function symbol() view returns(string)',
    'function decimals() view returns(uint8)', 'function totalSupply() view returns(uint256)'
]);
const projectRoot=path.resolve(fileURLToPath(new URL('../',import.meta.url)));

const check=(ok,message)=>{if(!ok)throw Error(message);};
const same=(a,b)=>typeof a==='string' && typeof b==='string' && a.toLowerCase()===b.toLowerCase();
const readJson=async file=>{
    try{return JSON.parse(await fs.readFile(file,'utf8'));}
    catch(error){if(error.code==='ENOENT')return null;throw error;}
};

function configuredAdapter() {
    const {NEWLEAF_ELY_LAUNCH_ISSUER:issuer,NEWLEAF_ELY_LAUNCH_FROM_BLOCK:fromBlock}=process.env;
    check(issuer,'Set NEWLEAF_ELY_LAUNCH_ISSUER to the Elysium wallet that will sign the ELYS launch.');
    check(/^\d+$/.test(fromBlock??''),'Set NEWLEAF_ELY_LAUNCH_FROM_BLOCK to an Elysium block at or before the intended launch.');
    return createElysLaunchAdapter(issuer,Number(fromBlock));
}

function loadAdapter(adapter) {
    check(adapter && adapter.status==='verified' && adapter.chainId===ELY_CHAIN_ID &&
        address.test(adapter.issuer??'') && Number.isSafeInteger(adapter.fromBlock) && adapter.fromBlock>=0 &&
        adapter.issuer!==ZeroAddress && (adapter.submissionModel===undefined || adapter.submissionModel==='direct') &&
        Array.isArray(adapter.factories) && adapter.factories.length>0,
        'Invalid ELY launch adapter; verified issuer, start block and factory configuration are required.');
    const issuer=getAddress(adapter.issuer);
    const factories=adapter.factories.map((factory,index)=>{
        check(address.test(factory.address??'') && hash.test(factory.codeHash??'') &&
            typeof factory.eventAbi==='string' && typeof factory.tokenField==='string' &&
            typeof factory.creatorField==='string' && (factory.firstBlock===undefined ||
                Number.isSafeInteger(factory.firstBlock) && factory.firstBlock>=0),`Invalid ELY factory adapter at index ${index}.`);
        const iface=new Interface([factory.eventAbi]);
        const declaredEvent=iface.fragments.find(fragment=>fragment.type==='event');
        const eventName=factory.eventName??declaredEvent?.name;
        const event=eventName?iface.getEvent(eventName):null;
        check(event && event.type==='event' && !event.anonymous,'Invalid launch event ABI.');
        const token=event.inputs.find(input=>input.name===factory.tokenField);
        const creator=event.inputs.find(input=>input.name===factory.creatorField);
        check(token?.type==='address' && creator?.type==='address' && token!==creator,
            'Launch event token and creator must be distinct address fields.');
        return {...factory,address:getAddress(factory.address),iface,event,tokenField:factory.tokenField,creatorField:factory.creatorField};
    });
    check(new Set(factories.map(factory=>factory.address.toLowerCase())).size===factories.length,
        'Duplicate factory address in ELY launch adapter.');
    return {...adapter,issuer,factories};
}

async function defaultRpc(method,params=[]) {
    const request=JSON.stringify({jsonrpc:'2.0',id:1,method,params});
    for(let attempt=0;;attempt++) {
        const response=await fetch(ELY_RPC_URL,{method:'POST',headers:{'Content-Type':'application/json'},
            body:request,signal:AbortSignal.timeout(15000)});
        const body=response.ok?await response.json():null;
        if(attempt<2 && (response.status===429 || body?.error?.code===-32017)) {
            if(response.status===429)await response.body?.cancel();
            await delay(1000*2**attempt);
            continue;
        }
        check(response.ok,'ELY RPC HTTP '+response.status);
        check(body?.id===1 && body.jsonrpc==='2.0' && !body.error && Object.hasOwn(body,'result'),
            method+': '+(body?.error?.message??'invalid RPC response'));
        return body.result;
    }
}

async function atomicJson(file,value,mode=0o600) {
    const temp=file+'.'+randomUUID()+'.tmp';
    try {
        await fs.writeFile(temp,JSON.stringify(value,null,2)+'\n',{flag:'wx',mode:0o600});
        if(mode!==0o600)await fs.chmod(temp,mode);
        await fs.rename(temp,file);
    } finally {await fs.rm(temp,{force:true});}
}

function launchFilter(factory,issuer,from,to) {
    const indexed=factory.event.inputs.filter(input=>input.indexed);
    const topics=indexed.map(input=>input.name===factory.creatorField?issuer:null);
    return {address:factory.address,fromBlock:toQuantity(from),toBlock:toQuantity(to),topics:factory.iface.encodeFilterTopics(factory.event,topics)};
}

async function verifiedLaunch(call,adapter,factory,log,range) {
    if(log.removed || !same(log.address,factory.address) || !hash.test(log.blockHash??'') ||
        !hash.test(log.transactionHash??'') || !/^0x[0-9a-f]+$/i.test(log.blockNumber??'') ||
        !/^0x[0-9a-f]+$/i.test(log.logIndex??'')) return null;
    const blockNumber=Number(BigInt(log.blockNumber));
    if(!Number.isSafeInteger(blockNumber) || blockNumber<range.from || blockNumber>range.to) return null;
    let parsed;
    try {parsed=factory.iface.parseLog(log);}
    catch {return null;}
    if(!parsed || parsed.name!==factory.event.name || !same(parsed.args[factory.creatorField],adapter.issuer)) return null;
    const token=getAddress(parsed.args[factory.tokenField]);
    check(token!==ZeroAddress && token!==factory.address,'Launch event contains an invalid token address.');
    const [receipt,code,block,tokenCode]=await Promise.all([
        call('eth_getTransactionReceipt',[log.transactionHash]),
        call('eth_getCode',[factory.address,log.blockNumber]),
        call('eth_getBlockByNumber',[log.blockNumber,false]),
        call('eth_getCode',[token,log.blockNumber])
    ]);
    check(block?.hash && same(block.hash,log.blockHash),'Launch block changed during verification.');
    check(keccak256(code)===factory.codeHash.toLowerCase(),'Configured launch factory runtime hash mismatch.');
    check(typeof tokenCode==='string' && /^0x(?:[0-9a-f]{2})+$/i.test(tokenCode),'Launched token has no contract code.');
    check(receipt && same(receipt.transactionHash,log.transactionHash) && same(receipt.blockHash,log.blockHash) &&
        same(receipt.blockNumber,log.blockNumber),'Launch receipt does not match its event block.');
    check(BigInt(receipt.status)===1n && same(receipt.from,adapter.issuer) && same(receipt.to,factory.address),
        'Launch receipt does not show a successful direct transaction from the issuer to the reviewed factory.');
    const exactLog=receipt.logs?.some(item=>same(item.address,factory.address) && same(item.transactionHash??log.transactionHash,log.transactionHash) &&
        same(item.blockHash,log.blockHash) && same(item.blockNumber,log.blockNumber) &&
        same(item.logIndex,log.logIndex) && same(item.data,log.data) && item.topics?.length===log.topics?.length &&
        item.topics.every((topic,index)=>same(topic,log.topics[index])));
    check(exactLog,'Configured launch event is absent from its successful receipt.');
    const [name,symbol,decimals,supply]=await Promise.all(['name','symbol','decimals','totalSupply'].map(async field=>{
        const data=await call('eth_call',[{to:token,data:tokenAbi.encodeFunctionData(field)},log.blockNumber]);
        return tokenAbi.decodeFunctionResult(field,data)[0];
    }));
    check(typeof name==='string' && name.length>0 && typeof symbol==='string' && symbol.length>0 &&
        decimals>=0n && decimals<=18n && supply>0n && supply%(10n**decimals)===0n,'Invalid launched token metadata or supply.');
    const totalSupply=String(supply/10n**decimals);
    check((adapter.decimals===undefined || Number(decimals)===adapter.decimals) &&
        (adapter.totalSupply===undefined || totalSupply===adapter.totalSupply),'Launched token does not match the reviewed ELYS supply.');
    return {chainId:ELY_CHAIN_ID,status:'bound',address:token,name,symbol,decimals:Number(decimals),
        totalSupply,binding:{issuer:adapter.issuer,factory:factory.address,
            block:blockNumber,blockHash:log.blockHash,transaction:log.transactionHash,logIndex:log.logIndex}};
}

function sameLaunch(a,b) {
    return same(a.address,b.address) && same(a.binding.factory,b.binding.factory) &&
        same(a.binding.blockHash,b.binding.blockHash) && same(a.binding.transaction,b.binding.transaction) &&
        same(a.binding.logIndex,b.binding.logIndex);
}

async function checkpoint(call,number,expectedHash) {
    if(!expectedHash || number===undefined)return false;
    const current=await call('eth_getBlockByNumber',[toQuantity(number),false]);
    return same(current?.hash,expectedHash);
}

export async function scan(stateDir,call=defaultRpc,adapterInput=configuredAdapter(),invalidatePublic) {
    const adapter=loadAdapter(adapterInput);
    const adapterHash=keccak256(toUtf8Bytes(JSON.stringify({chainId:ELY_CHAIN_ID,issuer:adapter.issuer,
        fromBlock:adapter.fromBlock,submissionModel:'direct',decimals:adapter.decimals,totalSupply:adapter.totalSupply,
        factories:adapter.factories.map(factory=>({address:factory.address,firstBlock:factory.firstBlock,codeHash:factory.codeHash,
            eventAbi:factory.eventAbi,tokenField:factory.tokenField,creatorField:factory.creatorField}))})));
    check(typeof call==='function','RPC callback must be a function.');
    const dir=path.resolve(stateDir);
    check(dir!==projectRoot && !dir.startsWith(projectRoot+path.sep),'Holder binding state must live outside the website project.');
    await fs.mkdir(dir,{recursive:true,mode:0o700});
    const directory=await fs.lstat(dir);
    check(directory.isDirectory() && directory.uid===process.getuid() && !(directory.mode&0o077),
        'Holder binding state directory must be owned and mode 0700.');
    const realDir=await fs.realpath(dir),realRoot=await fs.realpath(projectRoot);
    check(realDir!==realRoot && !realDir.startsWith(realRoot+path.sep),'Holder state resolves inside the website project.');
    const output=path.join(dir,'binding.json'),cursorFile=path.join(dir,'cursor.json');
    let existing=await readJson(output),cursor=await readJson(cursorFile);
    if(existing && (existing.chainId!==ELY_CHAIN_ID || existing.binding?.adapterHash!==adapterHash)) {
        await invalidatePublic?.();
        await fs.rm(output,{force:true});
        existing=null;
        cursor=null;
        await fs.rm(cursorFile,{force:true});
    }
    if(cursor?.adapterHash!==adapterHash)cursor=null;
    const [chain,tip]=await Promise.all([call('eth_chainId',[]),call('eth_getBlockByNumber',['latest',false])]);
    check(BigInt(chain)===BigInt(ELY_CHAIN_ID),'Unexpected ELY chain.');
    check(tip?.number && hash.test(tip.hash??''),'Latest ELY block unavailable.');
    const head=Number(BigInt(tip.number));
    check(Number.isSafeInteger(head) && head>=adapter.fromBlock,'ELY chain head precedes configured scan start.');

    if(existing?.binding) {
        const canonical=await call('eth_getBlockByNumber',[toQuantity(existing.binding.block),false]);
        if(!same(canonical?.hash,existing.binding.blockHash)) {
            await invalidatePublic?.();
            await fs.rm(output,{force:true});
            existing=null;
            cursor=null;
            await fs.rm(cursorFile,{force:true});
        }
    }

    let start=cursor?.nextBlock??adapter.fromBlock;
    if(!Number.isSafeInteger(start) || start<adapter.fromBlock) start=adapter.fromBlock;
    if(cursor?.blockNumber!==undefined && (cursor.blockNumber>head || !(await checkpoint(call,cursor.blockNumber,cursor.blockHash))))
        start=adapter.fromBlock;

    const maxRange=Number.isSafeInteger(adapter.maxBlockRange) && adapter.maxBlockRange>0 && adapter.maxBlockRange<=1000000
        ? adapter.maxBlockRange : 1000000;
    const candidates=[];
    for(let from=start;from<=head;) {
        const to=Math.min(from+maxRange-1,head);
        const anchor=to===head?tip:await call('eth_getBlockByNumber',[toQuantity(to),false]);
        check(hash.test(anchor?.hash??''),'Unable to anchor ELY launch scan range.');
        const groups=await Promise.all(adapter.factories.map(async factory=>{
            const factoryStart=Math.max(from,factory.firstBlock??from);
            if(factoryStart>to)return [];
            const logs=await call('eth_getLogs',[launchFilter(factory,adapter.issuer,factoryStart,to)]);
            check(Array.isArray(logs),'Launch RPC returned an invalid log list.');
            check(logs.length<1000,'Launch log result may be truncated; use a smaller configured block range.');
            return logs.map(log=>({log,factory}));
        }));
        const logs=groups.flat().sort((a,b)=>Number(BigInt(a.log.blockNumber)-BigInt(b.log.blockNumber)) ||
            Number(BigInt(a.log.logIndex)-BigInt(b.log.logIndex)));
        for(const {log,factory} of logs) {
            const found=await verifiedLaunch(call,adapter,factory,log,{from,to});
            if(found && !candidates.some(candidate=>sameLaunch(candidate,found)))candidates.push(found);
        }
        check(await checkpoint(call,to,anchor.hash),'ELY launch scan range reorganized; retry the scan.');
        from=to+1;
    }
    check(await checkpoint(call,head,tip.hash),'ELY chain reorganized during launch scan; retry.');
    if(candidates.length>1 || (candidates.length===1 && existing && !sameLaunch(existing,candidates[0]))) {
        await invalidatePublic?.();
        await fs.rm(cursorFile,{force:true});
        await fs.rm(output,{force:true});
        throw Error('Multiple issuer launches found; refusing ambiguous holder binding.');
    }
    if(candidates.length===1) {
        const candidate=candidates[0];
        candidate.binding.adapterHash=adapterHash;
        if(!existing) await atomicJson(output,candidate);
    }
    // Commit progress only after the binding. A crash or failed read must not skip a launch.
    await atomicJson(cursorFile,{nextBlock:head+1,blockNumber:head,blockHash:tip.hash,adapterHash});
    if(existing) return existing;
    if(candidates.length===1)return candidates[0];
    return {chainId:ELY_CHAIN_ID,status:'awaiting-launch',issuer:adapter.issuer,checkedThrough:head};
}

function publicConfig(result) {
    const bound=result?.status==='bound';
    return {chainId:ELY_CHAIN_ID,address:bound?result.address:'',name:bound?result.name:'',
        symbol:bound?result.symbol:'',decimals:bound?result.decimals:18,totalSupply:bound?result.totalSupply:''};
}

export async function scanAndPublish(stateDir,publicFile,call=defaultRpc,adapterInput) {
    if(!publicFile)return scan(stateDir,call,adapterInput);
    const directory=await fs.realpath(path.dirname(path.resolve(publicFile)));
    const realRoot=await fs.realpath(projectRoot);
    const info=await fs.stat(directory);
    check(directory!==realRoot && !directory.startsWith(realRoot+path.sep) && info.isDirectory() &&
        info.uid===process.getuid() && (info.mode&0o777)===0o755,
        'Public holder output directory must be owned, mode 0755 and outside the website project.');
    const file=path.join(directory,path.basename(publicFile));
    const publish=async result=>{
        const config=publicConfig(result);
        const previous=await fs.lstat(file).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
        if(previous?.isFile() && previous.uid===process.getuid() && (previous.mode&0o777)===0o644 &&
            (await fs.readFile(file,'utf8'))===JSON.stringify(config,null,2)+'\n')return;
        await atomicJson(file,config,0o644);
    };
    try {
        const result=await scan(stateDir,call,adapterInput,()=>publish());
        await publish(result);
        return result;
    } catch(error) {
        await publish();
        throw error;
    }
}

if(process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
    const [stateDir,mode,...extra]=process.argv.slice(2);
    check(stateDir && (mode===undefined || mode==='--watch') && !extra.length,
        'Usage: node tools/holder_launch_watch.mjs STATE_DIRECTORY [--watch]');
    const publicFile=process.env.NEWLEAF_ELY_HOLDER_PUBLIC_FILE;
    if(mode==='--watch') {
        let lastMessage;
        for(;;) {
            const started=Date.now();
            try {
                const result=await scanAndPublish(stateDir,publicFile);
                const message=JSON.stringify({status:result.status,address:result.address});
                if(message!==lastMessage)console.log(JSON.stringify(result));
                lastMessage=message;
            } catch(error) {
                const message=String(error);
                if(message!==lastMessage)console.error(message);
                lastMessage=message;
            }
            await delay(Math.max(0,pollIntervalMs-(Date.now()-started)));
        }
    } else console.log(JSON.stringify(await scanAndPublish(stateDir,publicFile)));
}
