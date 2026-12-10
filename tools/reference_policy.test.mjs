import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Interface,id} from '../app/vendor/ethers-6.17.0.js';
import {referenceUnavailable} from './reference_policy.mjs';

const market='0x0000000000000000000000000000000000000100';
const marketId='0x0000000000000000000000000000000000000200';
const head={number:'0x10'};
const release={market,marketId,referenceType:'hypercore-spot-v1'};
const errorWith=revertData=>Object.assign(Error('RPC declined eth_call.'),{revertData});

test('native reference probe uses the exact stock and pinned block',async()=>{
    const abi=new Interface(['function referenceDetails(address stock) view returns(uint256,uint64,uint64)']);
    const rpc=async(method,params)=>{
        assert.equal(method,'eth_call');
        assert.deepEqual(params,[{to:market,data:abi.encodeFunctionData('referenceDetails',[marketId])},head.number]);
        return abi.encodeFunctionResult('referenceDetails',[100_000_000n,1000n,1n]);
    };
    assert.equal(await referenceUnavailable({...release,rpc},head),false);
    assert.equal(await referenceUnavailable({market,marketId,rpc:()=>assert.fail('Legacy release queried')},head),false);
});

test('only the exact OracleUnavailable revert defers reference checks',async()=>{
    const selector=id('OracleUnavailable()').slice(0,10);
    const probe=error=>referenceUnavailable({...release,rpc:async()=>{throw error;}},head);
    assert.equal(await probe(errorWith(selector)),true);
    for(const error of [Error('Network unavailable'),errorWith('0x'),errorWith(selector+'00'),errorWith('0x08c379a0')]) {
        await assert.rejects(probe(error),caught=>caught===error);
    }
    await assert.rejects(referenceUnavailable({...release,rpc:async()=>'0x'},head));
});
