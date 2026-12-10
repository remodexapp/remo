// Retry bounded read batches; never replay transaction submission here.
const reads=new Set(['eth_chainId','eth_getBlockByNumber','eth_getCode','eth_call','eth_getTransactionReceipt',
 'eth_getTransactionCount','eth_estimateGas','eth_gasPrice','eth_getBalance','eth_getLogs']);
export async function sendKeeperRpcBatch(url,requests,{fetcher=fetch,wait=ms=>new Promise(done=>setTimeout(done,ms))}={}){
 const retryable=requests.every(q=>reads.has(q.method));
 for(let attempt=0;;attempt++){
  let response;
  try{response=await fetcher(url,{method:'POST',redirect:'error',headers:{'content-type':'application/json'},body:JSON.stringify(requests.length===1?requests[0]:requests),signal:AbortSignal.timeout(15000)});}
  catch(error){if(!retryable||attempt>=2)throw error;await wait(1000*2**attempt);continue;}
  if(retryable&&attempt<2&&(response.status===429||response.status>=500)){await response.body?.cancel();await wait(1000*2**attempt);continue;}
  if(!response.ok)throw Error('RPC HTTP '+response.status);
  const body=await response.json(),replies=new Map((Array.isArray(body)?body:[body]).map(r=>[r.id,r]));
  if(retryable&&attempt<2&&requests.some(q=>replies.get(q.id)?.error?.code===-32017)){await wait(1000*2**attempt);continue;}
  return requests.map(q=>{const r=replies.get(q.id);if(r?.jsonrpc!=='2.0')throw Error('Invalid RPC response.');
   if(r.error){const e=Error(q.method+' rejected by RPC ('+r.error.code+').');e.reverted=r.error.code===3||(/revert/i.test(r.error.message||'')&&['eth_call','eth_estimateGas'].includes(q.method));throw e;}
   if(!Object.hasOwn(r,'result'))throw Error('Incomplete RPC result.');return r.result;});
 }
}
