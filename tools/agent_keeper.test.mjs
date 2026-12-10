// Isolated RPC fixture. No upstream node, wallet import or external transaction.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {DatabaseSync} from 'node:sqlite';
import {writeFileSync} from 'node:fs';
import {mkdtemp, mkdir, writeFile, stat, rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {Interface,Transaction,formatEther} from '../app/vendor/ethers-6.17.0.js';

test('keeper verifies releases, rotates work, journals sends, confirms and rescans a reorg',async t => {
    const tmp = await mkdtemp(path.join(os.tmpdir(),'folio-keeper-'));
    t.after(() => rm(tmp,{recursive:true,force:true}));
    const market = '0x' + '11'.repeat(20), agent = '0x' + '22'.repeat(20);
    const pair = path.join(tmp,'pair.json'), state = path.join(tmp,'state');
    await mkdir(path.join(tmp,'releases'));
    await writeFile(pair,JSON.stringify({chainId:31338,deployment:market,automation:agent}));
    for (const [address,runtime] of [[market,'0x6001'],[agent,'0x6002']])
        await writeFile(path.join(tmp,'releases',address+'.json'),JSON.stringify({chainId:31338,market:address,targetMarket:market,runtime}));
    const abi = new Interface(['function market() returns(address)','function epoch() returns(uint64)',
        'function closesAt() returns(uint64)','function orderCount() returns(uint256)','function nextId() returns(uint256)',
        'function instructions(uint256) returns(address,bool,uint64,uint64,uint64,uint64,uint8,uint64,uint64)',
        'function clear(uint64)','function execute(uint256)']);
    let balance = '0x0', hash = '0x' + 'aa'.repeat(32), height = 1, epoch = 5, orders = 0, nonce = 0, timestamp = 100;
    let submitted = false, lowGas = false, mismatch = false, chain = 31338;
    const receipts = {}, sends = [], pool = new Map();
    let retireBeforeSend = false, hold = false, baseFee = 1n, marketTip = 2n;
    function mine(signed,reverted=false) {
        const tx = abi.parseTransaction(signed);
        assert.equal(signed.nonce,nonce++);
        if (!reverted) {
            if (tx.name === 'execute') { submitted = true; orders = 1; }
            else { epoch++; orders = 0; }
        }
        receipts[signed.hash] = {transactionHash:signed.hash,blockNumber:head().number,blockHash:hash,
            status:reverted ? '0x0' : '0x1',effectiveGasPrice:'0x2',gasUsed:'0x8000',from:signed.from,to:signed.to};
        pool.clear();
    }
    function agePending(field='sentAt') {
        const db = new DatabaseSync(path.join(state,'worker.sqlite'));
        db.prepare(`UPDATE metadata SET v=json_set(v,?,1000) WHERE k='pending'`).run('$.'+field);
        db.close();
    }
    const head = () => ({hash,parentHash:'0x'+'bb'.repeat(32),number:'0x'+height.toString(16),
        timestamp:'0x'+timestamp.toString(16),baseFeePerGas:'0x'+baseFee.toString(16)});
    function rpc({method,params}) {
        switch (method) {
        case 'eth_chainId': return '0x'+chain.toString(16);
        case 'eth_getBlockByNumber': return head();
        case 'eth_getBalance': return balance;
        case 'eth_getCode':
            if (retireBeforeSend && params[1] === 'latest') {
                writeFileSync(pair,JSON.stringify({chainId:31338,deployment:market,automation:'0x'+'33'.repeat(20)}));
            }
            return params[0] === market ? '0x6001' : mismatch ? '0x6003' : '0x6002';
        case 'eth_getTransactionReceipt': return receipts[params[0]] ?? null;
        case 'eth_getTransactionByHash': return pool.has(params[0]) ? {hash:params[0],blockHash:null} : null;
        case 'eth_getTransactionCount': return '0x'+(nonce+(params[1] === 'pending' && pool.size ? 1 : 0)).toString(16);
        case 'eth_gasPrice': return '0x'+(baseFee+marketTip).toString(16);
        case 'eth_call': {
            const tx = abi.parseTransaction(params[0]);
            const result = {market:[market],epoch:[epoch],closesAt:[200],orderCount:[orders],nextId:[3],
                instructions:[market,true,1,10,1,10000,submitted ? 2 : 1,0,0]};
            return abi.encodeFunctionResult(tx.name,result[tx.name] ?? []);
        }
        case 'eth_estimateGas': {
            const tx = abi.parseTransaction(params[0]);
            return (lowGas || (tx.name === 'execute' && tx.args[0] === 1n)) ? '0x1000000' : '0x10000';
        }
        case 'eth_sendRawTransaction': {
            const signed = Transaction.from(params[0]);
            assert.equal(signed.chainId,31338n);
            assert.equal(signed.value,0n);
            assert.equal(signed.nonce,nonce);
            assert.ok(signed.maxFeePerGas <= 2_000_000_000n);
            const tx = abi.parseTransaction(signed);
            assert.equal(signed.to,tx.name === 'execute' ? agent : market);
            sends.push([tx.name,Number(tx.args[0])]);
            if (hold) pool.set(signed.hash,signed); else mine(signed);
            return signed.hash;
        }
        default: throw Error('Unexpected RPC method ' + method);
        }
    }
    const server = createServer(async (req,res) => {
        let text = '';
        for await (const part of req) text += part;
        const q = JSON.parse(text);
        const answer = call => ({id:call.id,jsonrpc:'2.0',result:rpc(call)});
        res.end(JSON.stringify(Array.isArray(q) ? q.map(answer).reverse() : answer(q)));
    });
    await new Promise(r => server.listen(0,'127.0.0.1',r));
    t.after(() => new Promise(r => server.close(r)));
    const cli = fileURLToPath(new URL('agent_keeper.mjs',import.meta.url));
    const invoke = async (...args) => JSON.parse((await promisify(execFile)(process.execPath,[cli,'--state-dir',state,
        '--local',pair,'--rpc','http://127.0.0.1:'+server.address().port,...args])).stdout);
    const first = await invoke('--init');
    assert.equal(first.operator,(await invoke('--init')).operator);
    assert.equal((await stat(path.join(state,'operator.key'))).mode & 0o777,0o600);
    const unfunded = await invoke('--once');
    assert.equal(unfunded.status,'waiting-funds');
    assert.equal(unfunded.trackedQueued,2);
    balance = '0xde0b6b3a7640000'; // RPC fixture value only.
    assert.equal((await invoke('--once','--legacy-exits-only')).status,'watching');
    assert.equal(sends.length,0);
    lowGas = true;
    assert.equal((await invoke('--once')).status,'waiting-gas-limit');
    lowGas = false;
    assert.equal((await invoke('--once')).status,'submitted');
    assert.equal((await invoke('--once')).lastTx.result,'confirmed');
    assert.deepEqual(sends,[['execute',2]]);
    timestamp = 300;
    assert.equal((await invoke('--once','--daily-eth','0.000000000000000001')).status,'waiting-fee-budget');
    assert.equal((await invoke('--once','--legacy-exits-only')).status,'submitted');
    assert.equal((await invoke('--once','--legacy-exits-only')).status,'confirmed');
    assert.equal((await invoke('--once')).status,'watching');
    assert.deepEqual(sends,[['execute',2],['clear',5]]);
    // Same-height replacement restores queued IDs that were terminal on the prior branch.
    hash = '0x' + 'cc'.repeat(32); submitted = false;
    assert.equal((await invoke('--once')).trackedQueued,2);
    assert.deepEqual(sends.at(-1),['execute',2]);
    chain = 99901;
    await assert.rejects(invoke('--once'));
    assert.match((await invoke('--status')).error,/chain/);
    chain = 31338; mismatch = true;
    await assert.rejects(invoke('--once'));
    assert.match((await invoke('--status')).error,/runtime/);
    assert.equal(sends.length,3);
    mismatch = false;
    assert.equal((await invoke('--once')).status,'confirmed');
    // Restart with a known underpriced transaction. Try independent hard limits, then let
    // either the original or replacement win. A whole same-nonce lineage incurs one fee.
    hold = true;
    for (const winner of ['original','replacement']) {
        baseFee = 1n; marketTip = 2n;
        const first = await invoke('--once');
        assert.equal(first.status,'submitted');
        const original = pool.get(first.pending.hash);
        baseFee = 18n; marketTip = 4n; agePending();
        const limits = [
            ['max-gwei',['--max-gwei','0.000000010']],
            ['max-tx-eth',['--max-tx-eth','0.0000000000004']],
            ['daily-eth',['--daily-eth',formatEther(BigInt(first.spent24hWei)+400_000n)]],
        ];
        for (const [limit,flags] of limits) {
            const blocked = await invoke('--once',...flags);
            assert.equal(blocked.status,'waiting-gas-price');
            assert.equal(blocked.pending.blockedBy,limit);
            assert.equal(pool.size,1);
        }
        const savedBalance = balance; balance = '0x50000';
        assert.equal((await invoke('--once')).pending.blockedBy,'balance');
        balance = savedBalance;
        const raised = await invoke('--once');
        assert.equal(raised.status,'repriced');
        const revised = pool.get(raised.pending.hash);
        assert.deepEqual(raised.pending.hashes,[original.hash,revised.hash]);
        assert.deepEqual([revised.nonce,revised.data,revised.to,revised.value,revised.gasLimit],
            [original.nonce,original.data,original.to,original.value,original.gasLimit]);
        assert.ok(revised.maxFeePerGas > original.maxFeePerGas && revised.maxPriorityFeePerGas > original.maxPriorityFeePerGas);
        assert.equal((await invoke('--once')).status,'pending');
        const mined = winner === 'original' ? original : revised;
        mine(mined);
        const confirmed = await invoke('--once');
        assert.equal(confirmed.lastTx.hash,mined.hash);
        assert.deepEqual(confirmed.lastTx.hashes,raised.pending.hashes);
        assert.equal(BigInt(confirmed.spent24hWei)-BigInt(first.spent24hWei),0x10000n);
        // The other intent (execute after clear) becomes eligible on the next pass.
        if (winner === 'original') { hash='0x'+'dd'.repeat(32); submitted=false; }
    }
    // Another keeper clears this batch before our pending clear lands. The stale
    // transaction can no longer succeed, but the next batch still needs this signer.
    for (const reprice of [false,true]) {
        baseFee = 1n; marketTip = 2n; orders = 1;
        const original = await invoke('--once');
        assert.equal(original.status,'submitted');
        const stale = pool.get(original.pending.hash);
        epoch++; // Another closer advanced the epoch and the next batch filled.
        const before = sends.length;
        agePending();
        assert.equal((await invoke('--once')).status,'pending');
        pool.clear();
        const waiting = await invoke('--once');
        assert.equal(waiting.status,'waiting-contract');
        assert.ok(Date.parse(waiting.pending.recoveryAfter) > Date.now());
        assert.equal(sends.length,before);
        agePending('staleSince');
        if (reprice) baseFee = 30n;
        assert.equal((await invoke('--once','--max-tx-eth','0.0000000000000001')).status,'waiting-gas-price');
        const recovery = await invoke('--once');
        assert.equal(recovery.status,'recovering-nonce');
        const retry = pool.get(recovery.pending.hash);
        assert.deepEqual([retry.nonce,retry.data,retry.to],[stale.nonce,stale.data,stale.to]);
        assert.equal(retry.hash === stale.hash,!reprice);
        mine(retry,true);
        assert.equal((await invoke('--once')).lastTx.result,'reverted');
        const next = await invoke('--once');
        assert.deepEqual(next.pending.action,{kind:'clear',id:String(epoch)});
        assert.equal(next.pending.nonce,stale.nonce+1);
        mine(pool.get(next.pending.hash));
        assert.equal((await invoke('--once')).lastTx.result,'confirmed');
    }
    orders = 1;
    hold = false;
    const beforeRetirement = sends.length;
    retireBeforeSend = true;
    const output = await promisify(execFile)(process.execPath,[cli,'--state-dir',state,
        '--local',pair,'--rpc','http://127.0.0.1:'+server.address().port,'--poll-ms','1000'],{timeout:8000});
    assert.equal(JSON.parse(output.stdout.trim().split('\n').at(-1)).status,'retired');
    assert.equal(sends.length,beforeRetirement);
});
