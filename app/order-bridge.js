export function orderState(row) {
  const settlement=row.settlement
  if(settlement?.state==='included') {
    const labels={filled:'Filled','partially-filled':'Partially filled',unfilled:'Unfilled'}
    return labels[settlement.outcome]||'Settled'
  }
  if(settlement?.state==='cancelled')return 'Cancelled'
  if(settlement?.state==='reverted')return 'Settlement reverted'
  if(row.decision==='rejected' || row.operatorState==='rejected')return 'Rejected'
  if(row.operatorState==='excluded')return 'Excluded from settlement'
  if(row.operatorState==='submitted' || row.txHash)return 'Confirming settlement'
  if(row.decision==='accepted')return 'Accepted'
  return 'Awaiting receipt'
}
export function finished(row) {
  return ['Filled','Partially filled','Unfilled','Cancelled','Settlement reverted','Rejected','Excluded from settlement'].includes(orderState(row))
}

const pairings = new Map()

export function agentPairing(chainId) {
  if (pairings.has(chainId)) return pairings.get(chainId)
  const key = 'newleaf-ely:bridge:' + chainId
  const listeners = new Set()
  let code = null
  try { code = sessionStorage.getItem(key) } catch {}
  const pairing = {
    get code() { return code },
    set(next) {
      if (code === next) return
      code = next
      try {
        if (code) sessionStorage.setItem(key, code)
        else sessionStorage.removeItem(key)
      } catch {}
      for (const listener of listeners) listener(code)
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    }
  }
  pairings.set(chainId, pairing)
  return pairing
}

export function pairingKey(code) {
  const match=/^(?:(\d{1,5})\.)?([\w-]{43})$/.exec(code.trim())
  if(!match || (match[1] && (+match[1]<1 || +match[1]>65535))) throw Error('Enter the pairing code printed by your agent.')
  return {port:Number(match[1]||49274),token:match[2]}
}
export async function bridgeRead(method,body,keys,signal) {
    let response
    try {
      response=await fetch('http://127.0.0.1:'+keys.port+'/v1/'+method,{
        method:'POST',mode:'cors',credentials:'omit',cache:'no-store',redirect:'error',referrerPolicy:'no-referrer',
        headers:{'Content-Type':'application/json','Authorization':'Bearer '+keys.token},
        body:JSON.stringify(body),signal:signal || AbortSignal.timeout(60000)
      })
    } catch {signal?.throwIfAborted();throw Error('Could not reach your local agent. Check that it is running.')}
    const result=await response.json()
    if(!response.ok || result.error){
      const e=Error(result.error||'Agent request failed.')
      e.code=result.code
      e.status=response.status
      throw e
    }
    return result
}
