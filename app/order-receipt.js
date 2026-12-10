// Both predicates used here are monotonic: submission is permanent, and a
// submitted order can leave its book slot only by cancellation or settlement.
async function firstBlock(low,high,matches) {
  while (low<high) {
    const mid=low+Math.floor((high-low)/2)
    if (await matches(mid)) high=mid
    else low=mid+1
  }
  return low
}

export function createOrderReceiptReader({market,agent,read,deployed,cash,symbol='stock lots'}) {
  let cache, retry
  const submitted={status:'Submitted'}

  async function events(task,from,to,closed,knownOpen) {
    const query=(name,...args)=>market.queryFilter(market.filters[name](...args),from,to)
    const [fills,voids,clears,orders]=await Promise.all([
      query('OrderFilled',task.epoch,task.orderId),query('OrderVoided',task.epoch,task.orderId),
      closed ? query('BatchCleared',task.epoch) : [],
      knownOpen ? [] : query('OrderSubmitted',task.epoch,task.orderId)
    ])
    const fill=fills[0], voided=voids[0], clear=clears[0]
    if (fill) return {status:fill.args.lots===task.lots ? 'Filled' : 'Partially filled',
      fill:fill.args.lots+' '+symbol+' at '+cash(fill.args.price)+' USDC',hash:fill.transactionHash}
    if (voided) return {status:'Cancelled',hash:voided.transactionHash}
    // Absence of a fill in the settlement block alone cannot rule out a
    // cancellation in an earlier block. Cover the order's entire open period.
    if (knownOpen || orders.length) {
      if (clear) return {status:'No fill',hash:clear.transactionHash}
      if (!closed) return submitted
    }
  }

  async function bookAt(height) {
    const at={blockTag:height}
    const count=Number(await market.orderCount(at))
    return Promise.all(Array.from({length:count},(_,i)=>market.getOrder(i,at)))
  }

  async function historical(id,task,head,closed) {
    if (!closed && (await bookAt(head)).some(order=>order.id===task.orderId && order.open)) return submitted
    const start=await firstBlock(deployed,head,async height=>
      (await agent.instructions(id,{blockTag:height})).state===2n)
    const at={blockTag:start}
    if (await market.epoch(at)===task.epoch) {
      const slot=(await bookAt(start)).findIndex(order=>order.id===task.orderId && order.open)
      if (slot>=0) {
        const end=await firstBlock(start+1,head,async height=>{
          const at={blockTag:height}
          if (await market.epoch(at)>task.epoch) return true
          const order=await market.getOrder(slot,at)
          return order.id!==task.orderId || !order.open
        })
        return events(task,end,end,true,true)
      }
    }
    // An order may be submitted, voided, have its slot reused, or even
    // settle within the submission block.
    return events(task,start,start,true,true)
  }

  return async function orderReceipt(id,task,block) {
    const key=id+'/'+task.epoch+'/'+task.orderId
    const closed=(await market.epoch({blockTag:block.number}))>task.epoch
    const unavailable={status:closed ? 'Batch settled · receipt unavailable' : 'Order receipt unavailable'}
    try {
      const previous=cache
      let from=Math.max(deployed,block.number-9999), knownOpen=false
      if (previous?.key===key && previous.number<=block.number &&
          (await read.getBlock(previous.number))?.hash===previous.hash) {
        if (previous.result.hash || previous.number===block.number) return previous.result
        if (previous.number+1>=from) { from=previous.number+1; knownOpen=true }
      }
      if (retry?.key===key && retry.closed===closed && Date.now()<retry.after) return unavailable
      let result
      try { result=await events(task,from,block.number,closed,knownOpen) } catch {}
      if (!result) {
        try { result=await historical(id,task,block.number,closed) } catch {}
        // Some nodes retain indexed logs after pruning historical state.
        if (!result && from>deployed) result=await events(task,deployed,block.number,closed,false)
      }
      if (!result || (await read.getBlock(block.number))?.hash!==block.hash) throw Error('Receipt snapshot unavailable')
      cache={key,number:block.number,hash:block.hash,result}
      retry=undefined
      return result
    } catch {
      retry={key,closed,after:Date.now()+5*60000}
      return unavailable
    }
  }
}
