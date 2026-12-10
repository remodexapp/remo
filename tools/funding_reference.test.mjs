import test from 'node:test';
import assert from 'node:assert/strict';
import {id} from '../app/vendor/ethers-6.17.0.js';
import {fundingReferenceError,waitForFundingReference} from '../app/reference-ready.js';
const unavailable=Object.assign(Error('Reference unavailable'),{code:'CALL_EXCEPTION',data:id('OracleUnavailable()').slice(0,10)});

test('funding waits for actual reference recovery and rechecks the current wallet scope',async()=>{
    let reads=0,checks=0;
    await waitForFundingReference(async()=>{if(++reads<3)throw unavailable;return 100n;},
        {signal:new AbortController().signal,assertCurrent:()=>checks++,unavailable,pollMs:1,timeoutMs:100});
    assert.equal(reads,3);assert.equal(checks,6);
});
test('funding never treats network or other contract errors as refresh permission',async()=>{
    const error=Object.assign(Error('RPC down'),{code:'NETWORK_ERROR'});
    await assert.rejects(fundingReferenceError(async()=>{throw error;}),e=>e===error);
    await assert.rejects(waitForFundingReference(async()=>100n,{signal:new AbortController().signal,
        assertCurrent:()=>{throw Error('Wallet changed');},unavailable,timeoutMs:100}),/Wallet changed/);
});
test('funding wait is bounded even for a stalled RPC and aborts when the desk is disposed',async()=>{
    await assert.rejects(waitForFundingReference(()=>new Promise(()=>{}),{signal:new AbortController().signal,
        assertCurrent:()=>{},unavailable,timeoutMs:10}),e=>e===unavailable);
    const controller=new AbortController();controller.abort(Error('Desk disposed'));
    await assert.rejects(waitForFundingReference(async()=>100n,{signal:controller.signal,assertCurrent:()=>{},unavailable}),/Desk disposed/);
});
