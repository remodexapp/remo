import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {localNetwork} from './admission.mjs';
async function withRpc(respond,run){
 let requests=0;const server=http.createServer(async(req,res)=>{let body='';for await(const part of req)body+=part;respond(res,JSON.parse(body),++requests);});
 await new Promise(done=>server.listen(0,'127.0.0.1',done));
 try{const net=localNetwork({chainId:31337,market:'0x'+'1'.repeat(40),runtimeHash:'0x'+'2'.repeat(64)},'http://127.0.0.1:'+server.address().port);await run(net,()=>requests);}
 finally{server.closeAllConnections();await new Promise(done=>server.close(done));}
}
test('a rate-limited read retries and returns the pinned RPC response',()=>withRpc((res,body,n)=>{
 if(n===1){res.writeHead(429).end();return;}res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({jsonrpc:'2.0',id:body.id,result:'0x7a69'}));
},async(net,count)=>{assert.equal(await net.rpc('eth_chainId'),'0x7a69');assert.equal(count(),2);}));
test('a transaction submission is never blindly retried by the transport',()=>withRpc(res=>res.writeHead(429).end(),async(net,count)=>{
 await assert.rejects(net.rpc('eth_sendRawTransaction',['0x01']),/RPC transport/);assert.equal(count(),1);
}));
test('an execution revert remains an immediate order decision',()=>withRpc((res,body)=>res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({jsonrpc:'2.0',id:body.id,error:{code:3,message:'execution reverted'}})),async(net,count)=>{
 await assert.rejects(net.rpc('eth_call',[{}]),error=>error.executionRevert===true);assert.equal(count(),1);
}));
