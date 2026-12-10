import {Contract,getAddress,keccak256} from './vendor/ethers-6.17.0.js'

export function savedAccountKey(chain,release,owner){
  return ['newleaf-ely-risk',chain,release.marketId?getAddress(release.market):release.market,...(release.marketId?[getAddress(release.marketId)]:[]),getAddress(owner)].join(':')
}

export function knownAccounts(storage,key){
  let prior=[]
  try {prior=JSON.parse(storage.getItem(key+':accounts') || '[]')}catch{}
  const addresses=[storage.getItem(key),...(Array.isArray(prior)?prior:[])]
  return [...new Set(addresses.flatMap(value=>{
    try{return [getAddress(value)]}catch{return []}
  }))]
}

export function rememberAccount(storage,key,target){
  const known=knownAccounts(storage,key)
  if(!known.includes(target))known.push(target)
  storage.setItem(key+':accounts',JSON.stringify(known))
  storage.setItem(key,target)
}

function signatureOfRuntime(runtime,refs) {
  const bytes=runtime.slice(2).split('')
  for (const {start,length} of refs) bytes.fill('0',start*2,(start+length)*2)
  return keccak256('0x'+bytes.join(''))
}
export async function verifyRiskAccount({address,wallet,read,abi,release,venue,blockTag='latest'}) {
  const target=getAddress(address), code=await read.getCode(target,blockTag)
  if(code.length!==abi.risk.runtimeLength || signatureOfRuntime(code,abi.risk.immutables)!==abi.risk.templateHash)
    throw Error('Unrecognized risk account code.')
  const account=new Contract(target,abi.risk.abi,read), at={blockTag}
  const [owner,market,hash,enabled,registered,base,quote,stock]=await Promise.all([
    account.owner(at),account.market(at),account.marketCodehash(at),account.settlementProtected(at),
    venue.riskAccount(...(release.marketId?[release.marketId]:[]),target,at),account.base(at),account.quote(at),
    release.marketId?account.marketId(at):undefined
  ])
  if(owner!==getAddress(wallet) || market!==getAddress(release.market) || hash!==release.runtimeHash || !enabled || !registered ||
      base!==getAddress(release.base) || quote!==getAddress(release.quote) || stock!==release.marketId)
    throw Error('This account belongs to another owner or market.')
  return account
}
