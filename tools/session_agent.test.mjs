// Isolated Anvil with fresh, disposable accounts and the compiled production market core.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createServer} from 'node:http';
import {spawn,execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {setTimeout as delay} from 'node:timers/promises';
import {Interface,ContractFactory,getAddress} from '../app/vendor/ethers-6.17.0.js';
import {runSession} from './session_agent.mjs';
import {waitForFixtureReceipt} from './admission_fixture.mjs';

const cli = fileURLToPath(new URL('./session_agent.mjs',import.meta.url));
const protocol = fileURLToPath(new URL('../protocol/',import.meta.url));
const exec = promisify(execFile);
const listen = server => new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
const close = server => new Promise(resolve => server.close(resolve));
test('session journal and owner mandate through actual Anvil transactions', {timeout:65000},async t => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(),'folio-session-'));
    t.after(() => fs.rm(tmp,{recursive:true,force:true}));
    await exec('forge',['build','--offline'],{cwd:protocol});
    const free = createServer();
    await listen(free);
    const port = free.address().port;
    await close(free);
    const upstream = 'http://127.0.0.1:'+port;
    const anvil = spawn('anvil',['--host','127.0.0.1','--port',String(port),'--chain-id','31337','--mnemonic-random','--silent'],{stdio:'ignore'});
    const stopped = new Promise(resolve => anvil.once('exit',resolve));
    t.after(async () => { anvil.kill(); await stopped; });
    async function rpc(method,params=[]) {
        const res = await fetch(upstream,{method:'POST',headers:{'content-type':'application/json'},
            body:JSON.stringify({jsonrpc:'2.0',id:1,method,params}),signal:AbortSignal.timeout(5000)});
        const obj = await res.json();
        if (obj.error) throw Error(obj.error.message);
        return obj.result;
    }
    for (let n=0;n<40;n++) {
        try { if (await rpc('eth_chainId')==='0x7a69') break; } catch {}
        await delay(75);
    }
    let loseBeforeForward = false;
    const captured = [];
    const proxy = createServer(async (req,res) => {
        let body = '';
        for await (const chunk of req) body+=chunk;
        const q = JSON.parse(body);
        if (q.method === 'eth_sendRawTransaction') {
            captured.push(q.params[0]);
            if (loseBeforeForward) { loseBeforeForward=false; res.writeHead(503).end(); return; }
        }
        try { res.end(JSON.stringify({id:q.id,jsonrpc:'2.0',result:await rpc(q.method,q.params)})); }
        catch (e) { res.end(JSON.stringify({id:q.id,jsonrpc:'2.0',error:{code:-32000,message:e.message}})); }
    });
    await listen(proxy);
    t.after(() => close(proxy));
    const owner = getAddress((await rpc('eth_accounts'))[0]);
    async function send(data,to) {
        const hash = await rpc('eth_sendTransaction',[{from:owner,gas:'0x989680',data,...(to?{to}:{})}]);
        const r = await waitForFixtureReceipt(rpc,hash);
        assert.equal(r.status,'0x1');
        return r;
    }
    async function deploy(name,args) {
        const artifact = JSON.parse(await fs.readFile(path.join(protocol,'out',name+'.sol',name+'.json'),'utf8'));
        const f = new ContractFactory(artifact.abi,artifact.bytecode.object);
        const tx = await f.getDeployTransaction(...args);
        const address = (await send(tx.data)).contractAddress;
        const abi = new Interface(artifact.abi);
        return {address,write:(name,args) => send(abi.encodeFunctionData(name,args),address),abi};
    }
    const stock = await deploy('DevToken',['Local stock','STK',18]), cash = await deploy('DevToken',['Local cash','CSH',6]);
    const market = await deploy('FolioBatchMarket',[stock.address,cash.address,3600]);
    async function marketRead(name,args=[]) {
        const result = await rpc('eth_call',[{to:market.address,data:market.abi.encodeFunctionData(name,args)},'latest']);
        return market.abi.decodeFunctionResult(name,result);
    }
    const local = path.join(tmp,'deployment.json');
    await fs.writeFile(local,JSON.stringify({chainId:31337,market:market.address,runtime:await rpc('eth_getCode',[market.address,'latest'])}));
    const args = {'state-dir':path.join(tmp,'state'),local,rpc:'http://127.0.0.1:'+proxy.address().port};
    const run = (command,opts={}) => runSession(command,{...args,...opts});
    const invoke = async (command,opts={}) => {
        const flags = Object.entries({...args,...opts}).flatMap(([key,v]) => v===true ? ['--'+key] : ['--'+key,v]);
        return JSON.parse((await exec(process.execPath,[cli,command,...flags])).stdout);
    };
    const {agent} = await invoke('init');
    assert.equal((await run('init')).agent,agent);
    assert.equal((await fs.stat(path.join(args['state-dir'],'session.sqlite'))).mode & 0o777,0o600);
    await rpc('anvil_setBalance',[agent,'0xde0b6b3a7640000']);
    await cash.write('faucet',[1000000000]);
    await cash.write('approve',[market.address,1000000000]);
    await market.write('deposit',[false,1000000000]);
    const timestamp = Number(BigInt((await rpc('eth_getBlockByNumber',['latest',false])).timestamp));
    const grant = async expiry => market.write('setMandate',[agent,true,expiry,25000000,40000000]);
    await grant(timestamp+600);
    await assert.rejects(run('bind',{owner,version:'2'}),/version/);
    assert.equal((await invoke('bind',{owner,version:'1'})).chainId,31337);
    const one = {'request-id':'one',side:'buy',lots:'1','limit-price-micros':'10000000'};
    const two = {...one,'request-id':'two','limit-price-micros':'12000000'};
    const third = {...one,'request-id':'three'};
    const order = opts => run('order',{...opts,broadcast:true});
    assert.equal((await invoke('order',one)).status,'simulated');
    assert.equal(await rpc('eth_getTransactionCount',[agent,'latest']),'0x0');
    const ownerNonce = await rpc('eth_getTransactionCount',[owner,'latest']);
    await assert.rejects(order({...one,side:'sell'}),/Side outside/);
    await assert.rejects(order({...one,lots:'3'}),/cap/);
    loseBeforeForward=true;
    await assert.rejects(order(one),/503/);
    assert.equal((await run('status',one)).status,'unobserved');
    await assert.rejects(order(two),/previous request/);
    // Concurrent child processes replay one immutable signature, even after a failed first send.
    const [a,b] = await Promise.all([invoke('order',{...one,broadcast:true}),invoke('order',{...one,broadcast:true})]);
    assert.equal(a.hash,b.hash);
    assert.equal(a.status,'included');
    assert.equal(a.orderId,'1');
    assert.equal(captured.length,2);
    assert.equal(captured[0],captured[1]);
    await assert.rejects(order({...one,lots:'2'}),/Request ID/);
    const second = await order(two);
    assert.equal(second.status,'included');
    assert.notEqual(second.hash,a.hash);
    assert.equal(second.orderId,'2');
    assert.equal(second.nonce,a.nonce+1);
    assert.equal(await rpc('eth_getTransactionCount',[owner,'latest']),ownerNonce);
    assert.equal((await marketRead('mandateOf',[owner,agent])).reserved,22000000n);
    assert.equal((await marketRead('orderCount'))[0],2n);
    await assert.rejects(order({...third,lots:'2'}),/cap/);
    const directAttempt = version => rpc('eth_call',[{from:agent,to:market.address,
        data:market.abi.encodeFunctionData('submitOrder',[1,version,owner,true,1,10000000])},'latest']);
    await market.write('revokeMandate',[agent]);
    await assert.rejects(directAttempt(1),/revert/);
    await assert.rejects(order(third),/version/);
    for (const slot of [0,1]) assert.equal((await marketRead('getOrder',[slot]))[0].open,false);
    assert.equal((await marketRead('mandateOf',[owner,agent])).reserved,0n);
    assert.equal((await marketRead('balanceOf',[owner])).quoteFree,1000000000n);
    await grant(timestamp+900);
    await assert.rejects(directAttempt(1),/revert/);
    assert.ok(await directAttempt(3));
    await assert.rejects(order(third),/version/);
    await run('bind',{owner,version:'3'});
    await assert.rejects(order(one),/another instruction or grant/);
    await rpc('evm_increaseTime',[901]);
    await rpc('evm_mine');
    await assert.rejects(order(third),/expired/);
    await assert.rejects(directAttempt(3),/revert/);
    assert.equal((await run('status',two)).hash,second.hash);
    assert.equal(await rpc('eth_getTransactionCount',[agent,'latest']),'0x2');
});
