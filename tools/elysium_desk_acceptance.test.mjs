import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {test} from 'node:test';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
const exec=promisify(execFile);
const keeperCli=fileURLToPath(new URL('./agent_keeper.mjs',import.meta.url));
import {refreshMarketActivity} from '../app/market-activity-core.js';
import {readPersonalHistory} from '../app/personal-history.js';
import {JsonRpcProvider,getAddress} from '../app/vendor/ethers-6.17.0.js';
import {verifyPrivateReceipt} from './admission_private.mjs';
import {setupElysiumVenue, waitForElysiumFixture} from './elysium_desk_fixture.mjs';
import {runPrivateAgent} from './private_agent.mjs';
import {jobName, privateActionTx, readSealedJob, sponsorReleases, verifyPrivateTarget} from './private_sponsor.mjs';


const price = 100_000_000n;
const bidPrice = 101_000_000n;
const capital = 400_000_000n;

function revertedWith(selector) {
    return ({revertData}) => (typeof revertData === 'string' ? revertData : revertData?.data)?.startsWith(selector) === true;
}

for (const decimals of [8,18]) test('Elysium desk settles '+decimals+' decimal assets and enforces stale and revoked orders on loopback Anvil',
    {timeout:45_000}, async t => {
        const share = 10n ** BigInt(decimals);
        const fixture = await setupElysiumVenue(t, {stockDecimals:decimals});
        const {chainId, market, marketId, certificate} = fixture.manifest;
        const release = {chainId, markets:{NVDA:fixture.manifest}};
        const releases = sponsorReleases(release, chainId);
        const {stock, cash, hub, owner, seller, operator, sponsor} = fixture;
        const [mark, sourceTimestamp, sequence] = await hub.read('referenceDetails', [marketId]);
        assert.deepEqual([mark, sourceTimestamp, sequence], [price, fixture.firstReference.observedAt, 1n]);

        const agent = (side, command, options = {}) => runPrivateAgent(command, {
            local:fixture.local, rpc:fixture.rpcUrl, 'state-dir':path.join(fixture.tmp, 'sdk', side), ...options
        });
        const [{agent:bidder}, {agent:asker}] = await Promise.all([agent('bid', 'init'), agent('ask', 'init')]);
        const expiry = Number(BigInt((await fixture.head()).timestamp)) + 600;
        const risk = await fixture.deploy('ElysiumStockRiskAccount', 'ElysiumStockRiskAccount.sol', [
            owner, market, marketId, fixture.manifest.runtimeHash, [bidder, 220_000_000, capital, 450_000_000, 1000, expiry]
        ]);
        await cash.write('faucet', [capital]);
        await cash.write('approve', [risk.address, capital]);
        await risk.write('deposit', [false, capital]);
        await stock.write('faucet', [3n * share], seller);
        await stock.write('approve', [market, 3n * share], seller);
        await fixture.write('deposit', [true, 3n * share], seller);
        await fixture.write('setMandate', [asker, false, expiry, 3, 3], seller);
        const [bidBound, askBound] = await Promise.all([
            agent('bid', 'bind', {owner:risk.address, version:'1'}),
            agent('ask', 'bind', {owner:seller, version:'1'})
        ]);
        assert.equal(bidBound.limits.risk, true);
        assert.equal(askBound.limits.risk, false);

        const bid = {'request-id':'risk-bid', side:'buy', lots:'2', 'limit-price-micros':String(bidPrice), submit:true};
        const ask = {'request-id':'owner-ask', side:'sell', lots:'1', 'limit-price-micros':String(price), submit:true};
        async function queueAndSeal(bidInstruction, askInstruction) {
            const receipts = await Promise.all([agent('bid', 'order', bidInstruction), agent('ask', 'order', askInstruction)]);
            const [{batchId}, sellerReceipt] = receipts;
            assert.equal(sellerReceipt.batchId, batchId);
            for (const receipt of receipts) assert.equal(receipt.decision, 'accepted', receipt.receipt.body.reason);
            const filename = jobName(market, batchId, marketId);
            const action = await waitForElysiumFixture(() => {
                try { return readSealedJob(fixture.spool, filename, releases, chainId); }
                catch (error) { if (error.code !== 'ENOENT') throw error; }
            }, 'the real operator’s sealed sponsor job');
            await verifyPrivateTarget(action, releases, (await fixture.head()).number, fixture.rpc);
            const tx = privateActionTx(action, chainId);
            const [,, entries] = hub.abi.decodeFunctionData('executeAuthorizedBatch', tx.data);
            assert.equal(entries.length, 2);
            for (const entry of entries) {
                const [digest] = await hub.read('orderHash', [marketId, entry.order]);
                const proof = receipts.find(({orderDigest}) => orderDigest === digest);
                assert.ok(proof);
                const order = entry.order.toObject();
                const signed = verifyPrivateReceipt({chainId, market, marketId, certificate, order,
                    signature:entry.signature, receipt:proof.receipt});
                assert.equal(signed.orderDigest, proof.orderDigest);
            }
            return {tx, batchId, filename};
        }

        async function reportSponsorResult(batch, receipt, state) {
            await fs.writeFile(path.join(fixture.spool, 'results', batch.filename), JSON.stringify({
                format:'folio-sponsor-result-v1', chainId, market, marketId, batchId:batch.batchId,
                state, txHash:receipt.transactionHash, hashes:[receipt.transactionHash]
            }), {mode:0o600});
        }

        async function sdkSettlement(side, instruction, state) {
            return waitForElysiumFixture(async () => {
                const status = await agent(side, 'status', instruction);
                return status.settlement?.state === state && status.settlement;
            }, 'SDK-verified ' + state + ' transaction');
        }

        const keeperState=path.join(fixture.tmp,'native-keeper');
        const keeper=async(...flags)=>JSON.parse((await exec(process.execPath,[keeperCli,'--private-only','--local',fixture.local,
            '--rpc',fixture.rpcUrl,'--private-spool',fixture.spool,'--state-dir',keeperState,...flags])).stdout.trim().split('\n').at(-1));
        const {operator:keeperPayer}=await keeper('--init');
        await fixture.rpc('anvil_setBalance',[keeperPayer,'0xde0b6b3a7640000']);
        const first = await queueAndSeal(bid, ask);
        const submitted=await keeper('--once');
        assert.equal(submitted.status,'submitted',submitted.error);
        const confirmed=await keeper('--once');
        assert.equal(confirmed.status,'confirmed',confirmed.error);
        const payment=await fixture.rpc('eth_getTransactionReceipt',[submitted.pending.hash]);
        assert.equal(payment.status, '0x1');
        assert.equal(getAddress(payment.from),keeperPayer);
        assert.equal(confirmed.privateOnly,true);
        assert.equal((await keeper('--once')).status,'watching');
        const [buyerFill, sellerFill] = await Promise.all([
            sdkSettlement('bid', bid, 'included'), sdkSettlement('ask', ask, 'included')
        ]);
        assert.deepEqual([buyerFill.outcome, buyerFill.filled, buyerFill.price, buyerFill.batchOrders, buyerFill.txHash],
            ['partially-filled', '1', String(price), 2, payment.transactionHash]);
        assert.deepEqual([sellerFill.outcome, sellerFill.filled, sellerFill.price, sellerFill.txHash],
            ['filled', '1', String(price), payment.transactionHash]);
        assert.deepEqual(Array.from(await hub.read('balanceOf', [marketId, risk.address])), [share, capital-price, 0n, 0n]);
        assert.equal((await risk.read('lifetimeUsed'))[0], bidPrice);
        const activity=await refreshMarketActivity({manifest:release,rpc:fixture.rpc,blockTag:'latest'});
        assert.equal(activity.markets.NVDA.lastPriceMicros,String(price));
        assert.equal(activity.markets.NVDA.trades24h,1);
        assert.equal(activity.markets.NVDA.volume24hMicros,String(price));
        const historyProvider=new JsonRpcProvider(fixture.rpcUrl,undefined,{cacheTimeout:-1});
        try {
            const personal=await readPersonalHistory({wallet:seller,chainId,markets:release.markets,provider:historyProvider});
            assert.equal(personal.orders.length,1,personal.notice);
            assert.equal(personal.orders[0].status,'Filled');
            assert.equal(personal.orders[0].settlementHash,payment.transactionHash);
        } finally {historyProvider.destroy()}

        await fixture.write('withdraw', [false, price], seller);
        assert.equal((await cash.read('balanceOf', [seller]))[0], price);

        const zeroInstruction={...bid,lots:'1','request-id':'no-counterparty'};
        const zeroReceipt=await agent('bid','order',zeroInstruction);
        const zeroFile=jobName(market,zeroReceipt.batchId,marketId);
        await waitForElysiumFixture(()=>{
            try{return readSealedJob(fixture.spool,zeroFile,releases,chainId)}
            catch(error){if(error.code!=='ENOENT')throw error}
        },'zero-fill batch sealed for real keeper');
        assert.equal((await keeper('--once')).status,'submitted');
        assert.equal((await keeper('--once')).status,'confirmed');
        const zero=await sdkSettlement('bid',zeroInstruction,'included');
        assert.equal(zero.outcome,'unfilled');assert.equal(zero.filled,'0');
        assert.equal((await risk.read('lifetimeUsed'))[0],bidPrice);
        const afterZero=await refreshMarketActivity({manifest:release,rpc:fixture.rpc,blockTag:'latest',previous:activity});
        assert.equal(afterZero.markets.NVDA.trades24h,1);
        assert.equal(afterZero.markets.NVDA.lastPriceMicros,String(price));

        const nextBid = {...bid, 'request-id':'risk-bid-in-flight'};
        const nextAsk = {...ask, 'request-id':'owner-ask-in-flight'};
        const inFlight = await queueAndSeal(nextBid, nextAsk);
        const sponsorCall = () => fixture.rpc('eth_call', [{from:sponsor, ...inFlight.tx}, 'latest']);
        await sponsorCall();
        await fixture.rpc('evm_increaseTime', [fixture.referenceMaxAge + 1]);
        await fixture.rpc('evm_mine');
        assert.ok(BigInt((await fixture.head()).timestamp) - sourceTimestamp > BigInt(fixture.referenceMaxAge));
        await assert.rejects(sponsorCall, revertedWith(hub.abi.getError('OracleUnavailable').selector));
        const staleQueued=await agent('bid', 'order', {...bid, 'request-id':'risk-stale'});
        assert.equal(staleQueued.decision,'accepted');
        const refreshed = await fixture.publishReference();
        assert.equal((await hub.read('referenceDetails', [marketId]))[2], 2n);
        await sponsorCall();

        await risk.write('revoke');
        await assert.rejects(sponsorCall, revertedWith(risk.abi.getError('StalePolicy').selector));
        const prevented = await fixture.send(sponsor, inFlight.tx.data, inFlight.tx.to);
        assert.equal(prevented.status, '0x0');
        await reportSponsorResult(inFlight, prevented, 'reverted');
        const revoked = await sdkSettlement('bid', nextBid, 'reverted');
        assert.equal(revoked.txHash, prevented.transactionHash);
        assert.equal((await hub.read('usedBatch', [marketId, inFlight.batchId]))[0], false);
        assert.equal((await risk.read('lifetimeUsed'))[0], bidPrice);
        await assert.rejects(agent('bid', 'order', {...bid, 'request-id':'after-revocation'}), /policy changed/);
        assert.equal((await agent('bid', 'history')).orders.length, 4);

        await fixture.rpc('evm_increaseTime', [fixture.referenceMaxAge + 1]);
        await fixture.rpc('evm_mine');
        await risk.write('withdraw', [true, share]);
        await risk.write('withdraw', [false, capital-price]);
        assert.equal((await stock.read('balanceOf', [owner]))[0], share);
        assert.equal((await cash.read('balanceOf', [owner]))[0], capital-price);
        assert.deepEqual(Array.from(await hub.read('balanceOf', [marketId, risk.address])), [0n, 0n, 0n, 0n]);
        assert.equal((await hub.read('totalQuoteLiability'))[0], 0n);
        assert.equal(await fixture.rpc('eth_getTransactionCount', [operator, 'latest']), '0x0');
        assert.equal(await fixture.rpc('eth_getTransactionCount', [bidder, 'latest']), '0x0');
        t.diagnostic('Aliased receiver observations used timestamps ' + sourceTimestamp + ' and ' + refreshed.observedAt +
            ' on Anvil 31337. Local sponsor receipts: partial fill ' + payment.transactionHash +
            ', revoked batch ' + prevented.transactionHash + '.');
    });
