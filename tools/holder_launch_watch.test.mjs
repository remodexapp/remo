import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {Interface,keccak256,toQuantity} from '../app/vendor/ethers-6.17.0.js';
import {scan,scanAndPublish} from './holder_launch_watch.mjs';
import {createElysLaunchAdapter,elysLaunchEvent} from './elysium_launch_adapter.mjs';

const issuer='0x0000000000000000000000000000000000000001';
const factory='0x0000000000000000000000000000000000000002';
const tokenA='0x0000000000000000000000000000000000000003';
const tokenB='0x0000000000000000000000000000000000000004';
const foreign='0x0000000000000000000000000000000000000005';
const code='0x6001600055';
const factoryAbi=new Interface([elysLaunchEvent]);
const tokenAbi=new Interface(['function name() view returns(string)','function symbol() view returns(string)',
    'function decimals() view returns(uint8)','function totalSupply() view returns(uint256)']);
const reviewed=createElysLaunchAdapter(issuer,100);
const adapter={...reviewed,factories:[{...reviewed.factories[0],address:factory,firstBlock:100,codeHash:keccak256(code)}]};
const hash=n=>'0x'+n.toString(16).padStart(64,'0');
const txHash=n=>'0x'+(1000+n).toString(16).padStart(64,'0');
const temp=async t=>{const dir=await fs.mkdtemp(path.join(os.tmpdir(),'ely-holder-watch-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));return dir;};

function fixture() {
    const blocks=new Map();
    for(let n=99;n<=120;n++)blocks.set(n,{number:toQuantity(n),hash:hash(n)});
    const state={head:110,logs:[],receipts:new Map(),factoryCode:code,blocks,supply:1_000_000_000n*10n**18n};
    const launch=(token,creator=issuer,n=105,sequence=1)=>{
        const encoded=factoryAbi.encodeEventLog('Launched',[token,creator,hash(sequence),'ipfs://test',17n]);
        const log={...encoded,address:factory,blockNumber:toQuantity(n),blockHash:state.blocks.get(n).hash,
            transactionHash:txHash(sequence),transactionIndex:'0x0',logIndex:toQuantity(sequence)};
        const receipt={transactionHash:log.transactionHash,blockNumber:log.blockNumber,blockHash:log.blockHash,
            status:'0x1',from:creator,to:factory,logs:[{...log}]};
        state.logs.push(log);state.receipts.set(log.transactionHash,receipt);return log;
    };
    const rpc=async(method,params=[])=>{
        if(method==='eth_chainId')return '0x1863d';
        if(method==='eth_getBlockByNumber') {
            const tag=params[0],n=tag==='latest'?state.head:Number(BigInt(tag));
            return state.blocks.get(n)??null;
        }
        if(method==='eth_getLogs') {
            const filter=params[0],from=Number(BigInt(filter.fromBlock)),to=Number(BigInt(filter.toBlock));
            return state.logs.filter(log=>log.address.toLowerCase()===filter.address.toLowerCase() &&
                Number(BigInt(log.blockNumber))>=from && Number(BigInt(log.blockNumber))<=to);
        }
        if(method==='eth_getTransactionReceipt')return state.receipts.get(params[0])??null;
        if(method==='eth_getCode')return state.factoryCode;
        if(method==='eth_call') {
            const name=tokenAbi.getFunction(params[0].data.slice(0,10)).name;
            const values={name:'CLYVE',symbol:'LEAF',decimals:18n,totalSupply:state.supply};
            return tokenAbi.encodeFunctionResult(name,[values[name]]);
        }
        throw Error('Unexpected RPC method '+method);
    };
    return {state,rpc,launch};
}

test('the production adapter uses reviewed factory launch topics on Elysium',()=>{
    assert.equal(reviewed.chainId,99901);
    assert.equal(reviewed.factories.length,4);
    assert.equal(reviewed.factories[0].firstBlock,874334);
    assert.equal(reviewed.factories.at(-1).address,'0x774bf5897da16d86cf0ce784020f49ac7c755ac1');
    assert.equal(factoryAbi.getEvent('Launched').topicHash,'0xfc27c8d93af65d3f41ab4789937d447f07fa27b9083298f7df0f2d56339cf2e0');
});

test('unconfigured ELY watcher and unreviewed relay fail before any RPC call',async t=>{
    const dir=await temp(t);let calls=0;
    const currentIssuer=process.env.NEWLEAF_ELY_LAUNCH_ISSUER;
    delete process.env.NEWLEAF_ELY_LAUNCH_ISSUER;
    t.after(()=>{if(currentIssuer!==undefined)process.env.NEWLEAF_ELY_LAUNCH_ISSUER=currentIssuer;});
    await assert.rejects(scan(dir,async()=>{calls++;}),/Set NEWLEAF_ELY_LAUNCH_ISSUER/);
    await assert.rejects(scan(dir,async()=>{calls++;},{...adapter,submissionModel:'verified-relay'}),/Invalid ELY launch adapter/);
    assert.equal(calls,0);
    await assert.rejects(fs.stat(path.join(dir,'binding.json')),{code:'ENOENT'});
});

test('verified factory event, issuer receipt, runtime and token metadata publish one binding',async t=>{
    const dir=await temp(t),f=fixture();f.launch(tokenA);
    const result=await scan(dir,f.rpc,adapter);
    assert.equal(result.status,'bound');assert.equal(result.address,tokenA);
    assert.equal(result.binding.issuer,issuer);assert.equal(result.binding.factory,factory);
    assert.equal(result.symbol,'LEAF');assert.equal(result.decimals,18);assert.equal(result.totalSupply,'1000000000');
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(dir,'binding.json'),'utf8')),result);
    assert.equal((await fs.stat(path.join(dir,'binding.json'))).mode&0o777,0o600);
});

test('foreign creator and noncanonical factory code are rejected',async t=>{
    const dir=await temp(t),f=fixture();f.launch(tokenA,foreign);
    assert.equal((await scan(dir,f.rpc,adapter)).status,'awaiting-launch');
    const bad=fixture();bad.launch(tokenA);bad.state.factoryCode='0x6002';
    await assert.rejects(scan(await temp(t),bad.rpc,adapter),/factory runtime hash mismatch/);
});

test('creator attribution requires a successful direct matching receipt',async t=>{
    for(const [edit,error] of [
        [{from:foreign},/successful direct transaction/],
        [{to:foreign},/successful direct transaction/],
        [{status:'0x0'},/successful direct transaction/],
        [{logs:[]},/launch event is absent/],
        [{blockHash:hash(997)},/receipt does not match its event block/]
    ]) {
        const dir=await temp(t),f=fixture();const log=f.launch(tokenA);
        Object.assign(f.state.receipts.get(log.transactionHash),edit);
        await assert.rejects(scan(dir,f.rpc,adapter),error);
        await assert.rejects(fs.stat(path.join(dir,'binding.json')),{code:'ENOENT'});
        await assert.rejects(fs.stat(path.join(dir,'cursor.json')),{code:'ENOENT'});
    }
});

test('an ERC-20 with a different launch supply is not bound',async t=>{
    const f=fixture();f.launch(tokenA);f.state.supply+=10n**18n;
    await assert.rejects(scan(await temp(t),f.rpc,adapter),/reviewed ELYS supply/);
});

test('duplicate issuer launch events fail closed instead of choosing an arbitrary token',async t=>{
    const dir=await temp(t),f=fixture();f.launch(tokenA,issuer,105,1);f.launch(tokenA,issuer,106,2);
    await assert.rejects(scan(dir,f.rpc,adapter),/Multiple issuer launches/);
    await assert.rejects(fs.stat(path.join(dir,'binding.json')),{code:'ENOENT'});
    await assert.rejects(scan(dir,f.rpc,adapter),/Multiple issuer launches/);
});

test('a failed final read cannot advance the cursor past an unpublished launch',async t=>{
    const dir=await temp(t),f=fixture();f.launch(tokenA);
    let reads=0;
    const flaky=async(method,params)=>{
        if(method==='eth_getBlockByNumber' && params[0]===toQuantity(f.state.head) && ++reads===2)
            throw Error('Transient final read');
        return f.rpc(method,params);
    };
    await assert.rejects(scan(dir,flaky,adapter),/Transient final read/);
    await assert.rejects(fs.stat(path.join(dir,'cursor.json')),{code:'ENOENT'});
    assert.equal((await scan(dir,f.rpc,adapter)).address,tokenA);
});

test('a second later launch withdraws the old binding and remains ambiguous on retry',async t=>{
    const dir=await temp(t),f=fixture();f.launch(tokenA);
    await scan(dir,f.rpc,adapter);
    f.state.head=112;f.launch(tokenB,issuer,111,2);
    await assert.rejects(scan(dir,f.rpc,adapter),/Multiple issuer launches/);
    await assert.rejects(fs.stat(path.join(dir,'binding.json')),{code:'ENOENT'});
    await assert.rejects(scan(dir,f.rpc,adapter),/Multiple issuer launches/);
});

test('a rescan can replay the original receipt but cannot accept another receipt for its token',async t=>{
    const dir=await temp(t),f=fixture();f.launch(tokenA);
    const original=await scan(dir,f.rpc,adapter);
    await fs.rm(path.join(dir,'cursor.json'));
    assert.deepEqual(await scan(dir,f.rpc,adapter),original);
    f.state.head=112;f.launch(tokenA,issuer,111,2);
    await assert.rejects(scan(dir,f.rpc,adapter),/Multiple issuer launches/);
    await assert.rejects(fs.stat(path.join(dir,'binding.json')),{code:'ENOENT'});
});

test('changing the reviewed issuer cannot retain a prior issuer binding or cursor',async t=>{
    const dir=await temp(t),f=fixture();f.launch(tokenA);
    await scan(dir,f.rpc,adapter);
    const changed={...adapter,issuer:foreign};
    assert.equal((await scan(dir,f.rpc,changed)).status,'awaiting-launch');
    await assert.rejects(fs.stat(path.join(dir,'binding.json')),{code:'ENOENT'});
});

test('orphaned binding is withdrawn and a canonical replacement launch is rescanned',async t=>{
    const dir=await temp(t),f=fixture();const old=f.launch(tokenA,issuer,105,1);
    assert.equal((await scan(dir,f.rpc,adapter)).address,tokenA);
    f.state.blocks.set(105,{number:toQuantity(105),hash:hash(1005)});
    f.state.logs=f.state.logs.filter(log=>log.transactionHash!==old.transactionHash);
    f.state.receipts.delete(old.transactionHash);
    f.launch(tokenB,issuer,108,3);
    const replacement=await scan(dir,f.rpc,adapter);
    assert.equal(replacement.address,tokenB);
    assert.equal(JSON.parse(await fs.readFile(path.join(dir,'binding.json'),'utf8')).address,tokenB);
});

test('the public export is atomic, readable, and unbound during reorg recovery and ambiguity',async t=>{
    const dir=await temp(t),publicDir=await temp(t),f=fixture();
    await fs.chmod(publicDir,0o755);
    const publicFile=path.join(publicDir,'holder-utility.json');
    const read=async()=>JSON.parse(await fs.readFile(publicFile,'utf8'));
    await scanAndPublish(dir,publicFile,f.rpc,adapter);
    assert.equal((await read()).address,'');
    f.state.head=112;
    const old=f.launch(tokenA,issuer,111,1);
    await scanAndPublish(dir,publicFile,f.rpc,adapter);
    assert.deepEqual(await read(),{chainId:99901,address:tokenA,name:'CLYVE',symbol:'LEAF',decimals:18,totalSupply:'1000000000'});
    assert.equal((await fs.stat(publicFile)).mode&0o777,0o644);
    assert.equal((await fs.stat(path.join(dir,'binding.json'))).mode&0o777,0o600);
    assert.deepEqual(await fs.readdir(publicDir),['holder-utility.json']);

    f.state.blocks.set(111,{number:toQuantity(111),hash:hash(9111)});
    f.state.logs=[];f.state.receipts.delete(old.transactionHash);
    f.launch(tokenB,issuer,112,2);
    const reorgRpc=async(method,params)=>{
        if(method==='eth_getLogs')assert.equal((await read()).address,'');
        return f.rpc(method,params);
    };
    await scanAndPublish(dir,publicFile,reorgRpc,adapter);
    assert.equal((await read()).address,tokenB);

    f.state.head=113;f.launch(tokenA,issuer,113,3);
    await assert.rejects(scanAndPublish(dir,publicFile,f.rpc,adapter),/Multiple issuer launches/);
    assert.equal((await read()).address,'');
});
