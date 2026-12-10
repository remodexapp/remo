// A legacy venue has one market per address. A hub addresses its stock in calldata,
// event data and the EIP-712 domain. Callers keep the original order/receipt ABI.
import {Interface, Result, ZeroAddress, getAddress, zeroPadValue} from './vendor/ethers-6.17.0.js'

export function marketScope(marketId) {
  if (marketId === undefined) return {}
  const stock = getAddress(marketId)
  if (stock === ZeroAddress) throw Error('Invalid hub market identifier.')
  return {marketId:stock}
}

export function venueDomain({chainId,market,marketId}) {
  const domain = {name:'Folio Private Market',version:'1',chainId,verifyingContract:market}
  if (marketId !== undefined) domain.salt = zeroPadValue(marketScope(marketId).marketId,32)
  return domain
}

// The original market-batch filename still identifies pre-hub jobs and results.
export function jobName(market,batchId,marketId) {
  const fields = [getAddress(market).toLowerCase()]
  if (marketId !== undefined) fields.push(marketScope(marketId).marketId.toLowerCase())
  return [...fields,batchId].join('-') + '.json'
}

const physicalAbis = new WeakMap()

export function venueInterface(legacy,marketId) {
  if (marketId === undefined) return legacy
  const stock = marketScope(marketId).marketId
  let raw = physicalAbis.get(legacy)
  if (!raw) {
    const abi = legacy.fragments.map(fragment => {
      const item = JSON.parse(fragment.format('json'))
      if (item.type === 'event' || item.type === 'function') {
        const scope = {name:'stock',type:'address'}
        if (item.type === 'event') scope.indexed = false
        item.inputs.unshift(scope)
      }
      return item
    })
    raw = new Interface(abi)
    physicalAbis.set(legacy,raw)
  }
  function unscoped(desc) {
    if (!desc || desc.args[0] !== stock) return null
    const event = desc.fragment.type === 'event'
    const fragment = event ? legacy.getEvent(desc.name) : legacy.getFunction(desc.name)
    const args = Result.fromItems(desc.args.slice(1),fragment.inputs.map(input=>input.name || null))
    return {...desc,fragment,args}
  }
  return {
    raw,
    getFunction:name=>raw.getFunction(name),
    getEvent:name=>raw.getEvent(name),
    encodeFunctionData:(name,args=[])=>raw.encodeFunctionData(name,[stock,...args]),
    decodeFunctionResult:(name,data)=>raw.decodeFunctionResult(name,data),
    encodeFunctionResult:(name,args)=>raw.encodeFunctionResult(name,args),
    decodeFunctionData(name,data) {
      const decoded = raw.decodeFunctionData(name,data)
      if (decoded[0] !== stock) throw Error('Transaction belongs to another hub market.')
      return Result.fromItems(decoded.slice(1),legacy.getFunction(name).inputs.map(input=>input.name || null))
    },
    encodeFilterTopics:(name,args=[])=>raw.encodeFilterTopics(name,[null,...args]),
    parseLog:log=>unscoped(raw.parseLog(log)),
    parseTransaction:tx=>unscoped(raw.parseTransaction(tx))
  }
}
