import assert from 'node:assert/strict';
import {test} from 'node:test';
import {id} from '../app/vendor/ethers-6.17.0.js';
import {fundingReferenceError,waitForFundingReference} from '../app/reference-ready.js';

const unavailable=Object.assign(Error('OracleUnavailable'),{
    code:'CALL_EXCEPTION',data:id('OracleUnavailable()').slice(0,10)
});

test('funding recognizes only an explicit Hub OracleUnavailable revert',async()=>{
    assert.equal(await fundingReferenceError(async()=>100n),null);
    assert.equal(await fundingReferenceError(async()=>{throw unavailable;}),unavailable);
    const other=Object.assign(Error('RPC failure'),{code:'CALL_EXCEPTION',data:'0x'});
    await assert.rejects(fundingReferenceError(async()=>{throw other;}),error=>error===other);
});

test('funding waits through stale reads and rechecks the wallet after a successful read',async()=>{
    const {signal}=new AbortController();
    let reads=0,checks=0;
    await waitForFundingReference(async()=>{
        if(++reads===1)throw unavailable;
        return 100n;
    },{signal,assertCurrent:()=>checks++,unavailable,pollMs:1});
    assert.equal(reads,2);
    assert.equal(checks,4);
});

test('funding cannot outlive a stalled RPC or a disposed desk',async()=>{
    const controller=new AbortController(),assertCurrent=()=>{},read=()=>new Promise(()=>{});
    await assert.rejects(waitForFundingReference(read,{signal:controller.signal,assertCurrent,unavailable,timeoutMs:5}),
        error=>error===unavailable);
    const waiting=waitForFundingReference(read,{signal:controller.signal,assertCurrent,unavailable});
    const cancelled=Error('Cancelled');
    controller.abort(cancelled);
    await assert.rejects(waiting,error=>error===cancelled);
});
