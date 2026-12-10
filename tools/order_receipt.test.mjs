import test from 'node:test'
import assert from 'node:assert/strict'
import {createOrderReceiptReader} from '../app/order-receipt.js'

const HEAD=2_000_000, START=1_111
const task={epoch:4n,orderId:9n,lots:3n}

function chain({symbol='NVDA',start=START,clear=30_000,voided,filled=0n,pruned=false,wide=false,reused=false}={}) {
  const state={fork:0,filled}
  const stats={queries:0,states:0}
  const block=n=>({number:n,hash:state.fork+'/'+n})
  function check(n) {
    stats.states++
    if (pruned && n<HEAD) throw Error('Historical state is pruned')
  }
  const market={
    filters:Object.fromEntries(['OrderSubmitted','OrderFilled','OrderVoided','BatchCleared'].map(name=>[name,(...args)=>({name,args})])),
    epoch:async({blockTag:n})=>{ check(n); return n>=clear ? 5n : 4n },
    orderCount:async({blockTag:n})=>{ check(n); return n>=start && n<clear ? 2n : 0n },
    getOrder:async(slot,{blockTag:n})=>{
      check(n)
      assert.ok(n>=start && n<clear)
      if (slot===0) return {id:7n,open:true}
      if (n>=voided) return {id:reused ? 10n : 9n,open:reused}
      return {id:9n,open:true}
    },
    queryFilter:async({name,args},from,to)=>{
      stats.queries++
      if (!wide && to-from>=10_000) throw Error('Log range too large')
      assert.equal(args[0],task.epoch)
      if (name!=='BatchCleared') assert.equal(args[1],task.orderId)
      const height={OrderSubmitted:start,OrderVoided:voided,BatchCleared:clear,OrderFilled:state.filled && clear}[name]
      return height && height>=from && height<=to ?
        [{transactionHash:'tx/'+name,args:{price:250_000_000n,lots:state.filled}}] : []
    }
  }
  const agent={instructions:async(id,{blockTag:n})=>{
    check(n)
    assert.equal(id,12n)
    return {state:n>=start ? 2n : 1n}
  }}
  const read={getBlock:async n=>block(n)}
  const receipt=createOrderReceiptReader({market,agent,read,deployed:100,symbol,cash:v=>String(v/1_000_000n)})
  return {state,stats,receipt:(height=HEAD)=>receipt(12n,task,block(height))}
}

for (const [name,options,status,hash] of [
  ['full fill',{filled:3n},'Filled','OrderFilled'],
  ['partial fill',{filled:1n},'Partially filled','OrderFilled'],
  ['no fill',{},'No fill','BatchCleared'],
  ['cancellation followed by slot reuse',{voided:2500,reused:true},'Cancelled','OrderVoided'],
  ['cancellation before a recent clearing block',{voided:2500,clear:HEAD-8},'Cancelled','OrderVoided'],
  ['cancellation during submission block',{voided:START,clear:Infinity,reused:true},'Cancelled','OrderVoided'],
  ['unsettled old cancellation',{voided:2500,clear:Infinity},'Cancelled','OrderVoided'],
  ['submission and settlement within one block',{clear:START},'No fill','BatchCleared']
]) {
  test('historical '+name,async()=>{
    const {receipt,stats}=chain(options)
    const result=await receipt()
    assert.equal(result.status,status)
    assert.equal(result.hash,'tx/'+hash)
    if (options.filled) assert.equal(result.fill,options.filled+' NVDA at 250 USDC')
    assert.ok(stats.states<90 && stats.queries<=8,'bounded archive lookup')
    const {queries}=stats
    assert.deepEqual(await receipt(HEAD+100),result)
    assert.equal(stats.queries,queries,'cached result reuses canonical snapshot')
  })
}

test('open snapshot proves a later unfilled settlement without searching archives again',async()=>{
  const {receipt,stats}=chain({clear:HEAD+1})
  assert.deepEqual(await receipt(),{status:'Submitted'})
  const previous=stats.states
  assert.deepEqual(await receipt(HEAD+1),{status:'No fill',hash:'tx/BatchCleared'})
  assert.equal(stats.states,previous+1)
})

test('pruned historical state can use retained logs for an old partial fill',async()=>{
  const {receipt}=chain({pruned:true,wide:true,filled:2n})
  assert.deepEqual(await receipt(),{status:'Partially filled',fill:'2 NVDA at 250 USDC',hash:'tx/OrderFilled'})
})

test('pruned history cannot turn an old cancellation into a no fill',async()=>{
  const {receipt,stats}=chain({voided:2500,clear:HEAD-10,pruned:true})
  assert.deepEqual(await receipt(),{status:'Batch settled · receipt unavailable'})
  const {queries}=stats
  await receipt(HEAD+1)
  assert.equal(stats.queries,queries,'pruned history retry is throttled')
})

test('a reorg invalidates the terminal cache',async()=>{
  const {receipt,state}=chain({filled:3n})
  assert.equal((await receipt()).status,'Filled')
  state.fork++
  state.filled=0n
  assert.equal((await receipt(HEAD+1)).status,'No fill')
})

// Issuer-specific instruments must never be labelled as the default NVIDIA market.
test('receipt preserves the selected issuer-specific market symbol',async()=>{
  const {receipt}=chain({symbol:'EQAAPL',filled:1n})
  assert.equal((await receipt()).fill,'1 EQAAPL at 250 USDC')
})
