import {readElysiumReference} from './elysium-reference.js'
import {fundingReferenceError,waitForFundingReference} from './reference-ready.js'
import {chainId as targetChainId, rpcUrl, localRpcUrl} from './chain-config.js'
import {rememberAccount,savedAccountKey,verifyRiskAccount} from './private-risk.js'
import {getWalletSession, subscribeWallet, switchWalletChain} from './wallet-session.js'
import {mountStockPicker} from './stock-picker.js'
import {activePrivateMarkets} from './private-market-config.js'
import {setupOrderDesk} from './order-desk.js'
import {stockDecimals} from './stock-metadata.js'
import {isTokenConfigured,assignHolderTier,formatWholeTokens,tokenBalanceCall,decodeTokenBalance} from './holder-utility.js'
import {renderHolderContract,watchHolderBinding} from './holder-status.js'
import {BrowserProvider, Contract, ContractFactory, JsonRpcProvider, JsonRpcSigner, ZeroAddress, formatUnits, getAddress, keccak256, parseUnits} from './vendor/ethers-6.17.0.js'

export function mountPrivateDesk(root, requestedStock, {controller,changeStock,navigate}) {
  const $ = id => root.querySelector('#'+id)
  const params = new URLSearchParams(location.search)
  const local = ['localhost','127.0.0.1','[::1]'].includes(location.hostname) && params.get('network') === 'local'
  const chain = local ? 31337 : targetChainId
  const rpc = new JsonRpcProvider(local ? localRpcUrl : rpcUrl,undefined,{cacheTimeout:-1})
  const tokenAbi = ['function allowance(address,address) view returns(uint256)','function approve(address,uint256) returns(bool)']
  let leaving=false, policyBlock=-1, market, release, abi, signer, account, symbol, baseDecimals=18, desk, suggestedAgent, busy = false
  let selectedWallet = null, pane = null, refreshInterval, unsubscribeWallet, holderRevision = 0
  const {signal}=controller
  let holderConfig
  const cash = n => formatUnits(n,6) + ' USDC'
  const text = msg => { $('state').textContent = msg }
  function show(id, rows) {
    $(id).replaceChildren(...rows.map(([label,value])=>{
      const div=document.createElement('div'),dt=document.createElement('dt'),dd=document.createElement('dd')
      dt.textContent=label; dd.textContent=String(value); div.append(dt,dd); return div
    }))
  }
  async function act(fn) {
    if (busy) return
    const ownerAtStart=signer
    busy=true
    $('change-stock').disabled=true
    try { await fn() } catch(e) { if(signer===ownerAtStart)text(e.code === 'ACTION_REJECTED' ? 'Wallet request cancelled.' : e.revert?.name || e.shortMessage || e.message) }
    finally { busy=false; $('change-stock').disabled=false }
  }
  function form(id,fn) {
    $(id).onsubmit=e=>{e.preventDefault();act(()=>fn(Object.fromEntries(new FormData(e.currentTarget))))}
  }
  function stockArgs(){return release.marketId?[release.marketId]:[]}
  function readMarket(method,...args){return market[method](...stockArgs(),...args)}
  function savedAccount(owner){
    return savedAccountKey(chain,release,owner)
  }
  function assertSigner(expected) {
    const current=getWalletSession()
    if(!expected || expected!==signer || leaving || current?.provider!==selectedWallet?.provider ||
        current?.chainId!==chain || getAddress(current.account)!==expected.address)
      throw Error('Your wallet or network changed. Review the action again.')
  }
  async function checkedSigner(expected=signer) {
    if (!expected) throw Error('Connect your wallet on the trading network first.')
    assertSigner(expected)
    const provider=selectedWallet.provider
    const [id,addresses,code]=await Promise.all([
      provider.request({method:'eth_chainId'}),provider.request({method:'eth_accounts'}),expected.provider.getCode(market.target)
    ])
    assertSigner(expected)
    if(Number(BigInt(id))!==chain || !addresses[0] || getAddress(addresses[0])!==expected.address || keccak256(code)!==release.runtimeHash)
      throw Error('Check the wallet account and network.')
    return expected
  }
  async function confirmed(tx,owner) {
    assertSigner(owner)
    text('Account transaction submitted · '+tx.hash)
    const mined=await tx.wait(1,60000)
    assertSigner(owner)
    if (mined?.status!==1) throw Error('Transaction has not confirmed.')
    text('Account transaction confirmed · '+tx.hash)
    return mined
  }
  async function openAccount(address,expected=signer) {
    const owner=await checkedSigner(expected), target=getAddress(address)
    const candidate=await verifyRiskAccount({address:target,wallet:owner.address,read:rpc,abi,release,venue:market})
    assertSigner(owner)
    policyBlock=-1
    account=candidate
    $('open-account').elements.address.value=target
    rememberAccount(localStorage,savedAccount(owner.address),target)
    await refresh()
  }
  function amount(value,decimals) {
    if (!/^\d+(?:\.\d+)?$/.test(value)) throw Error('Enter a decimal amount.')
    return parseUnits(value,decimals)
  }
  function syncPolicy(target,p,v,head){
    if(leaving || account!==target || head.number<policyBlock)return
    policyBlock=head.number
    desk?.setAccount({owner:target.target,agent:p.session,version:String(v),active:p.session!==ZeroAddress && p.expiry>BigInt(head.timestamp),expiry:Number(p.expiry)})
  }
  async function refreshHolderTier() {
    if (leaving || holderConfig === undefined) return
    const revision=++holderRevision
    const current=()=>!leaving && revision===holderRevision
    const config=holderConfig
    const status=$('holder-status'), details=$('holder-details'), ticket=$('ticket-holder')
    if (!status && !ticket) return
    const wallet=getWalletSession()?.account
    const paint=(assessment,message,balanceKnown=false)=>{
      const tier=assessment.label+' tier'
      const feeRate=(assessment.feeBps/100).toFixed(2)+'%'
      if (status) status.textContent=message+' Fees are not charged yet.'
      if (details) {
        const rows=[['Tier preview',tier],['Indicative fee rate',feeRate+' of filled value']]
        if (balanceKnown) rows.splice(1,0,['Token balance',formatWholeTokens(assessment.balance,config)+' '+(config.symbol||'tokens')])
        show('holder-details',rows)
      }
      if (ticket) ticket.textContent=tier+' preview · '+feeRate+' indicative fee rate. Fees are not charged yet.'
    }
    if (!config) {
      status.textContent=ticket.textContent='Fee tier unavailable. Fees are not charged yet.'
      details.replaceChildren()
      return
    }
    if (!isTokenConfigured(config)) {
      paint(assignHolderTier(0n,config),'Base applies until launch.')
      return
    }
    if (!wallet) {
      const message='Connect your wallet to preview your holder tier.'
      if (status) status.textContent=message
      details?.replaceChildren()
      if (ticket) ticket.textContent=message
      return
    }
    try {
      const call=tokenBalanceCall(wallet,config)
      const raw=await rpc.call({to:call.to,data:call.data})
      if (current()) paint(assignHolderTier(decodeTokenBalance(raw),config),'Your preview uses the balance in your connected wallet.',true)
    } catch {
      if (current()) paint(assignHolderTier(0n,config),'Wallet balance unavailable. The preview uses Base until the balance can be read.')
    }
  }
  async function refreshAccess(){
    const target=account
    if(!target || document.hidden)return
    const h=await rpc.getBlock('latest'),at={blockTag:h.number}
    const [policy,version]=await Promise.all([target.policy(at),target.policyVersion(at)])
    syncPolicy(target,policy,version,h)
  }
  async function refresh() {
    await refreshHolderTier()
    const target=account
    if (!target) return
    const h=await rpc.getBlock('latest'),at={blockTag:h.number}
    const [p,v,day,daily,life,apply,b,pending]=await Promise.all([target.policy(at),target.policyVersion(at),target.usageDay(at),target.dailyUsed(at),target.lifetimeUsed(at),target.activateAfter(at),readMarket('balanceOf',target.target,at),target.pendingPolicy(at)])
    if(leaving || account!==target || h.number<policyBlock)return
    const active=p.session!==ZeroAddress && p.expiry>BigInt(h.timestamp)
    const rows=[['Account',account.target],['Agent',active?p.session:(p.session===ZeroAddress?'Revoked':'Expired')],['Policy version',v],['Available cash',cash(b.quoteFree)],['Available '+symbol,formatUnits(b.baseFree,baseDecimals)],['Daily usage',cash(day===BigInt(Math.floor(h.timestamp/86400))?daily:0n)],['Lifetime usage',cash(life)]]
    if(apply) rows.push(['Scheduled change',new Date(Number(apply)*1000).toLocaleString('en-US')],['Next agent',pending.session],['Next per order / daily / lifetime',[pending.perOrderLimit,pending.dailyLimit,pending.lifetimeLimit].map(cash).join(' / ')],['Next drawdown / expiry',(Number(pending.maxDrawdownBps)/100)+'% · '+new Date(Number(pending.expiry)*1000).toLocaleString('en-US')])
    show('account-state',rows)
    $('private-funds').hidden=false; $('policy-heading').textContent='Trading limits'; $('save-policy').textContent='Update limits'; $('policy-delay').hidden=false
    const f=$('policy').elements
    f.agent.value=p.session===ZeroAddress?'':p.session
    for(const [field,key] of [['per','perOrderLimit'],['daily','dailyLimit'],['total','lifetimeLimit']])f[field].value=formatUnits(p[key],6)
    f.drawdown.value=String(Number(p.maxDrawdownBps)/100)
    if(p.expiry){const d=new Date(Number(p.expiry)*1000); f.expiry.value=new Date(d.getTime()-d.getTimezoneOffset()*60000).toISOString().slice(0,16)}
    $('activate-private').hidden=!apply; $('activate-private').disabled=BigInt(h.timestamp)<apply
    $('revoke-private').hidden=!active && !apply
    syncPolicy(target,p,v,h)
  }
  const quoteInterval=30000
  const quoteMaxAge=2*quoteInterval
  const feedAbi=[
    'function latestRoundData() view returns(uint80,int256,uint256,uint256,uint80)',
    'function decimals() view returns(uint8)'
  ]
  const stockStatusAbi=['function paused() view returns(bool)','function oraclePaused() view returns(bool)']
  const quoteTime=new Intl.DateTimeFormat('en-US',{
    month:'short',day:'numeric',hour:'numeric',minute:'2-digit',timeZoneName:'short'
  })
  let quoteRevision=0, quoteTimer, quoteRead=null, quoteFeeds=null

  function displayQuote(mark,status='',snapshot=null){
    clearTimeout(quoteTimer)
    const indicative=mark===null && snapshot!==null
    const displayedPrice=mark ?? snapshot?.mark
    $('quote-details').hidden=displayedPrice===undefined
    $('quote-details').toggleAttribute('data-indicative',indicative)
    $('quote-label').textContent=indicative?'Last reference · viewing only':release?.referenceType==='hypercore-spot-v1'?'HyperCore spot reference':'Reference price'
    $('quote-number').textContent=displayedPrice===undefined?'':formatUnits(displayedPrice,6)
    if($('quote-status').textContent!==status)$('quote-status').textContent=status
    $('quote-status').hidden=!status
    $('quote-updated').hidden=snapshot===null
    if(snapshot){
      const native=release?.referenceType==='hypercore-spot-v1'
      $('quote-stock-time').parentElement.firstChild.textContent=native?'Observed on HyperEVM ':'Stock updated '
      $('quote-cash-time').parentElement.hidden=native
      for(const [id,timestamp] of [['quote-stock-time',snapshot.stock.updated],...(!native?[['quote-cash-time',snapshot.cash.updated]]:[])]){
        const date=new Date(timestamp*1000)
        $(id).dateTime=date.toISOString()
        $(id).textContent=quoteTime.format(date)
      }
    }
    desk?.setReference(mark)
  }
  function invalidateQuote(){
    quoteRevision++
    quoteRead=null
    displayQuote(null,'Checking on-chain reference price…')
  }

  function readQuoteFeeds(at){
    quoteFeeds ??= Promise.all(['baseUsdFeed','quoteUsdFeed','baseMaxAge','quoteMaxAge'].map(method=>readMarket(method,at)))
      .then(([base,quote,baseAge,quoteAge])=>[
        {contract:new Contract(base,feedAbi,rpc),maxAge:Number(baseAge)},
        {contract:new Contract(quote,feedAbi,rpc),maxAge:Number(quoteAge)}
      ]).catch(error=>{quoteFeeds=null;throw error})
    return quoteFeeds
  }

  async function readFeedSnapshot(at,blockTime){
    const feeds=await readQuoteFeeds(at)
    const [stock,cash]=await Promise.all(feeds.map(async ({contract,maxAge})=>{
      const [[round,value,start,updated,answered],decimals]=await Promise.all([contract.latestRoundData(at),contract.decimals(at)])
      if(value<=0n || round===0n || answered<round || start===0n || updated<start || updated>BigInt(blockTime) || decimals>18n)
        throw Error('Invalid on-chain feed observation')
      return {wad:value*10n**(18n-decimals),updated:Number(updated),expires:Number(updated)+maxAge}
    }))
    const mark=stock.wad*1000000n/cash.wad
    if(mark===0n)throw Error('On-chain price is below one USDC micro-unit')
    return {stock,cash,mark,expires:Math.min(stock.expires,cash.expires)}
  }

  function showExpiredQuote(snapshot,time){
    const stock=snapshot.stock.expires<time, cash=snapshot.cash.expires<time
    const sources=stock && cash?'Stock and USDC quotes expired':stock?'Stock quote expired':'USDC quote expired'
    displayQuote(null,sources+' · settlement paused',snapshot)
  }

  async function readQuote(revision){
    const requestedAt=Date.now()
    try {
      if(release.referenceType==='hypercore-spot-v1'){
        const value=await readElysiumReference({provider:rpc,release,chainId:chain})
        if(revision!==quoteRevision || leaving || document.hidden)return null
        const snapshot=value.observedAt?{mark:value.lastPriceMicros,stock:{updated:value.observedAt},expires:value.expires}:null
        displayQuote(value.priceMicros??null,value.status,snapshot)
        if(value.priceMicros!==undefined){
          quoteTimer=setTimeout(()=>displayQuote(null,'HyperCore spot reference expired; settlement paused',snapshot),Math.max(1,value.expires*1000-Date.now()))
          return value.priceMicros
        }
        return null
      }
      const head=await rpc.getBlock('latest'), at={blockTag:head.number}
      const stockToken=new Contract(release.base,stockStatusAbi,rpc), cashToken=new Contract(release.quote,stockStatusAbi,rpc)
      const [price,stockPaused,cashPaused,oraclePaused,snapshot]=await Promise.all([
        Promise.allSettled([readMarket('referencePrice',at)]).then(([result])=>result),
        stockToken.paused(at),cashToken.paused(at),stockToken.oraclePaused(at),
        readFeedSnapshot(at,head.timestamp).catch(()=>null)
      ])
      if(revision!==quoteRevision || leaving || document.hidden)return null
      if(stockPaused || cashPaused){displayQuote(null,'Trading paused by the asset issuer');return null}
      if(oraclePaused){displayQuote(null,'Stock oracle paused by the asset issuer');return null}
      const now=Date.now()
      const chainTime=Math.max(head.timestamp,Math.floor(now/1000))
      if(snapshot && snapshot.expires<chainTime){showExpiredQuote(snapshot,chainTime);return null}
      if(price.status==='rejected')throw price.reason
      const mark=price.value
      const deadline=Math.min(head.timestamp*1000+quoteMaxAge,requestedAt+quoteMaxAge)
      if(mark===0n || deadline<=now){displayQuote(null,'Could not verify a current on-chain price');return null}
      const fresh=snapshot?.mark===mark?snapshot:null
      const expiry=fresh?(fresh.expires+1)*1000:Infinity
      displayQuote(mark,'',fresh)
      quoteTimer=setTimeout(()=>{
        if(expiry<=deadline)showExpiredQuote(fresh,fresh.expires+1)
        else displayQuote(null,'Could not verify a current on-chain price')
      },Math.min(deadline,expiry)-now)
      return mark
    } catch(e) {
      if(revision===quoteRevision && !leaving && !document.hidden)displayQuote(null,e.code==='CALL_EXCEPTION'
        ? 'Settlement contract rejected the current price' : 'Could not verify a current on-chain price')
      return null
    }
  }
  function refreshQuote(){
    if(leaving || document.hidden){invalidateQuote();return Promise.resolve(null)}
    if(!quoteRead){
      const revision=quoteRevision
      quoteRead=readQuote(revision).finally(()=>{if(revision===quoteRevision)quoteRead=null})
    }
    return quoteRead
  }
  function walletChanged(next) {
    const prior=selectedWallet
    if(prior && prior.provider===next?.provider && prior.account===next.account && prior.chainId===next.chainId)return
    selectedWallet=next
    account=null
    signer=null
    policyBlock=-1
    desk.setAccount(null)
    if(prior){
      $('open-account').reset()
      $('move-funds').reset()
      $('move-funds').dispatchEvent(new Event('change'))
      $('policy').reset()
      if(suggestedAgent)$('policy').elements.agent.value=suggestedAgent
      $('account-state').replaceChildren()
      $('private-funds').hidden=true
      $('policy-delay').hidden=$('activate-private').hidden=$('revoke-private').hidden=true
      $('policy-heading').textContent=$('save-policy').textContent='Create account'
    }
    const wrongNetwork=Boolean(next?.account && next.chainId!==chain)
    $('desk-switch-network').hidden=!wrongNetwork
    text(wrongNetwork?'Switch to the trading network to manage this account.':'')
    if(next?.account && !wrongNetwork){
      // The chooser has already obtained permission. Creating this signer must never prompt another wallet.
      const wallet=new BrowserProvider({request:async args=>{
        if(args.method==='eth_sendTransaction'){
          await checkedSigner(owner)
          assertSigner(owner)
        }
        return next.provider.request(args)
      }})
      const owner=new JsonRpcSigner(wallet,getAddress(next.account))
      signer=owner
    }
    $('save-policy').disabled=$('open-account').querySelector('button').disabled=!signer
    const holderMessage=next?.account?'Checking holder tier…':'Connect your wallet to preview your holder tier.'
    $('holder-status').textContent=$('ticket-holder').textContent=holderMessage
    $('holder-details').replaceChildren()
    if(signer){
      const owner=signer
      let saved
      try {saved=localStorage.getItem(savedAccount(owner.address))}catch{}
      if(saved)openAccount(saved,owner).catch(error=>{if(signer===owner)text(error.shortMessage||error.message)})
    }
    void refreshHolderTier()
  }

  async function start(){
    const url=local?'./local/private-markets.json':'./private-markets.json'
    async function readConfig(u){
      const r=await fetch(u,{signal,cache:'no-store'})
      if(!r.ok)throw Error('Market configuration unavailable.')
      return r.json()
    }
    const [manifest,catalog]=await Promise.all([readConfig(url),local?null:readConfig('./private-stock-catalog.json')])
    const active=activePrivateMarkets(manifest,chain,catalog)
    const symbols=[...active.keys()]
    if(!symbols.length){text('Elysium trading awaits contract deployment. The HyperCore spot reference and bridged-asset integration have passed local tests; public cross-chain delivery is not verified yet.');return}
    signal.throwIfAborted()
    symbol=requestedStock||symbols[0]
    if(!symbols.includes(symbol))throw Error('Unknown private market.')
    baseDecimals=stockDecimals(symbol)
    release=active.get(symbol)
    mountStockPicker({root,symbol,symbols,signal,changeStock})
    $('change-stock').disabled=false
    const [contracts, network, runtime] = await Promise.all([
      readConfig(release.referenceType==='hypercore-spot-v1'?'./elysium-contracts.json':release.marketId?'./private-hub-contracts.json':'./private-contracts.json'),
      rpc.getNetwork(), rpc.getCode(release.market)
    ])
    abi=contracts
    if(Number(network.chainId)!==chain || keccak256(runtime)!==release.runtimeHash)throw Error('Private market deployment could not be verified.')
    market=new Contract(release.market,abi.market,rpc)
    const [base,quote,op,precision]=await Promise.all([readMarket('base'),readMarket('quote'),readMarket('operator'),
      new Contract(release.base,['function decimals() view returns(uint8)'],rpc).decimals()])
    if(base!==getAddress(release.base)||quote!==getAddress(release.quote)||op!==getAddress(release.operator))throw Error('Market configuration mismatch.')
    if(![8n,18n].includes(precision) || (!local && Number(precision)!==baseDecimals))throw Error('Stock token precision differs from the reviewed market.')
    baseDecimals=Number(precision)
    signal.throwIfAborted()
    desk=setupOrderDesk({root,signal,navigate,stock:symbol,chainId:chain,market:release.market,marketId:release.marketId,refreshQuote,
      checkedSigner:async()=>{await checkedSigner();await refreshAccess()},
      onAgent:address=>{
        const field=$('policy').elements.agent
        if(!account && (!field.value || field.value===suggestedAgent))field.value=address
        suggestedAgent=address
      }})
    desk.setPane(pane)
    const updateMarket=()=>{if(pane){void refreshQuote();void refreshAccess().catch(()=>{})}}
    updateMarket()
    refreshInterval=setInterval(updateMarket,quoteInterval)
    document.addEventListener('visibilitychange',updateMarket,{signal})
    text('');$('private-controls').disabled=false;$('stock-label').textContent=symbol
    $('desk-switch-network').onclick=()=>act(()=>switchWalletChain(chain))
    form('open-account',async values=>{await openAccount(values.address);text('')})
    form('policy',async values=>{
      const p=[getAddress(values.agent),amount(values.per,6),amount(values.daily,6),amount(values.total,6),amount(values.drawdown,2),Math.floor(new Date(values.expiry).getTime()/1000)]
      const expected=signer, target=account
      const head=await rpc.getBlock('latest'),sig=await checkedSigner(expected)
      if(account!==target)throw Error('Review the trading account again.')
      if(p[0]===sig.address || p[0]===ZeroAddress || p[1]>p[2] || p[2]>p[3] || p[4]>10000n || p[5]<=head.timestamp)throw Error('Check the agent, limits and expiry.')
      if(target){await confirmed(await target.connect(sig).configure(p,{chainId:chain}),sig);await refresh();return}
      const factory=new ContractFactory(abi.risk.abi,abi.risk.bytecode,sig)
      const deployed=await factory.deploy(sig.address,market.target,...stockArgs(),release.runtimeHash,p,{chainId:chain})
      await confirmed(deployed.deploymentTransaction(),sig);await openAccount(await deployed.getAddress(),sig)
    })
    for(const [id,method] of [['revoke-private','revoke'],['activate-private','activate']])$(id).onclick=()=>act(async()=>{const sig=await checkedSigner();await confirmed(await account.connect(sig)[method]({chainId:chain}),sig);await refresh()})
    const funds=$('move-funds')
    function showTransfer() {
      $('fund-unit').textContent=funds.elements.asset.value==='stock'?symbol:'USDC'
      $('confirm-funds').textContent=funds.elements.action.value==='withdraw'?'Confirm withdrawal in wallet':'Confirm deposit in wallet'
    }
    funds.addEventListener('change',showTransfer)
    showTransfer()
    form('move-funds',async values=>{
      const target=account, fundingRelease=release, sig=await checkedSigner(), base=values.asset==='stock', n=amount(values.amount,base?baseDecimals:6)
      if(!n || !['deposit','withdraw'].includes(values.action))throw Error('Enter a positive amount.')
      if(!target || target!==account)throw Error('Open your trading account first.')
      const assertCurrent=()=>{
        assertSigner(sig)
        if(target!==account || fundingRelease!==release)throw Error('Review the trading account again.')
      }
      const fundingSigner=async()=>{
        const owner=await checkedSigner(sig)
        assertCurrent()
        return owner
      }
      if(values.action==='deposit'){
        const token=new Contract(base?release.base:release.quote,tokenAbi,sig)
        const native=release.referenceType==='hypercore-spot-v1', readReference=()=>readMarket('referencePrice')
        const [allowance,unavailable]=await Promise.all([
          token.allowance(sig.address,target.target),native?fundingReferenceError(readReference):null
        ])
        if(unavailable || allowance<n){
          await confirmed(await token.connect(await fundingSigner()).approve(target.target,n,{chainId:chain}),sig)
          const waitingFor=native?(unavailable??await fundingReferenceError(readReference)):null
          if(waitingFor)await waitForFundingReference(readReference,{signal,assertCurrent,unavailable:waitingFor})
        }
      }
      await confirmed(await target.connect(await fundingSigner())[values.action](base,n,{chainId:chain}),sig);await refresh()
    })
    form('lookup',async ({hash})=>{
      show('result',[])
      if(!/^0x[\da-f]{64}$/i.test(hash))throw Error('Enter a transaction hash.')
      const receipt=await rpc.getTransactionReceipt(hash)
      if(!receipt || receipt.status!==1)throw Error('No confirmed settlement found.')
      const logs=receipt.logs.filter(l=>l.address.toLowerCase()===release.market.toLowerCase()).map(l=>{try{return market.interface.parseLog(l)}catch{return null}}).filter(l=>l && (!release.marketId || l.args.stock===release.marketId))
      const batch=logs.find(l=>l?.name==='PrivateBatch')
      if(!batch)throw Error('No settlement for this market in that transaction.')
      const fills=logs.filter(l=>l?.name==='PrivateOrder' && l.args.batchId===batch.args.batchId)
      show('result',[['Batch',batch.args.batchId],['Block',receipt.blockNumber],['Matched lots',batch.args.matchedLots],['Clearing price',batch.args.matchedLots?cash(batch.args.price):'—'],...fills.map(l=>[l.args.digest,(l.args.buy?'Buy ':'Sell ')+l.args.filled+' / '+l.args.lots+' '+symbol])]);text('')
    })
    unsubscribeWallet=subscribeWallet(walletChanged)
  }
  const contractStatus=$('account-holder-contract')
  watchHolderBinding([contractStatus,$('ticket-holder')], config => {
    holderConfig=config
    renderHolderContract(contractStatus,config)
    return refreshHolderTier()
  },signal)
  start().catch(e=>{if(!signal.aborted)text(e.shortMessage||e.message)})
  return {
    setPane(next){
      if(pane===next)return
      pane=next
      desk?.setPane(next)
      if(desk && next)void refreshQuote()
    },
    isBusy:()=>busy||Boolean(desk?.isBusy()),
    dispose(){
      leaving=true
      signer=null
      account=null
      unsubscribeWallet?.()
      controller.abort()
      clearInterval(refreshInterval)
      invalidateQuote()
    }
  }

}
