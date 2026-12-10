// Shared direct-USDC reference reader for the desk, Radar and operator data service.
import {Contract, Interface, id, getAddress, keccak256} from './vendor/ethers-6.17.0.js'

const hubAbi = [
  'function referenceOracle() view returns(address)',
  'function referenceOracleCodehash() view returns(bytes32)',
  'function referenceMaxAge() view returns(uint32)',
  'function referencePrice(address) view returns(uint256)',
  'function base(address) view returns(address)',
  'function quote(address) view returns(address)'
]
const receiverAbi = [
  'function parentChainId() view returns(uint256)', 'function targetChainId() view returns(uint256)',
  'function quoteToken() view returns(address)', 'function sourceRelay() view returns(address)',
  'function sourceAlias() view returns(address)',
  'function observation(address) view returns(uint64 priceMicros,uint64 sourceTimestamp,uint64 sequence,uint64 sourceBlock)'
]
const same = (a,b) => getAddress(a) === getAddress(b)

export async function readElysiumReference({provider, release, chainId=99901, now=Date.now()/1000}) {
  if (release.referenceType !== 'hypercore-spot-v1' || !release.marketId || !same(release.marketId, release.base))
    throw Error('Invalid Elysium reference profile.')
  const network = await provider.getNetwork()
  if (Number(network.chainId) !== chainId) throw Error('Reference RPC belongs to another chain.')
  const head = await provider.getBlock('latest')
  if (!head || Math.abs(now-head.timestamp)>90) throw Error('Current Elysium block unavailable.')
  const effectiveNow=Math.max(now,head.timestamp)
  const at = {blockTag:head.number}
  if (keccak256(await provider.getCode(release.market,head.number)) !== release.runtimeHash)
    throw Error('Settlement code does not match its release.')
  const hub = new Contract(release.market,hubAbi,provider)
  const oracle = await hub.referenceOracle(at)
  const oracleHash = await hub.referenceOracleCodehash(at)
  const maxAge = Number(await hub.referenceMaxAge(at))
  if (!(maxAge>0 && maxAge<=3600) || keccak256(await provider.getCode(oracle,head.number)) !== oracleHash ||
      !same(await hub.base(release.marketId,at),release.base) || !same(await hub.quote(release.marketId,at),release.quote))
    throw Error('Elysium market or reference configuration changed.')
  if (release.referenceOracle && !same(release.referenceOracle,oracle)) throw Error('Unexpected reference receiver.')
  const receiver = new Contract(oracle,receiverAbi,provider)
  if (Number(await receiver.parentChainId(at)) !== 999 || Number(await receiver.targetChainId(at)) !== chainId ||
      !same(await receiver.quoteToken(at),release.quote)) throw Error('Unexpected reference source or quote asset.')
  const relay = await receiver.sourceRelay(at)
  const alias = '0x'+((BigInt(relay)+0x1111000000000000000000000000000000001111n)&((1n<<160n)-1n)).toString(16).padStart(40,'0')
  if (!same(await receiver.sourceAlias(at),alias) || (release.referenceRelay && !same(release.referenceRelay,relay)))
    throw Error('Unexpected authenticated parent relay.')
  const [raw,observed,sequence,sourceBlock] = await receiver.observation(release.marketId,at)
  const result = {block:head.number,lastPriceMicros:raw>0n?raw:null,observedAt:Number(observed),
    sourceBlock:Number(sourceBlock),sequence:String(sequence),quoteCurrency:'USDC',source:'HyperCore spot',rate:null}
  if (raw<=0n || observed===0n || sequence===0n) return {...result,status:'Waiting for the first authenticated HyperCore observation'}
  if (observed>BigInt(head.timestamp) || Number(observed)>effectiveNow) throw Error('Reference observation is in the future.')
  const expires = Math.min(Number(observed)+maxAge,head.timestamp+60)
  if (expires<=effectiveNow) return {...result,expires,status:'HyperCore spot reference expired; settlement paused'}
  let checked
  try { checked = await hub.referencePrice(release.marketId,at) }
  catch { return {...result,expires,status:'Settlement contract rejected the asset or reference state'} }
  if (checked!==raw) throw Error('Settlement reference does not match its authenticated observation.')
  return {...result,receiver:oracle,priceMicros:raw,expires,status:''}
}

export async function readElysiumObservations({provider,release,chainId=99901}) {
    const ref=await readElysiumReference({provider,release,chainId})
    const latest=ref.lastPriceMicros?[{updated:ref.observedAt,price:String(Number(ref.lastPriceMicros)/1e6)}]:[]
    if(!ref.receiver)return latest
    const event=new Interface(['event ReferenceReceived(address indexed stock,uint64 priceMicros,uint64 sourceTimestamp,uint64 sequence,uint64 sourceBlock)'])
    try {
      const logs=await provider.getLogs({address:ref.receiver,fromBlock:Math.max(0,ref.block-2000),toBlock:ref.block,
        topics:[id('ReferenceReceived(address,uint64,uint64,uint64,uint64)'),release.marketId.toLowerCase().replace('0x','0x'+'0'.repeat(24))]})
      const points=[]
      for(const log of logs){
        const row=event.parseLog(log).args
        if(row.priceMicros<=0n || row.sourceTimestamp===0n || Number(row.sourceTimestamp)>ref.observedAt)continue
        const point={updated:Number(row.sourceTimestamp),price:String(Number(row.priceMicros)/1e6)}
        if(points.at(-1)?.updated===point.updated)points.pop()
        points.push(point)
      }
      return points.length?points.slice(-10):latest
    } catch {return latest}
}
