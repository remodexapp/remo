import test from 'node:test';
import assert from 'node:assert/strict';
import {sendKeeperRpcBatch} from './keeper_rpc.mjs';
const response=body=>({ok:true,status:200,json:async()=>body});
test('read batch rate limits retry the same IDs and anchor parameters',async()=>{
 let n=0;const q=[{jsonrpc:'2.0',id:7,method:'eth_getCode',params:['0x01','0x123']}];
 const result=await sendKeeperRpcBatch('http://unused',q,{wait:async()=>{},fetcher:async(_,options)=>{n++;assert.deepEqual(JSON.parse(options.body),q[0]);return response(n===1?{jsonrpc:'2.0',id:7,error:{code:-32017,message:'rate limited'}}:{jsonrpc:'2.0',id:7,result:'0x6000'});}});
 assert.deepEqual(result,['0x6000']);assert.equal(n,2);
});
test('batched transaction submission never retries a rate limit',async()=>{
 let n=0;await assert.rejects(sendKeeperRpcBatch('http://unused',[{jsonrpc:'2.0',id:1,method:'eth_sendRawTransaction',params:['0x01']}],{wait:async()=>{},fetcher:async()=>{n++;return {ok:false,status:429};}}),/RPC HTTP 429/);assert.equal(n,1);
});
test('execution reverts preserve the keeper decision flag without retries',async()=>{
 let n=0;await assert.rejects(sendKeeperRpcBatch('http://unused',[{jsonrpc:'2.0',id:1,method:'eth_call',params:[]}],{wait:async()=>{},fetcher:async()=>{n++;return response({jsonrpc:'2.0',id:1,error:{code:3,message:'execution reverted'}});}}),error=>error.reverted===true);assert.equal(n,1);
});
