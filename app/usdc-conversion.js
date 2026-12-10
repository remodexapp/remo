// Informational USD conversion only. Never used by settlement or risk accounting.
const endpoint = 'https://api.coingecko.com/api/v3/simple/price?ids=usd-coin&vs_currencies=usd&include_last_updated_at=true'
let cached, pending

export function validateUsdcConversion(payload, now=Date.now()/1000) {
  const row=payload?.['usd-coin'], value=row?.usd, updated=row?.last_updated_at
  if (!Number.isFinite(value) || value<=0 || !Number.isSafeInteger(updated) || updated<=0 ||
      updated>now+30 || updated+300<=now) return null
  return {value,updated,expires:updated+300,source:'CoinGecko',informational:true}
}

export async function loadUsdcConversion({fetcher=fetch,now=Date.now()/1000}={}) {
  if (cached?.expires>now && now-cached.checked<60) return cached
  pending ??= (async()=>{
    try {
      const response=await fetcher(endpoint,{cache:'no-store',credentials:'omit',signal:AbortSignal.timeout(6000)})
      const value=response.ok?validateUsdcConversion(await response.json(),now):null
      if(value)cached={...value,checked:now}
      return value
    } catch { return null }
  })().finally(()=>{pending=undefined})
  return pending
}
