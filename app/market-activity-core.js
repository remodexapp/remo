import {Interface} from './vendor/ethers-6.17.0.js'

const singleton = new Interface(['event PrivateBatch(bytes32 indexed batchId,uint64 price,uint64 matchedLots,uint16 orders)'])
const hub = new Interface(['event PrivateBatch(address stock,bytes32 indexed batchId,uint64 price,uint64 matchedLots,uint16 orders)'])
const topic = abi => abi.getEvent('PrivateBatch').topicHash
const hashPattern = /^0x[0-9a-f]{64}$/i
const quantity = value => '0x'+value.toString(16)
const addr = value => {
  if (!/^0x[0-9a-f]{40}$/i.test(value)) throw Error('Invalid market address')
  return value.toLowerCase()
}
function uint(value) {
  if (typeof value !== 'string' || !/^0x[0-9a-f]+$/i.test(value) || !Number.isSafeInteger(Number(value))) throw Error('Invalid chain quantity')
  return Number(value)
}
async function header(rpc, tag) {
  const raw = await rpc('eth_getBlockByNumber',[typeof tag === 'number' ? quantity(tag) : tag,false])
  if (!hashPattern.test(raw?.hash)) throw Error('Missing block header')
  const number = uint(raw.number)
  if (typeof tag === 'number' && number !== tag) throw Error('Unexpected block height')
  return {number,hash:raw.hash.toLowerCase(),time:uint(raw.timestamp)}
}
const order = (a,b) => a.blockNumber-b.blockNumber || a.logIndex-b.logIndex
const usd = batch => BigInt(batch.priceMicros)*BigInt(batch.matchedLots)
function summarize(row, asOf) {
  row.recentBatches = row.recentBatches.filter(batch=>batch.timestamp > asOf-86400)
  row.volume24hMicros = row.recentBatches.reduce((sum,batch)=>sum+usd(batch),0n).toString()
  row.trades24h = row.recentBatches.length
  row.lastPriceMicros = row.lastBatch?.priceMicros ?? null
}
function emptyRows(manifest) {
  if (![99901,31337,31338].includes(manifest?.chainId) || !Object.keys(manifest.markets).length) throw Error('Unexpected market manifest')
  return Object.fromEntries(Object.entries(manifest.markets).map(([symbol,release])=>{
    if (!Number.isSafeInteger(release.block) || release.block < 0 || !hashPattern.test(release.tx) || !hashPattern.test(release.runtimeHash))
      throw Error('Invalid release for '+symbol)
    return [symbol,{market:addr(release.market),marketId:release.marketId ? addr(release.marketId) : null,
      releaseBlock:release.block,releaseTx:release.tx.toLowerCase(),runtimeHash:release.runtimeHash.toLowerCase(),
      lastBatch:null,recentBatches:[],lastPriceMicros:null,trades24h:0,volume24hMicros:'0'}]
  }))
}
function checkedBatch(batch, row, previous) {
  if (!batch || !Number.isSafeInteger(batch.blockNumber) || batch.blockNumber < row.releaseBlock || batch.blockNumber > previous.blockNumber ||
      !Number.isSafeInteger(batch.logIndex) || batch.logIndex < 0 || !Number.isSafeInteger(batch.timestamp) || batch.timestamp <= 0 ||
      batch.timestamp > previous.asOf || !/^[1-9][0-9]*$/.test(batch.matchedLots) || !/^[0-9]+$/.test(batch.priceMicros)) throw Error('Invalid batch checkpoint')
  return batch
}
// A changed release or malformed saved checkpoint is rebuilt from the release blocks.
function restore(rows, previous, chainId) {
  if (previous?.version !== 1 || previous.chainId !== chainId || !Number.isSafeInteger(previous.blockNumber) ||
      !Number.isSafeInteger(previous.asOf) || previous.asOf<=0 || !hashPattern.test(previous.blockHash) || !previous.markets ||
      Object.keys(rows).length !== Object.keys(previous.markets).length) return false
  for (const [symbol,row] of Object.entries(rows)) {
    const saved = previous.markets[symbol]
    if (row.releaseBlock>previous.blockNumber || !saved || ['market','marketId','releaseBlock','releaseTx','runtimeHash'].some(key=>row[key]!==saved[key]) ||
        !Array.isArray(saved.recentBatches)) return false
    row.lastBatch = saved.lastBatch === null ? null : checkedBatch(saved.lastBatch,row,previous)
    row.recentBatches = saved.recentBatches.map(batch=>checkedBatch(batch,row,previous))
    const last = row.recentBatches.at(-1)
    if (row.recentBatches.some((batch,i,arr)=>batch.timestamp <= previous.asOf-86400 || (i && order(arr[i-1],batch)>=0)) ||
        (row.lastBatch && row.lastBatch.timestamp > previous.asOf-86400 ?
          !last || order(last,row.lastBatch) || last.priceMicros!==row.lastBatch.priceMicros || last.matchedLots!==row.lastBatch.matchedLots || last.timestamp!==row.lastBatch.timestamp : !!last)) return false
    summarize(row,previous.asOf)
    if (row.trades24h!==saved.trades24h || row.volume24hMicros!==saved.volume24hMicros || row.lastPriceMicros!==saved.lastPriceMicros) return false
  }
  return true
}

async function fetchLogs(rpc, filter, start, end) {
  try {
    const logs = await rpc('eth_getLogs',[{...filter,fromBlock:quantity(start),toBlock:quantity(end)}])
    if (!Array.isArray(logs)) throw Error('Missing batch logs')
    // A response at a common node result cap may be silently truncated.
    if (logs.length >= 10000) throw Error('Result limit exceeded')
    return logs
  } catch (error) {
    if (start>=end || !/block range|too many|too large|result limit|range limit|exceed|more than|limited to/i.test(error.message)) throw error
    const mid = Math.floor((start+end)/2)
    return [...await fetchLogs(rpc,filter,start,mid),...await fetchLogs(rpc,filter,mid+1,end)]
  }
}

export async function refreshMarketActivity({manifest,rpc,previous=null,blockTag='finalized'}) {
  const [chain,head] = await Promise.all([rpc('eth_chainId',[]),header(rpc,blockTag)])
  if (uint(chain)!==manifest.chainId) throw Error('Wrong chain for Folio market activity')
  let rows = emptyRows(manifest)
  if (Object.values(rows).some(row=>row.releaseBlock>head.number)) throw Error('Market release is ahead of indexed head')
  let resume = false
  if (previous && previous.blockNumber<=head.number) {
    try { resume = restore(rows,previous,manifest.chainId) } catch { resume = false }
    if (resume) {
      const anchor = previous.blockNumber===head.number ? head : await header(rpc,previous.blockNumber)
      resume = anchor.hash===previous.blockHash && anchor.time===previous.asOf
    }
  }
  if (!resume && previous) rows = emptyRows(manifest)
  if (resume && previous.blockNumber===head.number) return previous
  const venues = new Map()
  for (const row of Object.values(rows)) {
    const venue = venues.get(row.market) ?? {abi:row.marketId ? hub : singleton,stocks:new Map(),start:row.releaseBlock}
    if (venue.stocks.has(row.marketId) || venue.abi!==(row.marketId ? hub : singleton)) throw Error('Conflicting market release')
    venue.stocks.set(row.marketId,row)
    venue.start = Math.min(venue.start,row.releaseBlock)
    venues.set(row.market,venue)
  }
  let logs = []
  if (resume && head.number-previous.blockNumber<=100000) {
    logs = await fetchLogs(rpc,{address:[...venues.keys()],topics:[[topic(hub),topic(singleton)]]},previous.blockNumber+1,head.number)
  } else {
    // A single address/topic can span the whole deployment on the canonical RPC.
    // Keep concurrent requests bounded while backfilling older packaged snapshots.
    const list = [...venues]
    for (let i=0;i<list.length;i+=4) {
      const parts = await Promise.all(list.slice(i,i+4).map(([address,v])=>
        fetchLogs(rpc,{address,topics:[topic(v.abi)]},resume ? previous.blockNumber+1 : v.start,head.number)))
      logs = logs.concat(...parts)
    }
  }
  const blocks = new Map([[head.number,head]])
  const seen = new Map()
  for (const log of logs) {
    const venue = venues.get(addr(log.address))
    const blockNumber = uint(log.blockNumber), logIndex = uint(log.logIndex)
    if (!venue || log.removed || !hashPattern.test(log.blockHash) || !hashPattern.test(log.transactionHash) ||
        blockNumber>(head.number) || blockNumber<(resume ? previous.blockNumber+1 : venue.start) ||
        log.topics?.[0]!==topic(venue.abi)) throw Error('Unexpected batch log')
    const key = blockNumber+'/'+logIndex
    const identity = [log.blockHash,log.transactionHash,log.address,...log.topics,log.data].join('/').toLowerCase()
    if (seen.has(key)) {
      if (seen.get(key)!==identity) throw Error('Conflicting batch logs')
      continue
    }
    seen.set(key,identity)
    const {args} = venue.abi.parseLog(log)
    const row = venue.stocks.get(venue.abi===hub ? addr(args.stock) : null)
    if (!row || blockNumber<row.releaseBlock || !args.matchedLots) continue
    if (!blocks.has(blockNumber)) blocks.set(blockNumber,await header(rpc,blockNumber))
    const block = blocks.get(blockNumber)
    if (block.hash!==log.blockHash.toLowerCase() || block.time>head.time) throw Error('Batch header changed during read')
    const batch = {blockNumber,logIndex,timestamp:block.time,priceMicros:String(args.price),matchedLots:String(args.matchedLots)}
    if (!row.lastBatch || order(row.lastBatch,batch)<0) row.lastBatch = batch
    if (block.time>head.time-86400) row.recentBatches.push(batch)
  }
  if ((await header(rpc,head.number)).hash!==head.hash) throw Error('Indexed head changed during read')
  for (const row of Object.values(rows)) {
    row.recentBatches.sort(order)
    summarize(row,head.time)
  }
  return {version:1,chainId:manifest.chainId,blockNumber:head.number,blockHash:head.hash,asOf:head.time,markets:rows}
}

export function matchesMarketActivity(snapshot,manifest) {
  try { return restore(emptyRows(manifest),snapshot,manifest.chainId) } catch { return false }
}
