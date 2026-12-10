import {loadUsdcConversion} from './usdc-conversion.js'
import {readElysiumReference} from './elysium-reference.js'
import {JsonRpcProvider} from './vendor/ethers-6.17.0.js'
import {rpcUrl} from './chain-config.js'
const elysiumProvider = new JsonRpcProvider(rpcUrl,undefined,{cacheTimeout:-1})
import {feedRound, readMainnet} from './network.js'
import {Interface, ZeroAddress, keccak256} from './vendor/ethers-6.17.0.js'

const methods = ['baseUsdFeed', 'quoteUsdFeed', 'baseMaxAge', 'quoteMaxAge', 'referencePrice']
const referenceAbi = scoped => new Interface(methods.map((method, i) =>
  'function ' + method + '(' + (scoped ? 'address' : '') + ') view returns (' + (i < 2 ? 'address' : 'uint256') + ')'))
const singleton = referenceAbi(false)
const hub = referenceAbi(true)
const flag = (word, value) => /^0x[0-9a-f]{64}$/i.test(word) && BigInt(word) === value

function observation(round, precision, time, maxAge) {
  try { return feedRound(round, precision, time, maxAge) } catch { return null }
}

export async function readSettlementReference(release) {
  if(release.referenceType==='hypercore-spot-v1'){
    const [reference,rate]=await Promise.all([readElysiumReference({provider:elysiumProvider,release}),loadUsdcConversion()])
    return {...reference,rate}
  }
  const [head] = await readMainnet([['eth_getBlockByNumber', ['latest', false]]])
  if (!/^0x[0-9a-f]+$/i.test(head?.number) || !/^0x[0-9a-f]+$/i.test(head.timestamp))
    throw Error('Settlement block unavailable.')
  const time = BigInt(head.timestamp)
  const block = Number(head.number)
  if (!Number.isSafeInteger(block) || Number(time) > Date.now()/1000 + 300)
    throw Error('Invalid settlement block.')

  const abi = release.marketId ? hub : singleton
  const args = release.marketId ? [release.marketId] : []
  const call = (to, data) => ['eth_call', [{to, data}, head.number]]
  const marketCall = method => call(release.market, abi.encodeFunctionData(method, args))
  const config = methods.slice(0, -1)
  const [runtime, ...settings] = await readMainnet([['eth_getCode', [release.market, head.number]], ...config.map(marketCall)])
  if (keccak256(runtime) !== release.runtimeHash) throw Error('Settlement contract does not match the release.')

  const [stockFeed, cashFeed, stockAge, cashAge] = settings.map((setting, i) => abi.decodeFunctionResult(config[i], setting)[0])
  if ([stockFeed, cashFeed].includes(ZeroAddress) || [stockAge, cashAge].some(age => age <= 0n || age > 0xffffffffn))
    throw Error('Invalid settlement feed configuration.')

  const [feeds, controls] = await Promise.all([
    readMainnet([call(stockFeed, '0xfeaf968c'), call(stockFeed, '0x313ce567'),
      call(cashFeed, '0xfeaf968c'), call(cashFeed, '0x313ce567')], {allowMissingRounds:true}),
    readMainnet([call(release.base, '0x5c975abb'), call(release.quote, '0x5c975abb'),
      call(release.base, '0x7706ba52'), marketCall('referencePrice')], {allowMissingRounds:true})
  ])
  const stock = observation(feeds[0], feeds[1], time, Number(stockAge))
  const cash = observation(feeds[2], feeds[3], time, Number(cashAge))
  const [stockPaused, cashPaused, oraclePaused, quote] = controls
  const deadline = Number(time) + 60
  const now = Math.max(Date.now()/1000, Number(time))
  const rate = cash && flag(cashPaused, 0n) && Math.min(cash.expires, deadline) > now
    ? {value:Number(cash.wad)/1e18, updated:cash.updated, expires:Math.min(cash.expires, deadline)} : null
  const result = {block, stockUpdated:stock?.updated, cashUpdated:cash?.updated, rate}
  if (flag(stockPaused, 1n) || flag(cashPaused, 1n)) return {...result, status:'Trading paused by the asset issuer'}
  if (flag(oraclePaused, 1n)) return {...result, status:'Stock oracle paused by the asset issuer'}
  if (![stockPaused, cashPaused, oraclePaused].every(value => flag(value, 0n)))
    return {...result, status:'Issuer controls unavailable'}
  if (deadline <= now) return {...result, status:'Current chain block unavailable'}
  if (!stock || !cash) return {...result, status:!stock && !cash ? 'Stock and USDC oracle rounds unavailable' : !stock ? 'Stock oracle round unavailable' : 'USDC oracle round unavailable'}
  const stockExpired = stock.expires <= now, cashExpired = cash.expires <= now
  if (stockExpired || cashExpired)
    return {...result, status:stockExpired && cashExpired ? 'Stock and USDC oracle quotes expired' : stockExpired ? 'Stock oracle quote expired' : 'USDC oracle quote expired'}
  if (!/^0x[0-9a-f]{64}$/i.test(quote) || BigInt(quote) === 0n)
    return {...result, status:'Settlement contract rejected the current price'}

  return {...result, priceMicros:BigInt(quote), expires:Math.min(stock.expires, cash.expires, deadline)}
}
