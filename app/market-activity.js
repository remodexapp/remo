import {rpcUrl} from './network.js'
import {matchesMarketActivity, refreshMarketActivity} from './market-activity-core.js'

let publishedRequest
let latestSnapshot

function readPublishedSnapshot() {
  publishedRequest ??= fetch(new URL('./market-activity.json', import.meta.url), {
    cache: 'no-cache', signal: AbortSignal.timeout(4500),
  }).then(response => {
    if (!response.ok) throw Error('Market activity snapshot unavailable.')
    return response.json()
  }).catch(() => {
    publishedRequest = undefined
    return null
  })
  return publishedRequest
}

function directoryView(snapshot, stale) {
  const markets = new Map(Object.entries(snapshot.markets).map(([symbol, row]) => [symbol, {
    lastPrice: row.lastPriceMicros === null ? null : BigInt(row.lastPriceMicros),
    lastTrade: row.lastBatch?.timestamp ?? null,
    volume24h: BigInt(row.volume24hMicros),
  }]))
  return {asOf: snapshot.asOf, markets, stale}
}

// The packaged checkpoint lets a static host show the directory immediately.
// Each refresh reads only subsequent settlements and ages out the previous day.
export async function loadMarketActivity({release, onSnapshot}) {
  const [active, published] = await Promise.all([release, readPublishedSnapshot()])
  if (!active.size) return {asOf:null, markets:new Map(), stale:false}
  const manifest = {chainId: 99901, markets: Object.fromEntries(active)}
  const seed = matchesMarketActivity(published, manifest) ? published : null
  const cached = matchesMarketActivity(latestSnapshot, manifest) ? latestSnapshot : null
  if (!cached && seed) onSnapshot?.(directoryView(seed, true))

  const signal = AbortSignal.timeout(20000)
  async function rpc(method, params) {
    const response = await fetch(rpcUrl, {
      method: 'POST', signal, headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({jsonrpc: '2.0', id: 1, method, params}),
    })
    if (!response.ok) throw Error('Market activity RPC returned HTTP ' + response.status)
    const reply = await response.json()
    if (reply?.error) throw Error(reply.error.message || 'Market activity request failed.')
    if (reply?.jsonrpc !== '2.0' || reply.id !== 1 || !Object.hasOwn(reply, 'result'))
      throw Error('Incomplete market activity response.')
    return reply.result
  }

  try {
    latestSnapshot = await refreshMarketActivity({manifest, previous: cached ?? seed, blockTag: 'latest', rpc})
    return directoryView(latestSnapshot, false)
  } catch (error) {
    const saved = cached ?? seed
    if (saved) return directoryView(saved, true)
    throw error
  }
}
