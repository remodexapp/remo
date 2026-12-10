import test from 'node:test'
import assert from 'node:assert/strict'
import {Interface} from '../app/vendor/ethers-6.17.0.js'
import {matchesMarketActivity,refreshMarketActivity} from '../app/market-activity-core.js'

const hash = value=>'0x'+value.toString(16).padStart(64,'0')
const address = value=>'0x'+value.toString(16).padStart(40,'0')
const hex = value=>'0x'+value.toString(16)
const time = 1800000000
const legacy = new Interface(['event PrivateBatch(bytes32 indexed batchId,uint64 price,uint64 matchedLots,uint16 orders)'])
const hub = new Interface(['event PrivateBatch(address stock,bytes32 indexed batchId,uint64 price,uint64 matchedLots,uint16 orders)'])
const release = {block:3,runtimeHash:hash(40),tx:hash(41)}
const manifest = {chainId:99901,markets:{ONE:{...release,market:address(1)},TWO:{...release,market:address(2),marketId:address(3)},
  THREE:{...release,market:address(2),marketId:address(4)}}}
function batch(at,index,price,lots,stock=null) {
  const abi = stock===null ? legacy : hub
  const args = [hash(index),price,lots,4]
  if (stock!==null) args.unshift(stock)
  return {blockHash:hash(at),blockNumber:hex(at),logIndex:hex(index),address:address(stock===null ? 1 : 2),transactionHash:hash(index+7),
    ...abi.encodeEventLog(abi.getEvent('PrivateBatch'),args)}
}
function fixture() {
  const times = {3:time-90000,4:time-86400,5:time-86399,6:time-3,7:time,8:time+2}
  const prices = [batch(3,0,120,12),batch(4,1,10,3,address(3)),batch(5,0,9007199254740993n,5,address(3)),
    batch(6,1,501,4,address(3)),batch(6,0,502,3,address(3)),batch(6,1,501,4,address(3)),
    batch(6,2,600,0,address(4)),batch(7,1,17,2,address(9))]
  let height = 7
  const filters = []
  const rpc = async (method,params)=>{
    if (method==='eth_chainId') return '0x1863d'
    if (method==='eth_getBlockByNumber') {
      const n = ['finalized','latest'].includes(params[0]) ? height : Number(params[0])
      return {number:hex(n),timestamp:hex(times[n]),hash:hash(n)}
    }
    assert.equal(method,'eth_getLogs')
    const filter=params[0]
    filters.push(filter)
    return prices.filter(l=>[filter.address].flat().includes(l.address) && [filter.topics[0]].flat().includes(l.topics[0]) &&
      Number(l.blockNumber)>=Number(filter.fromBlock) && Number(l.blockNumber)<=Number(filter.toBlock)).reverse()
  }
  return {rpc,filters,advance:()=>height++,prices}
}

test('full release scan counts matched batches once, decodes the hub stock and keeps historical last prices',async()=>{
  const f = fixture()
  const s = await refreshMarketActivity({manifest,rpc:f.rpc})
  assert.equal(s.markets.ONE.lastPriceMicros,'120')
  assert.equal(s.markets.ONE.trades24h,0)
  assert.equal(s.markets.TWO.lastPriceMicros,'501')
  assert.equal(s.markets.TWO.trades24h,3)
  assert.equal(s.markets.TWO.volume24hMicros,String(9007199254740993n*5n+501n*4n+502n*3n))
  assert.equal(s.markets.THREE.lastBatch,null)
  assert.equal(f.filters.length,2)
  assert.ok(matchesMarketActivity(s,manifest))
  const corrupt = structuredClone(s)
  corrupt.markets.TWO.trades24h++
  assert.ok(!matchesMarketActivity(corrupt,manifest))
  f.advance()
  f.filters.length = 0
  const newer = await refreshMarketActivity({manifest,rpc:f.rpc,previous:s})
  assert.equal(f.filters.length,1)
  assert.equal(f.filters[0].fromBlock,'0x8')
  assert.equal(newer.markets.TWO.trades24h,2)
  assert.equal(newer.markets.TWO.volume24hMicros,'3510')
  assert.equal(s.markets.TWO.trades24h,3)
})

test('changed or orphaned checkpoint is rebuilt and incomplete reads never publish zeros',async()=>{
  const f = fixture()
  const s = await refreshMarketActivity({manifest,rpc:f.rpc})
  s.blockHash = hash(9999)
  f.filters.length = 0
  const repaired = await refreshMarketActivity({manifest,rpc:f.rpc,previous:s})
  assert.equal(repaired.blockHash,hash(7))
  assert.ok(f.filters.every(filter=>filter.fromBlock==='0x3'))
  const changed = structuredClone(manifest)
  changed.markets.ONE.tx = hash(1234)
  assert.ok(!matchesMarketActivity(s,changed))
  f.prices[1].blockHash=hash(999)
  await assert.rejects(refreshMarketActivity({manifest,rpc:f.rpc}),/header changed/)
  await assert.rejects(refreshMarketActivity({manifest,rpc:(method,params)=>{
    if(method==='eth_getLogs') throw Error('RPC unavailable')
    return f.rpc(method,params)
  }}),/RPC unavailable/)
})

test('rejects impossible checkpoint dates and heights even for empty venues',async()=>{
  const f = fixture()
  f.prices.length = 0
  const valid = await refreshMarketActivity({manifest,rpc:f.rpc})
  assert.ok(matchesMarketActivity(valid,manifest))
  for (const asOf of [-1,0]) assert.equal(matchesMarketActivity({...valid,asOf},manifest),false)
  assert.equal(matchesMarketActivity({...valid,blockNumber:2},manifest),false)
})

test('a capped single-block RPC result cannot prove complete coverage',async()=>{
  const f = fixture()
  const previous = await refreshMarketActivity({manifest,rpc:f.rpc})
  f.advance()
  await assert.rejects(refreshMarketActivity({manifest,previous,rpc:(method,params)=>{
    if (method==='eth_getLogs') {
      assert.equal(params[0].fromBlock,'0x8')
      assert.equal(params[0].toBlock,'0x8')
      return Array(10000).fill(f.prices[0])
    }
    return f.rpc(method,params)
  }}),/Result limit exceeded/)
})
