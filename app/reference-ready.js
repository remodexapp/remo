import {id} from './vendor/ethers-6.17.0.js'

const oracleUnavailable=id('OracleUnavailable()').slice(0,10)

export async function fundingReferenceError(readReference) {
  try {
    await readReference()
    return null
  } catch(error) {
    if(error?.code==='CALL_EXCEPTION' && typeof error.data==='string' && error.data.toLowerCase()===oracleUnavailable)return error
    throw error
  }
}

export async function waitForFundingReference(readReference,{signal,assertCurrent,unavailable,timeoutMs=90000,pollMs=2000}) {
  signal.throwIfAborted()
  const deadline=new AbortController()
  const waiting=AbortSignal.any([signal,deadline.signal])
  const timer=setTimeout(()=>deadline.abort(unavailable),timeoutMs)
  const aborted=new Promise((_,reject)=>waiting.addEventListener('abort',()=>reject(waiting.reason),{once:true}))
  async function poll() {
    while(true) {
      waiting.throwIfAborted()
      assertCurrent()
      const current=await fundingReferenceError(readReference)
      waiting.throwIfAborted()
      assertCurrent()
      if(!current)return
      await new Promise(resolve=>setTimeout(resolve,pollMs))
    }
  }
  try {await Promise.race([poll(),aborted])}
  finally {clearTimeout(timer);deadline.abort()}
}
