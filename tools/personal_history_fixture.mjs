// Redirect only the browser's read-only local RPC and authenticated bridge to this disposable fixture.
import assert from 'node:assert/strict'
import {readPersonalHistory} from '../app/personal-history.js'

export function historyBrowser(t,fixture,bridge=null) {
    const storage=new Map(),session=new Map()
    if(bridge) session.set('newleaf-ely:bridge:31337',bridge.pairingCode)
    for(const [name,items] of [['localStorage',storage],['sessionStorage',session]]) {
        const prior=Object.getOwnPropertyDescriptor(globalThis,name)
        Object.defineProperty(globalThis,name,{value:{getItem:key=>items.get(key)??null},configurable:true})
        t.after(()=>prior?Object.defineProperty(globalThis,name,prior):delete globalThis[name])
    }
    const original=fetch
    const mode={oldAgent:false,offline:false}
    t.mock.method(globalThis,'fetch',async(url,options)=>{
        if(url==='http://127.0.0.1:19545') {
            const payload=JSON.parse(options.body)
            for(const {method,params} of [].concat(payload)){
                assert.match(method,/^eth_(get(Code|Logs|BlockByNumber|TransactionReceipt|TransactionByHash)|chainId|call)$/)
                if(method==='eth_getLogs')assert.ok(params[0].address && params[0].topics[3].length)
            }
            return original(fixture.rawRpcUrl,options)
        }
        if(bridge && url.startsWith(bridge.url+'/v1/')) {
            assert.match(url,/\/(sessions|info|history|status)$/)
            if(mode.offline)throw Error('Disconnected')
            if(mode.oldAgent && url.endsWith('/sessions'))return Response.json({error:'Unknown endpoint.'},{status:404})
            return original(url,{...options,headers:{...options.headers,Origin:'http://127.0.0.1:49273'}})
        }
        return original(url,options)
    })
    const markets=new Map([['NVDA',fixture.manifest]])
    if(fixture.otherStock)markets.set('GOOGL',{...fixture.manifest,marketId:fixture.otherStock,base:fixture.otherStock})
    const read=(wallet,signal)=>readPersonalHistory({wallet,chainId:31337,markets,signal})
    return {read,storage,session,mode}
}
