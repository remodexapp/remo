import {Interface, getAddress, toBeHex, zeroPadValue} from './vendor/ethers-6.17.0.js'
import {getPairConfig, rpcUrl} from './network.js'
import {chainId as targetChainId, deploymentReady} from './chain-config.js'

const address = /^0x[0-9a-f]{40}$/i
const hash = /^0x[0-9a-f]{64}$/i
const quantity = /^0x(?:0|[1-9a-f][0-9a-f]*)$/i
const windowSize = 10000
const scope = 'Legacy history covers submissions and fills in the latest 10,000 blocks.'
const endpoints = new Map([[99901,rpcUrl],[31337,'http://127.0.0.1:19545'],[31338,'http://127.0.0.1:19550']])
const invalid = () => Error('Invalid legacy market response.')
const word = value => zeroPadValue(toBeHex(value),32)

async function json(path, signal) {
  const response = await fetch(new URL(path,import.meta.url),{cache:'no-store',signal})
  if (!response.ok) throw invalid()
  return response.json()
}

async function release(stock, chainId, signal) {
  if (chainId === 31337) return {config:await json('./local/deployment.json',signal)}
  const fork = chainId === 31338
  const pair = fork ? await json('./local/fork/pair.json',signal) : await getPairConfig(stock)
  if (pair.chainId !== chainId) throw invalid()
  if (pair.deployment === null) return null
  if (!address.test(pair.deployment)) throw invalid()
  const directory = fork ? './local/fork/releases/' : './releases/'
  const config = await json(directory + pair.deployment.toLowerCase() + '.json',signal)
  if (getAddress(config.market) !== getAddress(pair.deployment) ||
      getAddress(config.base) !== getAddress(pair.stock) || getAddress(config.quote) !== getAddress(pair.cash)) throw invalid()
  return {config,pair}
}

async function rpc(url, calls, signal, optionalResults = false) {
  const requests = calls.map(([method,params],id) => ({jsonrpc:'2.0',id,method,params}))
  const response = await fetch(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(requests),signal})
  if (!response.ok) throw invalid()
  const replies = await response.json()
  if (!Array.isArray(replies) || replies.length !== calls.length) throw invalid()
  const byId = new Map(replies.map(reply => [reply.id,reply]))
  return requests.map(({id}) => {
    const reply = byId.get(id)
    if (reply?.jsonrpc !== '2.0' || reply.error || !Object.hasOwn(reply,'result')) {
      if (optionalResults) return null
      throw invalid()
    }
    return reply.result
  })
}

function blockTime(value) {
  const seconds = Number(value)
  if (quantity.test(value) && Number.isSafeInteger(seconds) && seconds > 0 && seconds <= 8640000000000) return seconds
}

async function addBlockTimes(orders, head, read) {
  const headers = new Map([[Number(head.number),head]])
  const blocks = [...new Set(orders.filter(row => !row.timestamp && !headers.has(row.block)).map(row => row.block))]
  for (let offset = 0; offset < blocks.length; offset += 32) {
    const chunk = blocks.slice(offset,offset+32)
    try {
      const replies = await read(chunk.map(block => ['eth_getBlockByNumber',['0x'+block.toString(16),false]]),true)
      replies.forEach((header,i) => {
        if (hash.test(header?.hash) && quantity.test(header.number) && Number(header.number) === chunk[i]) headers.set(chunk[i],header)
      })
    } catch { break }
  }
  for (const row of orders) {
    const header = headers.get(row.block)
    if (!row.timestamp && header && (!row.blockHash || header.hash.toLowerCase() === row.blockHash))
      row.timestamp = blockTime(header.timestamp)
  }
}

async function marketHistory(stock, deployment, {wallet,chainId,head,read}) {
  if (!deployment) return {orders:[]}
  const {config,pair} = deployment
  const height = Number(head.number)
  if (config.chainId !== chainId || !Number.isSafeInteger(config.block) || config.block < 0 || config.block > height ||
      !address.test(config.market) || !/^0x(?:[0-9a-f]{2})+$/i.test(config.runtime)) throw invalid()
  const market = getAddress(config.market)
  const abi = new Interface(config.abi)
  const assets = [['base',config.base],['quote',config.quote]]
  if (pair) assets.push(['baseUsdFeed',pair.stockUsd],['quoteUsdFeed',pair.cashUsd])
  const [runtime,...values] = await read([
    ['eth_getCode',[market,head.number]],
    ...assets.map(([method]) => ['eth_call',[{to:market,data:abi.encodeFunctionData(method)},head.number]])
  ])
  if (runtime !== config.runtime || assets.some(([method,expected],i) =>
    abi.decodeFunctionResult(method,values[i])[0] !== getAddress(expected))) throw invalid()

  const start = Math.max(config.block,height - windowSize + 1)
  const filter = topics => ['eth_getLogs',[{address:market,fromBlock:'0x'+start.toString(16),toBlock:head.number,topics}]]
  const topic = name => abi.getEvent(name).topicHash
  const logEvents = logs => {
    if (!Array.isArray(logs)) throw invalid()
    return logs.filter(log => !log.removed).map(log => {
      const block = Number(log.blockNumber)
      if (!quantity.test(log.blockNumber) || !Number.isSafeInteger(block) || block < start || block > height ||
          getAddress(log.address) !== market || !hash.test(log.transactionHash)) throw invalid()
      const {args,name} = abi.parseLog(log)
      return {args,name,block,tx:log.transactionHash,blockHash:log.blockHash?.toLowerCase(),timestamp:blockTime(log.blockTimestamp)}
    })
  }
  const ownerTopic = zeroPadValue(wallet,32)
  const [owned] = await read([filter([[topic('OrderSubmitted'),topic('OrderFilled')],null,null,ownerTopic])])
  const submissions = new Map(), fills = new Map()
  for (const event of logEvents(owned)) {
    if (event.args.owner !== wallet) continue
    const key = event.args.epochId + '/' + event.args.id
    if (event.name === 'OrderSubmitted') submissions.set(key,event)
    if (event.name === 'OrderFilled' && event.args.lots > 0n) fills.set(key,event)
  }

  // Voids identify the order, and clears identify only the epoch. Restrict both
  // follow-up queries to identifiers taken from this wallet's own submissions.
  const outstanding = [...submissions].filter(([key]) => !fills.has(key)).map(([,event]) => event.args)
  const voids = new Map(), clears = new Map()
  let partial = false
  const completed = new Set()
  for (let offset = 0; offset < outstanding.length; offset += 64) {
    const chunk = outstanding.slice(offset,offset+64)
    const epochs = [...new Set(chunk.map(args => word(args.epochId)))]
    try {
      const [voided,cleared] = await read([
        filter([topic('OrderVoided'),epochs,chunk.map(args => word(args.id))]),
        filter([topic('BatchCleared'),epochs])
      ])
      for (const event of logEvents(voided)) if (event.name === 'OrderVoided') voids.set(event.args.epochId+'/'+event.args.id,event)
      for (const event of logEvents(cleared)) if (event.name === 'BatchCleared') clears.set(event.args.epochId,event)
      for (const args of chunk) completed.add(args.epochId+'/'+args.id)
    } catch { partial = true }
  }

  const orders = []
  for (const key of new Set([...submissions.keys(),...fills.keys()])) {
    const order = submissions.get(key), fill = fills.get(key)
    const {args} = order || fill
    if (fill && order && (fill.args.buy !== args.buy || fill.args.lots > args.lots || fill.block < order.block)) throw invalid()
    const cancelled = voids.get(key), cleared = clears.get(args.epochId)
    let status = 'Outcome unavailable'
    if (fill) status = !order ? 'Fill confirmed' : fill.args.lots === args.lots ? 'Filled' : 'Partially filled'
    else if (cancelled) status = 'Cancelled'
    else if (completed.has(key)) status = cleared ? 'Unfilled' : 'Open'
    const result = fill || cancelled || (status === 'Unfilled' ? cleared : null)
    if (result && order && result.block < order.block) throw invalid()
    const {block,blockHash,timestamp} = result || order
    orders.push({source:'legacy',id:String(args.id),batchId:String(args.epochId),owner:wallet,market,stock,
      quote:chainId === 31337 ? 'CASH' : 'USDC',side:args.buy ? 'buy' : 'sell',lots:order?.args.lots ?? null,
      limitPriceMicros:order?.args.limitPrice ?? null,status,txHash:order?.tx,block,blockHash,timestamp,
      filled:fill?.args.lots,fillPriceMicros:fill?.args.price,settlementHash:fill?.tx,
      resultHash:cancelled?.tx || (status === 'Unfilled' ? cleared.tx : undefined)})
  }
  return {orders,partial}
}

export async function readLegacyHistory({wallet,chainId,signal}) {
  if (!wallet) return {orders:[]}
  wallet = getAddress(wallet)
  chainId = Number(chainId)
  if (chainId === targetChainId && !deploymentReady)
    return {orders:[],notice:'No Elysium legacy market has been deployed.'}
  if (!endpoints.has(chainId) || (chainId !== 99901 && !['localhost','127.0.0.1','[::1]'].includes(globalThis.location?.hostname)))
    return {orders:[],notice:'Legacy history is unavailable on this network.'}
  signal = signal ? AbortSignal.any([signal,AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000)
  const read = (calls,optionalResults) => rpc(endpoints.get(chainId),calls,signal,optionalResults)
  const symbols = chainId === 99901 ? ['NVDA','AAPL'] : chainId === 31338 ? ['NVDA'] : ['EQUITY']
  const snapshot = read([['eth_chainId',[]],['eth_getBlockByNumber',['latest',false]]]).then(([network,head]) => {
    if (Number(network) !== chainId || !hash.test(head?.hash) || !quantity.test(head.number) || !Number.isSafeInteger(Number(head.number))) throw invalid()
    return head
  })
  const results = await Promise.allSettled(symbols.map(async stock => {
    const [head,deployment] = await Promise.all([snapshot,release(stock,chainId,signal)])
    return marketHistory(stock,deployment,{wallet,chainId,head,read})
  }))
  signal.throwIfAborted()
  const orders = results.flatMap(result => result.status === 'fulfilled' ? result.value.orders : [])
  if (orders.length) {
    const head = await snapshot
    const [canonical] = await read([['eth_getBlockByNumber',[head.number,false]]])
    if (canonical?.hash !== head.hash) throw Error('The legacy snapshot changed. Refresh history.')
    await addBlockTimes(orders,canonical,read)
  }
  const partial = results.some(result => result.status === 'rejected' || result.value.partial)
  return {orders,notice:(partial ? 'Some legacy history is unavailable. ' : '') + scope}
}
