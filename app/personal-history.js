import singleVenue from './private-contracts.json' with {type:'json'}
import stockHub from './private-hub-contracts.json' with {type:'json'}
import elysiumHub from './elysium-contracts.json' with {type:'json'}
import {Contract,Interface,JsonRpcProvider,TypedDataEncoder,getAddress,keccak256} from './vendor/ethers-6.17.0.js'
import {venueDomain} from './private-hub-scope.js'
import {knownAccounts,savedAccountKey,verifyRiskAccount} from './private-risk.js'
import {bridgeRead,finished,orderState,pairingKey} from './order-bridge.js'

const urls=new Map([[99901,'https://rpc.elysium.kinetiq.xyz'],[31337,'http://127.0.0.1:19545'],[31338,'http://127.0.0.1:19550']])
const legacy=new Interface(singleVenue.market), hub=new Interface(stockHub.market)
const orderComponents=legacy.getFunction('executeBatch').inputs[1].arrayChildren.components[0].components
const orderTypes={Order:orderComponents.map(({name,type})=>({name,type}))}
const hash=value=>typeof value==='string' && /^0x[0-9a-f]{64}$/i.test(value)
const same=(a,b)=>typeof a==='string' && typeof b==='string' && a.toLowerCase()===b.toLowerCase()
const uint=value=>typeof value==='string' && /^\d{1,20}$/.test(value) && BigInt(value)<1n<<64n
const idOf=(scope,digest)=>[scope.chainId,scope.market,scope.marketId || '',digest].join(':').toLowerCase()
const matches=(row,scope)=>row?.stock===scope.stock && row.chainId===scope.chainId && same(row.market,scope.market) &&
  (scope.marketId?same(row.marketId,scope.marketId):row.marketId===undefined)
const withDeadline=(signal,ms)=>signal?AbortSignal.any([signal,AbortSignal.timeout(ms)]):AbortSignal.timeout(ms)

// Use the SDK's batching and contract decoder while allowing wallet changes to cancel the transport.
class HistoryProvider extends JsonRpcProvider {
  constructor(chainId,signal){
    super(urls.get(chainId),chainId,{staticNetwork:true,cacheTimeout:-1,batchStallTime:0})
    this.url=urls.get(chainId)
    this.signal=signal
  }
  async _send(payload){
    const response=await fetch(this.url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload),
      cache:'no-store',credentials:'omit',redirect:'error',signal:withDeadline(this.signal,10000)})
    if(!response.ok)throw Error('The history RPC is unavailable.')
    const result=await response.json()
    return Array.isArray(result)?result:[result]
  }
}

function saved(storage,key){
  try{return knownAccounts(storage,key)}catch{return []}
}
function paired(chainId){
  try{return pairingKey(sessionStorage.getItem('newleaf-ely:bridge:'+chainId))}catch{return null}
}
async function discoverSessions(api,scopes,notices,signal){
  try{
    const reply=await api('sessions',{})
    if(reply.chainId!==scopes[0].chainId || !Array.isArray(reply.sessions))throw Error('Invalid session directory.')
    if(reply.unavailable?.length)notices.add('Some local agent records could not be read.')
    return reply.sessions
  }catch(error){
    signal?.throwIfAborted()
    if(error.status!==404){notices.add('Local agent history is unavailable. Reconnect your agent in Trade.');return []}
    // Older local agents can read their existing orders via /info and /history.
    const scopesWithAccounts=scopes.filter(scope=>scope.saved.length)
    notices.add('This agent version can show private orders for trading accounts opened in this browser.')
    const sessions=await Promise.allSettled(scopesWithAccounts.map(scope=>api('info',{stock:scope.stock})))
    if(sessions.some(v=>v.status==='rejected'))notices.add('Some local agent records could not be read.')
    return sessions.flatMap(value=>value.status==='fulfilled'?[value.value]:[])
  }
}

async function bridgeOrders(api,scope,session,chainRows,notices,read,signal){
  const body={stock:scope.stock,market:scope.market,...(scope.marketId?{marketId:scope.marketId}:{}),agent:session.agent,owner:session.owner}
  function valid(row){
    return matches(row,scope) && same(row.owner,body.owner) && same(row.agent,body.agent) &&
      ['buy','sell'].includes(row.side) && uint(row.lots) && BigInt(row.lots)>0n && uint(row.limitPriceMicros) && BigInt(row.limitPriceMicros)>0n &&
      hash(row.orderDigest) && hash(row.batchId) && typeof row.requestId==='string'
  }
  const rows=[],seen=new Set()
  let cursor
  try{
    do{
      signal?.throwIfAborted()
      const page=await api('history',{...body,limit:100,...(cursor?{cursor}:{})})
      if(!Array.isArray(page.orders) || (scope.marketId && (!matches(page,scope) || !same(page.agent,body.agent) || !same(page.owner,body.owner))))
        throw Error('History scope changed.')
      for(const row of page.orders){
        if(!valid(row))throw Error('Order scope changed.')
        rows.push(row)
      }
      cursor=page.nextCursor
      if(cursor!=null && (typeof cursor!=='string' || !/^[1-9]\d{0,18}$/.test(cursor) || seen.has(cursor)))throw Error('Invalid history cursor.')
      seen.add(cursor)
    }while(cursor)
  }catch{signal?.throwIfAborted();notices.add('Some local agent records could not be read.')}

  // Included orders already have an on-chain result. Refresh a recent outstanding admission without resubmitting it.
  const index=rows.findIndex(row=>!finished(row) && !chainRows.has(idOf(scope,row.orderDigest)))
  if(index>=0){
    try{
      const row=rows[index], latest=await api('status',{...body,requestId:row.requestId})
      if(!valid(latest) || latest.requestId!==row.requestId || !same(latest.orderDigest,row.orderDigest))throw Error('Invalid order status.')
      rows[index]=latest
    }catch{signal?.throwIfAborted();notices.add('Some order statuses show the agent’s last observation.')}
  }
  if(rows.some((row,i)=>i!==index && !finished(row) && !chainRows.has(idOf(scope,row.orderDigest))))
    notices.add('Some order statuses show the agent’s last observation.')

  return Promise.all(rows.map(async raw=>{
    const id=idOf(scope,raw.orderDigest),chain=chainRows.get(id)
    let settlement=raw.settlement
    if(!chain && ['included','cancelled','reverted'].includes(settlement?.state)){
      // A cached observation may predate a reorg. Recheck its canonical transaction before using it.
      try{
        const receipt=await read.getTransactionReceipt(settlement.txHash)
        if(!receipt || !same(receipt.to,scope.market) || !same(receipt.blockHash,settlement.blockHash) ||
            receipt.status!==(settlement.state==='reverted'?0:1))settlement=null
        else if(settlement.state==='included'){
          const abi=scope.marketId?hub:legacy
          const event=receipt.logs.filter(log=>same(log.address,scope.market)).map(log=>abi.parseLog(log)).find(event=>{
            const e=event?.args
            return event?.name==='PrivateOrder' && e.stock===scope.marketId && same(e.digest,raw.orderDigest) &&
              same(e.batchId,raw.batchId) && same(e.owner,raw.owner) && same(e.agent,raw.agent) && e.buy===(raw.side==='buy') &&
              e.lots===BigInt(raw.lots) && e.filled<=e.lots
          })
          if(!event)settlement=null
          else{
            const {filled,lots,price}=event.args
            settlement={...settlement,blockNumber:receipt.blockNumber,filled:String(filled),price:String(price),
              outcome:filled===0n?'unfilled':filled===lots?'filled':'partially-filled'}
          }
        }
      }catch{signal?.throwIfAborted();settlement=null;notices.add('Some settlement receipts could not be verified.')}
    }
    const row={id,stock:scope.stock,side:raw.side,owner:raw.owner,lots:raw.lots,limitPriceMicros:raw.limitPriceMicros,
      orderDigest:raw.orderDigest,batchId:raw.batchId,requestId:raw.requestId,status:orderState({...raw,settlement})}
    if(raw.reason && raw.reason!=='OK')row.reason=raw.reason
    if(hash(raw.txHash))row.resultHash=raw.txHash
    if(settlement && ['included','cancelled','reverted'].includes(settlement.state) && hash(settlement.txHash)){
      if(settlement.state==='included')row.settlementHash=settlement.txHash
      else row.resultHash=settlement.txHash
      if(settlement.blockNumber!=null)row.block=Number(BigInt(settlement.blockNumber))
      if(settlement.state==='included' && uint(settlement.filled) && uint(settlement.price)){
        row.filled=settlement.filled
        if(BigInt(settlement.filled)>0n)row.fillPriceMicros=settlement.price
      }
    }
    if(Number.isSafeInteger(raw.admittedAt) && raw.admittedAt>0)row.timestamp=Math.floor(raw.admittedAt/1000)
    return chain?{...row,...chain,limitPriceMicros:row.limitPriceMicros}:row
  }))
}

async function readVenue({read,head,wallet,scopes,sessions,api,notices,signal}){
  const {market,marketId,runtimeHash}=scopes[0], native=scopes[0].referenceType==='hypercore-spot-v1', abi=native?elysiumHub:marketId?stockHub:singleVenue
  const iface=native?new Interface(elysiumHub.market):marketId?hub:legacy, venue=new Contract(market,iface,read), tag=head.number
  if(scopes.some(scope=>scope.runtimeHash!==runtimeHash) || keccak256(await read.getCode(market,tag))!==runtimeHash)throw Error('Venue code changed.')
  await Promise.all(scopes.map(async scope=>{
    scope.owners=new Set([wallet])
    scope.session=sessions.find(session=>matches(session,scope) && /^0x[0-9a-f]{40}$/i.test(session.agent) && /^0x[0-9a-f]{40}$/i.test(session.owner))
    const candidates=new Set(scope.saved)
    if(scope.session)candidates.add(getAddress(scope.session.owner))
    candidates.delete(wallet)
    await Promise.all([...candidates].map(async address=>{
      try{
        await verifyRiskAccount({address,wallet,read,abi,release:scope,venue,blockTag:tag})
        scope.owners.add(getAddress(address))
      }catch{
        signal?.throwIfAborted()
        if(scope.saved.includes(address))notices.add('A saved trading account could not be verified.')
      }
    }))
  }))
  const owners=[...new Set(scopes.flatMap(scope=>[...scope.owners]))]
  const topicOwners=owners.map(address=>'0x'+address.slice(2).toLowerCase().padStart(64,'0'))
  const scan=fromBlock=>read.getLogs({address:market,topics:[iface.getEvent('PrivateOrder').topicHash,null,null,topicOwners],fromBlock,toBlock:tag})
  const first=Math.min(...scopes.map(scope=>scope.block ?? 0)), recent=Math.max(first,tag-9999)
  const chainRows=new Map()
  let logs=[]
  try{logs=await scan(first)}
  catch{
    signal?.throwIfAborted()
    if(recent>first){
      try{logs=await scan(recent);notices.add('The RPC returned only the latest 10,000 blocks for some markets.')}
      catch{signal?.throwIfAborted();notices.add('Some on-chain settlements could not be loaded.')}
    }else notices.add('Some on-chain settlements could not be loaded.')
  }

  const byTx=new Map()
  for(const log of logs){
    if(log.removed || !same(log.address,market) || !hash(log.transactionHash))continue
    const event=iface.parseLog(log)
    if(event?.name!=='PrivateOrder')continue
    const e=event.args,scope=scopes.find(s=>s.marketId===e.stock)
    if(!scope || !scope.owners.has(e.owner) || e.lots===0n || e.filled>e.lots || log.blockNumber<(scope.block??0))continue
    const id=idOf(scope,e.digest),row={id,stock:scope.stock,side:e.buy?'buy':'sell',lots:String(e.lots),owner:e.owner,
      status:e.filled===0n?'Unfilled':e.filled===e.lots?'Filled':'Partially filled',filled:String(e.filled),
      limitPriceMicros:null,settlementHash:log.transactionHash,block:log.blockNumber,batchId:e.batchId,orderDigest:e.digest}
    if(e.filled>0n)row.fillPriceMicros=String(e.price)
    if(!byTx.has(log.transactionHash))byTx.set(log.transactionHash,[])
    byTx.get(log.transactionHash).push({scope,row,blockHash:log.blockHash})
  }
  const headers=new Map()
  await Promise.all([...byTx].map(async ([txHash,entries])=>{
    const {block}=entries[0].row
    if(!headers.has(block))headers.set(block,read.getBlock(block).catch(()=>null))
    const [header,tx]=await Promise.all([headers.get(block),read.getTransaction(txHash).catch(()=>null)])
    signal?.throwIfAborted()
    if(!header || header.hash!==entries[0].blockHash){notices.add('Some settlement blocks could not be verified.');return}
    // Batch calldata includes the signed limit. Relayed contract calls can expose only the fill log.
    let decoded
    if(tx && same(tx.to,market) && tx.blockHash===header.hash){
      try{decoded=iface.parseTransaction({data:tx.data})}catch{}
    }
    for(const {scope,row} of entries){
      row.timestamp=header.timestamp
      if(decoded && ['executeBatch','executeAuthorizedBatch'].includes(decoded.name) && decoded.args.id===row.batchId &&
          decoded.args.stock===scope.marketId){
        const order=decoded.args.getValue('entries').find(signed=>TypedDataEncoder.hash(venueDomain(scope),orderTypes,signed.order.toObject())===row.orderDigest)
        if(order)row.limitPriceMicros=String(order.order.limitPrice)
      }
      chainRows.set(row.id,row)
    }
  }))
  if(api){
    await Promise.all(scopes.filter(scope=>scope.session && scope.owners.has(getAddress(scope.session.owner))).map(async scope=>{
      const orders=await bridgeOrders(api,scope,scope.session,chainRows,notices,read,signal)
      for(const row of orders)chainRows.set(row.id,row)
    }))
  }
  return [...chainRows.values()]
}

export async function readPersonalHistory({wallet,chainId,markets,signal,provider}){
  signal?.throwIfAborted()
  if(!urls.has(chainId))throw Error('Unsupported order history network.')
  wallet=getAddress(wallet)
  const scopes=[...(markets instanceof Map?markets:Object.entries(markets))].map(([stock,release])=>{
    const scope={...release,chainId,stock,market:getAddress(release.market)}
    if(scope.marketId)scope.marketId=getAddress(scope.marketId)
    let storage
    try{storage=localStorage}catch{}
    scope.saved=saved(storage,savedAccountKey(chainId,release,wallet))
    return scope
  })
  if(!scopes.length)return {orders:[],notice:'No private markets are available on this network.'}
  if(provider && ![31337,31338].includes(chainId))throw Error('Custom history transport is only available on an isolated chain.')
  const read=provider??new HistoryProvider(chainId,signal),notices=new Set()
  try{
    const keys=paired(chainId)
    const api=keys?(method,body)=>bridgeRead(method,body,keys,withDeadline(signal,10000)):null
    const [chain,head,sessions]=await Promise.all([
      read.send('eth_chainId',[]),read.getBlock('latest'),api?discoverSessions(api,scopes,notices,signal):[]
    ])
    if(Number(BigInt(chain))!==chainId || !head?.hash)throw Error('The order history network could not be verified.')
    if(!api)notices.add('Pair your agent in Trade to include private order history. On-chain history covers this wallet and trading accounts opened in this browser.')
    const groups=new Map()
    for(const scope of scopes){
      if(!groups.has(scope.market))groups.set(scope.market,[])
      groups.get(scope.market).push(scope)
    }
    const results=await Promise.allSettled([...groups.values()].map(group=>readVenue({read,head,wallet,scopes:group,sessions,api,notices,signal})))
    signal?.throwIfAborted()
    if(results.some(r=>r.status==='rejected'))notices.add('Some markets could not be verified or read.')
    const orders=results.flatMap(r=>r.status==='fulfilled'?r.value:[])
    orders.sort((a,b)=>(b.timestamp??0)-(a.timestamp??0) || (b.block??0)-(a.block??0))
    return {orders,notice:[...notices].join(' ')}
  }finally{if(!provider)read.destroy()}
}
