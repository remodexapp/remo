import {readFile,writeFile,rename,rm} from 'node:fs/promises'
import {randomUUID} from 'node:crypto'
import {pathToFileURL} from 'node:url'
import {refreshMarketActivity} from '../app/market-activity-core.js'
import {chainId as ELY_CHAIN_ID, rpcUrl as ELY_RPC_URL, chainConfig} from '../app/chain-config.js'

const root = new URL('../app/',import.meta.url)
const file = pathToFileURL(process.env.NEWLEAF_ELY_ACTIVITY_FILE??'/var/lib/remo-public/market-activity.json')
const manifest = JSON.parse(await readFile(new URL('private-markets.json',root),'utf8'))
if (manifest.chainId!==ELY_CHAIN_ID || chainConfig.status==='predeployment' || !Object.keys(manifest.markets??{}).length) {
  console.log('Skipped activity indexing: no active verified ELY market deployments.')
  process.exit(0)
}
let previous
try { previous = JSON.parse(await readFile(file,'utf8')) } catch (error) {
  if (error.code!=='ENOENT' && !(error instanceof SyntaxError)) throw error
}
const url = ELY_RPC_URL
let id = 0
async function rpc(method,params) {
  const request = {jsonrpc:'2.0',id:++id,method,params}
  for (let attempt=0;;attempt++) {
    const response = await fetch(url,{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify(request),signal:AbortSignal.timeout(30000)})
    if ((response.status===429 || response.status>=500) && attempt<2) {
      await new Promise(done=>setTimeout(done,1000*(attempt+1)))
      continue
    }
    if (!response.ok) throw Error('Elysium RPC HTTP '+response.status)
    const body = await response.json()
    if (body.id!==request.id || body.jsonrpc!=='2.0' || body.error || !Object.hasOwn(body,'result'))
      throw Error(body.error?.message || 'Invalid RPC response')
    return body.result
  }
}
const snapshot = await refreshMarketActivity({manifest,rpc,previous,blockTag:'latest'})
const tmp = new URL('.market-activity-'+randomUUID()+'.tmp',file)
try {
  await writeFile(tmp,JSON.stringify(snapshot)+'\n',{flag:'wx'})
  await rename(tmp,file)
} finally { await rm(tmp,{force:true}) }
console.log('Indexed '+Object.keys(snapshot.markets).length+' markets at observed block '+snapshot.blockNumber+' ('+new Date(snapshot.asOf*1000).toISOString()+')')
