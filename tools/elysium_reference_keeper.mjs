// Build bounded price-update transactions. A deployment host supplies the signing callback after release approval.
import {Contract,Interface,keccak256,getAddress} from '../app/vendor/ethers-6.17.0.js';
const same=(a,b)=>getAddress(a)===getAddress(b);
export const referenceRelayAbi=new Interface([
  'function receiver() view returns(address)','function quoteToken() view returns(address)',
  'function inbox() view returns(address)','function sequence() view returns(uint64)',
  'function snapshotAvailable() view returns(address[],uint64[],uint64,uint64)',
  'function relaySelected(uint256[] indices,uint256 maxSubmissionCost,uint256 gasLimit,uint256 maxFeePerGas) payable returns(uint256)',
  'event ReferenceTicket(uint256 indexed ticketId,uint64 indexed sequence,uint64 observedAt,uint64 sourceBlock,bytes32 pricesHash)'
]);
const receiverAbi=[
  'function sourceRelay() view returns(address)','function sourceAlias() view returns(address)',
  'function targetChainId() view returns(uint256)','function quoteToken() view returns(address)',
  'function maxDeliveryDelay() view returns(uint32)',
  'function observation(address) view returns(uint64,uint64,uint64,uint64)',
  'function receivePrices(uint256,uint256,address,uint64,uint64,uint64,address[],uint64[])'
];
const inboxAbi=['function calculateRetryableSubmissionFee(uint256,uint256) view returns(uint256)'];

export async function prepareReferenceUpdate({source,child,release,payer,maxParentValue,refreshAfter=180,demandedStocks}) {
  if(release?.sourceChainId!==999 || release.targetChainId!==99901 || !release.stocks?.length || !payer ||
      !maxParentValue || BigInt(maxParentValue)<=0n || !(refreshAfter>0 && refreshAfter<600))
    throw Error('A reviewed deployment, payer and explicit HYPE budget are required.');
  if(Number((await source.getNetwork()).chainId)!==999 || Number((await child.getNetwork()).chainId)!==99901)
    throw Error('Reference RPC network mismatch.');
  for(const [provider,address,hash] of [[source,release.relay,release.relayRuntimeHash],
    [source,release.inbox,release.inboxRuntimeHash],[child,release.receiver,release.receiverRuntimeHash]])
    if(!hash || keccak256(await provider.getCode(address))!==hash)throw Error('Reference release code mismatch.');
  const parentHead=await source.getBlock('latest'),childHead=await child.getBlock('latest');
  const now=Date.now()/1000;
  if([parentHead,childHead].some(h=>!h || Math.abs(h.timestamp-now)>90))throw Error('A reference chain is not current.');
  const relay=new Contract(release.relay,referenceRelayAbi,source), receiver=new Contract(release.receiver,receiverAbi,child);
  if(!same(await relay.receiver(),release.receiver) || !same(await relay.inbox(),release.inbox) ||
    !same(await receiver.sourceRelay(),release.relay) || !same(await relay.quoteToken(),release.quote) ||
    !same(await receiver.quoteToken(),release.quote) || Number(await receiver.targetChainId())!==99901)
    throw Error('Reference release routing mismatch.');
  const [stocks,prices,observedAt,sourceBlock]=await relay.snapshotAvailable();
  if(stocks.length!==release.stocks.length || stocks.some((s,i)=>!same(s,release.stocks[i])) ||
      prices.length!==stocks.length || observedAt===0n || sourceBlock===0n ||
      observedAt>BigInt(Math.max(parentHead.timestamp,childHead.timestamp)+2))
    throw Error('Unexpected source observation.');
  const wanted=demandedStocks===undefined?null:new Set(demandedStocks.map(getAddress));
  const selected=stocks.map((stock,index)=>({stock,index,price:prices[index]})).filter(({stock,price})=>price>0n && (!wanted || wanted.has(getAddress(stock))));
  if(!selected.length)throw Error('All reviewed HyperCore spot references are unavailable.');
  let needsUpdate=false;
  for(const {stock} of selected){
    const prior=await receiver.observation(stock);
    if(prior[0]===0n || Number(prior[1])+refreshAfter<=childHead.timestamp)needsUpdate=true;
  }
  if(!needsUpdate)return null;
  const next=(await relay.sequence())+1n;
  const message=new Interface(receiverAbi).encodeFunctionData('receivePrices',
    [999,99901,release.quote,sourceBlock,observedAt,next,selected.map(({stock})=>stock),selected.map(({price})=>price)]);
  const sourceAlias=await receiver.sourceAlias();
  const estimated=await child.estimateGas({from:sourceAlias,to:release.receiver,data:message});
  const gasLimit=estimated*2n;
  const fees=await child.getFeeData();
  const maxFeePerGas=(fees.maxFeePerGas??fees.gasPrice??0n)*2n;
  if(maxFeePerGas<=0n)throw Error('Child gas price unavailable.');
  const inbox=new Contract(release.inbox,inboxAbi,source);
  const submission=(await inbox.calculateRetryableSubmissionFee((message.length-2)/2,parentHead.baseFeePerGas??0n))*2n;
  const value=submission+gasLimit*maxFeePerGas;
  if(value>BigInt(maxParentValue))throw Error('Reference update exceeds the explicit HYPE budget.');
  return {chainId:999,from:getAddress(payer),to:release.relay,value,
    data:referenceRelayAbi.encodeFunctionData('relaySelected',[selected.map(({index})=>index),submission,gasLimit,maxFeePerGas]),
    observationTime:Number(observedAt),sourceBlock:Number(sourceBlock),nextSequence:String(next),
    receiver:release.receiver,childGasLimit:String(gasLimit),maxFeePerGas:String(maxFeePerGas)};
}

export function createReferenceKeeper({prepare,send,clock=()=>Date.now(),retryAfterMs=600000}) {
  let busy=false,pending=null;
  return {
    async tick(){
      if(busy)return {status:'busy'};
      if(pending && clock()-pending.at<retryAfterMs)return {status:'awaiting-delivery',hash:pending.hash};
      busy=true;
      try {
        const job=await prepare();
        if(!job){pending=null;return {status:'current'}};
        if(!send)return {status:'unsigned',job};
        // The deployment host must supply a bounded signer; no private key is loaded by this module.
        const {chainId,from,to,value,data}=job;
        const tx=await send({chainId,from,to,value,data});
        pending={at:clock(),hash:tx.hash};
        const receipt=await tx.wait(1,60000);
        if(!receipt || Number(receipt.status)!==1){pending=null;throw Error('Parent reference update reverted.');}
        return {status:'parent-confirmed-awaiting-delivery',hash:tx.hash};
      } finally {busy=false}
    }
  };
}
