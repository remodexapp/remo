import manifest from './private-markets.json' with {type:'json'}
import {activePrivateMarkets} from './private-market-config.js'
import {readElysiumReference,readElysiumObservations} from './elysium-reference.js'
import {JsonRpcProvider} from './vendor/ethers-6.17.0.js'
import catalog from './private-stock-catalog.json' with {type:'json'}
import {stockLogos} from './stock-logos.js'
import {stockDecimals,underlyingSymbol} from './stock-metadata.js'

import {rpcUrl as configuredRpc, chainId as targetChainId, chainIdHex, quoteAddress} from './chain-config.js'
export const rpcUrl = configuredRpc
const nativeProvider = new JsonRpcProvider(rpcUrl,undefined,{cacheTimeout:-1})
function nativeRelease(symbol){
  const entry=activePrivateMarkets(manifest,targetChainId,catalog).get(symbol)
  return entry?.referenceType==='hypercore-spot-v1'?entry:null
}
const cashAddress = quoteAddress
const addressPattern = /^0x[0-9a-f]{40}$/i
const hashPattern = /^0x[0-9a-f]{64}$/i
const quantityPattern = /^0x(?:0|[1-9a-f][0-9a-f]*)$/i

if (catalog.chainId !== targetChainId || catalog.quote.toLowerCase() !== cashAddress.toLowerCase())
  throw Error('Invalid stock catalog.')
export const stocks = Object.entries(catalog.markets).map(([symbol,{name,base,tokenSymbol,issuer}]) => {
  if (!addressPattern.test(base)) throw Error('Invalid stock contract for ' + symbol)
  return {symbol,name,tokenSymbol,issuer,address:base,decimals:stockDecimals(symbol),underlyingSymbol:underlyingSymbol(symbol),logo:stockLogos.get(symbol)}
})

const invalidResponse = () => new Error('The network returned an incomplete or invalid response. Please try again.')

// JSON-RPC batch responses can arrive in any order.
export async function readMainnet(calls, {allowMissingRounds = false} = {}) {
  const requests = [['eth_chainId', []], ...calls].map(([method, params], id) => ({ jsonrpc: '2.0', id, method, params }))
  let replies
  try {
    const response = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(requests),
      signal: AbortSignal.timeout(12000),
    })
    if (!response.ok) throw new Error('HTTP ' + response.status)
    replies = await response.json()
  } catch (error) {
    if (error.name === 'TimeoutError') throw new Error('The request timed out. Please try again.')
    throw new Error('Could not connect to the network. Please try again.')
  }
  if (!Array.isArray(replies) || replies.length !== requests.length) throw invalidResponse()
  const byId = new Map(replies.map(reply => [reply?.id, reply]))
  const [chainId, ...results] = requests.map(({ id }) => {
    const reply = byId.get(id)
    if (reply?.error) {
      if (allowMissingRounds && id > 0 && (reply.error.code === 3 || /revert|no data/i.test(reply.error.message))) return null
      throw new Error('The network could not complete this lookup. Please try again.')
    }
    if (reply?.jsonrpc !== '2.0' || !Object.hasOwn(reply, 'result')) throw invalidResponse()
    return reply.result
  })
  if (chainId !== chainIdHex) throw new Error('The RPC endpoint is connected to the wrong network.')
  return results
}

function decimalBlock(value) {
  if (typeof value !== 'string' || !quantityPattern.test(value)) throw invalidResponse()
  return BigInt(value).toString()
}

function formatUnits(word, decimals) {
  if (typeof word !== 'string' || !hashPattern.test(word)) throw invalidResponse()
  const digits = BigInt(word).toString().padStart(decimals + 1, '0')
  const whole = digits.slice(0, -decimals)
  const fraction = digits.slice(-decimals).replace(/0+$/, '')
  return fraction ? whole + '.' + fraction : whole
}

export async function readBlock() {
  const [block] = await readMainnet([['eth_blockNumber', []]])
  return decimalBlock(block)
}

const pairFiles = new Map(Object.keys(catalog.markets).map(symbol => [symbol, 'elysium-' + symbol.toLowerCase() + '.json']))
const pairConfigs = new Map()
export async function getPairConfig(symbol = 'NVDA') {
  if (!pairFiles.has(symbol)) throw Error('Unknown stock market.')
  if (!pairConfigs.has(symbol)) pairConfigs.set(symbol,fetch(new URL(pairFiles.get(symbol),import.meta.url),{cache:'no-store'}).then(async response => {
    if (!response.ok) throw invalidResponse()
    const pair = await response.json()
    if (pair.chainId !== targetChainId || pair.stock?.toLowerCase() !== stocks.find(stock => stock.symbol === symbol).address.toLowerCase() ||
        pair.cash?.toLowerCase() !== cashAddress.toLowerCase() || (pair.deployment && (!addressPattern.test(pair.stockUsd) || !addressPattern.test(pair.cashUsd))) ||
        !Number.isSafeInteger(pair.stockHeartbeat) || !Number.isSafeInteger(pair.cashHeartbeat) ||
        pair.stockHeartbeat <= 0 || pair.cashHeartbeat <= 0) throw invalidResponse()
    return pair
  }).catch(error => { pairConfigs.delete(symbol); throw error }))
  return pairConfigs.get(symbol)
}

export function feedRound(data, precision, blockTime, maxAge) {
  if (!/^0x[0-9a-f]{320}$/i.test(data) || !hashPattern.test(precision)) throw invalidResponse()
  const [round,raw,start,updated,answered] = data.slice(2).match(/.{64}/g).map(word => BigInt('0x' + word))
  const answer = BigInt.asIntN(256, raw), decimals = BigInt(precision)
  if (round === 0n || answered < round || answer <= 0n || decimals > 18n || start === 0n ||
      updated < start || updated > blockTime) throw invalidResponse()
  return {round, wad: answer * 10n ** (18n - decimals), updated:Number(updated), expires:Number(updated) + maxAge}
}

async function fetchMarketSnapshot(symbol) {
  if (!Object.hasOwn(catalog.markets, symbol)) throw Error('Unknown stock market.')
  const asset = catalog.markets[symbol]
  if (!addressPattern.test(asset.baseFeed)) throw Error('Elysium settlement feeds are not configured. This asset is view only.')
  if (!Number.isSafeInteger(asset.heartbeat) || asset.heartbeat <= 0) throw invalidResponse()
  const [pair, [head]] = await Promise.all([getPairConfig(symbol), readMainnet([['eth_getBlockByNumber',['latest',false]]])])
  if (pair.cashUsd.toLowerCase() !== catalog.cashFeed.toLowerCase()) throw invalidResponse()
  if (!head || !quantityPattern.test(head.number) || !quantityPattern.test(head.timestamp)) throw invalidResponse()
  const call = (to,data) => ['eth_call',[{to,data},head.number]]
  const [stockRound,cashRound,stockDecimals,cashDecimals,...flags] = await readMainnet([
    call(asset.baseFeed,'0xfeaf968c'),call(pair.cashUsd,'0xfeaf968c'),call(asset.baseFeed,'0x313ce567'),
    call(pair.cashUsd,'0x313ce567'),call(asset.base,'0x7706ba52'),call(asset.base,'0x5c975abb'),call(pair.cash,'0x5c975abb')
  ])
  const block = decimalBlock(head.number)
  if (flags.some(flag => !hashPattern.test(flag) || BigInt(flag) > 1n)) throw invalidResponse()
  return {asset, head, block, time:BigInt(head.timestamp), paused:flags.some(flag => BigInt(flag) === 1n),
    stockRound, stockDecimals, cashRound, cashDecimals, cashHeartbeat:pair.cashHeartbeat}
}

// A drawer's quote and history share the same pinned block and oracle response.
const pendingSnapshots = new Map()
function marketSnapshot(symbol) {
  if (!pendingSnapshots.has(symbol)) {
    pendingSnapshots.set(symbol, fetchMarketSnapshot(symbol).finally(() => pendingSnapshots.delete(symbol)))
  }
  return pendingSnapshots.get(symbol)
}

export async function readMarketReference(symbol = 'NVDA') {
  const release=nativeRelease(symbol)
  if(release){
    const ref=await readElysiumReference({provider:nativeProvider,release,chainId:targetChainId})
    return {block:String(ref.block),price:ref.priceMicros===undefined?undefined:String(Number(ref.priceMicros)/1e6),
      updated:ref.observedAt,expires:ref.expires,status:ref.status,source:ref.source}
  }
  const {asset, block, time, paused, stockRound, stockDecimals, cashRound, cashDecimals, cashHeartbeat} = await marketSnapshot(symbol)
  if (paused) return {block,status:'Paused'}
  const stock = feedRound(stockRound,stockDecimals,time,asset.heartbeat)
  const cash = feedRound(cashRound,cashDecimals,time,cashHeartbeat)
  const expires = Math.min(stock.expires,cash.expires)
  if (Number(time) > expires || Date.now()/1000 > expires) return {block,status:'Stale'}
  const micros = stock.wad * 1_000_000n / cash.wad
  return {block, price:formatUnits('0x' + micros.toString(16).padStart(64,'0'),6),
    updated:Math.min(stock.updated,cash.updated), expires}
}

export async function readStockObservations(symbol) {
  const release=nativeRelease(symbol)
  if(release){
    return readElysiumObservations({provider:nativeProvider,release,chainId:targetChainId})
  }
  const {asset, head, time, stockRound, stockDecimals} = await marketSnapshot(symbol)
  const latest = feedRound(stockRound, stockDecimals, time, asset.heartbeat)
  // Proxy round IDs encode the phase above the low 64 bits. Earlier phases can use different precision.
  const currentIndex = latest.round & ((1n << 64n) - 1n)
  const prior = []
  for (let offset = 1n; offset < currentIndex && offset < 10n; offset++) prior.unshift(latest.round - offset)
  const history = prior.length ? await readMainnet(prior.map(id => ['eth_call', [
    {to:asset.baseFeed, data:'0x9a6fc8f5' + id.toString(16).padStart(64,'0')}, head.number
  ]]), {allowMissingRounds:true}) : []
  const points = []
  for (const [index, data] of [...history, stockRound].entries()) {
    if (!data || data === '0x') continue
    const round = feedRound(data, stockDecimals, time, asset.heartbeat)
    if (round.round !== (prior[index] ?? latest.round)) throw invalidResponse()
    const price = formatUnits('0x' + round.wad.toString(16).padStart(64,'0'), 18)
    const point = {updated:round.updated, price}
    if (points.length && point.updated < points.at(-1).updated) throw invalidResponse()
    if (points.length && point.updated === points.at(-1).updated) points.pop()
    points.push(point)
  }
  return points
}

export async function readBalances(address) {
  if (typeof address !== 'string' || !addressPattern.test(address)) throw new Error('Enter a 42-character wallet address beginning with 0x.')
  const [blockTag] = await readMainnet([['eth_blockNumber', []]])
  const block = decimalBlock(blockTag)
  const data = '0x70a08231' + address.slice(2).toLowerCase().padStart(64, '0')
  const contracts = [cashAddress, ...stocks.map(stock => stock.address)]
  // Keep RPC batches at the size previously used by the six-stock portfolio.
  const batches = []
  for (let offset=0; offset<contracts.length; offset+=7) {
    batches.push(readMainnet(contracts.slice(offset,offset+7).map(to => ['eth_call', [{to,data},blockTag]])))
  }
  const [cash,...holdings] = (await Promise.all(batches)).flat()
  return {
    block,
    usdc: formatUnits(cash, 6),
    balances: Object.fromEntries(stocks.map(({ symbol,decimals }, index) => [symbol, formatUnits(holdings[index], decimals)])),
  }
}

export async function readReceipt(hash) {
  if (typeof hash !== 'string' || !hashPattern.test(hash)) throw new Error('Enter a transaction hash with 64 hexadecimal digits after 0x.')
  const [receipt] = await readMainnet([['eth_getTransactionReceipt', [hash]]])
  if (receipt === null) return null
  if (typeof receipt?.transactionHash !== 'string' || receipt.transactionHash.toLowerCase() !== hash.toLowerCase()
    || !hashPattern.test(receipt.blockHash) || !addressPattern.test(receipt.from)
    || (receipt.to !== null && !addressPattern.test(receipt.to)) || !['0x0', '0x1'].includes(receipt.status)) throw invalidResponse()
  if (receipt.contractAddress != null && !addressPattern.test(receipt.contractAddress)) throw invalidResponse()
  const block = decimalBlock(receipt.blockNumber)
  const gasUsed = decimalBlock(receipt.gasUsed)
  const feeWei = receipt.effectiveGasPrice == null ? null : String(BigInt(gasUsed) * BigInt(decimalBlock(receipt.effectiveGasPrice)))
  const [header] = await readMainnet([['eth_getBlockByHash', [receipt.blockHash, false]]]).catch(() => [null])
  let blockTime = null
  if (header?.hash?.toLowerCase() === receipt.blockHash.toLowerCase() && header.number === receipt.blockNumber && quantityPattern.test(header.timestamp)) {
    const seconds = Number(BigInt(header.timestamp))
    if (Number.isSafeInteger(seconds) && seconds <= 8640000000000) blockTime = seconds
  }
  return {
    hash: receipt.transactionHash, block, blockTime, success: receipt.status === '0x1',
    from: receipt.from, to: receipt.to, contractAddress: receipt.contractAddress, gasUsed, feeWei
  }
}
