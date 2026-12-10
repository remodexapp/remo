import {agentPairing,bridgeRead,finished,orderState,pairingKey} from './order-bridge.js'
import {formatUnits,parseUnits} from './vendor/ethers-6.17.0.js'
import {setupStrategies} from './strategies.js'
import {feeOnFilledNotional} from './holder-utility.js'

const same=(a,b)=>typeof a==='string' && typeof b==='string' && a.toLowerCase()===b.toLowerCase()
const usd=n=>formatUnits(BigInt(n),6).replace(/\.0$/,'')+' USDC'
const uint64Max=(1n<<64n)-1n
const hash=/^0x[\da-f]{64}$/i

function appendField(list,label,value) {
  if(value==null || value==='')return
  const row=document.createElement('div'),dt=document.createElement('dt'),dd=document.createElement('dd')
  dt.textContent=label
  if(value instanceof Node)dd.append(value)
  else dd.textContent=String(value)
  row.append(dt,dd)
  list.append(row)
}
function readSession(key) {
  try {return sessionStorage.getItem(key)}catch{return null}
}
function saveSession(key,value) {
  try {if(value===null)sessionStorage.removeItem(key);else sessionStorage.setItem(key,value)}catch{}
}

export function setupOrderDesk({root,signal,stock,chainId,market,marketId,checkedSigner,onAgent,refreshQuote,navigate}) {
  const $=id=>root.querySelector('#'+id)
  const ticket=$('ticket'), pairing=agentPairing(chainId)
  let credentials=null, info=null, account=null, submitting=false, binding=false, lastTicket=null
  let pairedCode=null, pairRequest=null, manualPairing=false
  let revision=0, historyRevision=0, cursor=null, timer=null, expiryTimer=null, pane=null, lastChecked=null
  let reference=null, checkingPrice=false, ticketEdit=0
  const rows=new Map()
  const current=()=>Boolean(account?.active && account.expiry>Date.now()/1000)
  const bound=()=>Boolean(current() && same(info?.owner,account.owner) && same(info?.agent,account.agent) && info.version===account.version)
  const ownHistory=()=>Boolean(info?.owner && same(info.owner,account?.owner))
  const scoped=marketId?{marketId}:{}
  function matchesVenue(claim){
    return claim?.stock===stock && claim.chainId===chainId && same(claim.market,market) &&
      (marketId?same(claim.marketId,marketId):claim.marketId===undefined)
  }
  function scope(){return {stock,market,...scoped,agent:info.agent,owner:account.owner}}
  function pendingKey(){
    return ['folio:order',chainId,market,...(marketId?[marketId]:[]),account.owner,account.version,info.agent].join(':')
  }
  function pendingRequest(){
    if(!ownHistory() || info.version!==account.version)return null
    const saved=readSession(pendingKey())
    return saved?JSON.parse(saved):null
  }
  function drawPending(){
    const request=pendingRequest()
    $('pending-order').hidden=!request || submitting
    if(!request)return
    $('pending-summary').textContent='Previous request: '+request.side+' '+request.lots+' '+stock+' at '+usd(request.limitPriceMicros)+'. Refresh activity to check its receipt.'
    $('restore-order').disabled=!bound()
  }
  function clearPending(key,id){
    const saved=readSession(key)
    if(saved && JSON.parse(saved).requestId===id)saveSession(key,null)
  }
  function notify(id,msg,error=false){
    $(id).textContent=msg
    $(id).dataset.error=String(error)
  }
  async function api(method,body,keys=credentials) {
    if(!keys)throw Error('Connect your local agent first.')
    const result=await bridgeRead(method,body,keys)
    if(marketId && !matchesVenue(result))throw Error('Agent response belongs to another stock market.')
    if(marketId && method!=='info' && (!same(result.owner,body.owner) || !same(result.agent,body.agent)))
      throw Error('Agent response belongs to another account.')
    return result
  }
  function priceMicros(value){
    if(!/^\d{1,20}(?:\.\d{1,6})?$/.test(value))throw Error('Enter a positive price with up to six decimal places.')
    const micros=parseUnits(value,6)
    if(micros===0n || micros>uint64Max)throw Error('Limit price is outside the market range.')
    return micros
  }
  function inputs(form=ticket){
    const {lots,price,side}=form.elements
    if(!/^[1-9]\d{0,19}$/.test(lots.value) || BigInt(lots.value)>uint64Max)throw Error('Enter a positive whole number of lots.')
    return {lots:lots.value,side:side.value,limitPriceMicros:String(priceMicros(price.value))}
  }
  function drawReference(){
    $('use-reference').disabled=submitting || reference===null
    const output=$('reference-difference')
    let message=''
    if(reference!==null){
      try {
        const difference=priceMicros(ticket.elements.price.value)-reference
        const magnitude=difference<0n?-difference:difference
        const hundredths=(magnitude*10000n+reference/2n)/reference
        const percent=hundredths===0n?'<0.01':formatUnits(hundredths,2).replace(/\.0$/,'')
        message=difference===0n?'At reference price':percent+'% '+(difference>0n?'above':'below')+' reference'
      } catch { /* Partial input has no comparison. */ }
    }
    output.textContent=message
    output.hidden=!message
  }
  function setReference(value){
    reference=value!==null && value>0n && value<=uint64Max?value:null
    drawReference()
  }
  function drawControls(){
    $('pairing').hidden=Boolean(info)
    $('pair-agent').disabled=pairRequest!==null
    $('bridge-help').hidden=Boolean(info)
    $('disconnect-agent').hidden=!info
    $('disconnect-agent').disabled=submitting||binding
    $('setup-agent').hidden=!info || bound()
    const eligible=current() && same(info?.agent,account.agent) && (!info.owner || same(info.owner,account.owner))
    $('bind-agent').hidden=!eligible || bound()
    $('bind-agent').disabled=binding||submitting
    $('send-order').disabled=!bound() || submitting || binding
    for(const input of ticket.querySelectorAll('input'))input.disabled=submitting
    drawReference()
    const buy=ticket.elements.side.value==='buy'
    $('send-order').textContent=submitting?'Sending order…':'Send '+(buy?'buy':'sell')+' order'
    $('bridge-details').replaceChildren()
    if(info){
      appendField($('bridge-details'),'Agent address',info.agent)
      if(info.owner)appendField($('bridge-details'),'Bound account',info.owner)
      const status=bound()?'Connected · Authorized for '+stock
        :!account?'Connected · Open your trading account'
        :!current()?'Connected · Authorization inactive'
        :!same(info.agent,account.agent)?'Connected · Account authorizes a different agent'
        :info.owner && !same(info.owner,account.owner)?'Connected · Bound to another account'
        :'Connected · Ready to bind'
      notify('bridge-state',status)
    }
    $('history-refresh').disabled=!ownHistory()
    drawPending()
    strategies.controls()
  }
  function valuePreview(){
    try {const v=inputs();$('ticket-value').textContent=usd(BigInt(v.lots)*BigInt(v.limitPriceMicros))}
    catch{$('ticket-value').textContent='—'}
    drawControls()
  }
  function validRow(row){return matchesVenue(row) && same(row.owner,account?.owner) && same(row.agent,info?.agent)}
  function renderHistory() {
    const lastOrder=rows.get(lastTicket)
    if(lastOrder){
      const reason=lastOrder.reason && lastOrder.reason!=='OK'?' · '+lastOrder.reason:''
      notify('ticket-state',orderState(lastOrder)+reason)
    }
    const open=new Set([...$('order-list').querySelectorAll('details[open]')].map(e=>e.dataset.id))
    const list=document.createDocumentFragment()
    for(const row of rows.values()){
      const entry=document.createElement('details'),summary=document.createElement('summary'),name=document.createElement('span'),badge=document.createElement('span'),details=document.createElement('dl')
      name.textContent=(row.side==='buy'?'Buy ':'Sell ')+row.lots+' '+stock+' at '+usd(row.limitPriceMicros)
      badge.textContent=orderState(row)
      entry.dataset.state=badge.textContent.toLowerCase()
      entry.dataset.id=row.requestId;entry.className='order-entry';entry.open=open.has(row.requestId)
      details.className='details'
      appendField(details,'Request',row.requestId)
      if(row.reason && row.reason!=='OK')appendField(details,'Reason',row.reason)
      appendField(details,'Order digest',row.orderDigest)
      appendField(details,'Batch',row.batchId)
      if(row.admissionReceipt){
        const download=document.createElement('button')
        download.type='button';download.className='receipt-copy';download.textContent='Download signed receipt'
        download.onclick=()=>{
          const object=URL.createObjectURL(new Blob([JSON.stringify(row.admissionReceipt,null,2)],{type:'application/json'}))
          const link=document.createElement('a')
          link.href=object;link.download='folio-'+stock.toLowerCase()+'-'+row.orderDigest+'.json';link.click()
          setTimeout(()=>URL.revokeObjectURL(object),1000)
        }
        appendField(details,'Admission',download)
      }
      if(row.settlement?.state==='included'){
        appendField(details,'Filled',row.settlement.filled+' / '+row.lots+' '+stock)
        if(BigInt(row.settlement.filled)>0n){
          appendField(details,'Fill price',usd(row.settlement.price))
          const rate=row.admissionReceipt?.body?.feeBps
          if(Number.isInteger(rate) && rate>=0 && rate<=10_000){
            const estimate=feeOnFilledNotional(row.settlement.filled,row.settlement.price,rate)
            appendField(details,'Estimated fee',usd(estimate)+' (not charged)')
          }
        }
      }
      const tx=row.settlement?.txHash || row.txHash
      if(hash.test(tx)){
        if(chainId===99901){
          const link=document.createElement('a');link.href='https://elyscan.live/tx/'+tx;link.target='_blank';link.rel='noopener noreferrer';link.className='receipt-copy';link.textContent=tx
          appendField(details,'Transaction',link)
        } else appendField(details,'Transaction',tx)
      }
      summary.append(name,badge);entry.append(summary,details);list.append(entry)
    }
    $('order-list').replaceChildren(list)
    $('more-orders').hidden=!cursor
    if(!rows.size) notify('history-state',ownHistory()?'No orders for this agent and market.':'Connect your agent and open its trading account to see orders.')
    else notify('history-state','')
  }
  function schedule(){
    clearTimeout(timer)
    if(!document.hidden && pane==='trade' && ownHistory() && [...rows.values()].some(r=>!finished(r)))timer=setTimeout(()=>loadHistory(false),4500)
  }
  async function loadHistory(append=false,verifyAll=false){
    const seq=++historyRevision
    clearTimeout(timer)
    if(!ownHistory()){rows.clear();cursor=null;renderHistory();return}
    const scoped=scope()
    try {
      const page=await api('history',{...scoped,limit:15,...(append && cursor?{cursor}:{})})
      if(seq!==historyRevision)return
      const fresh=page.orders.filter(validRow)
      if(append){for(const row of fresh)rows.set(row.requestId,row);cursor=page.nextCursor}
      else{
        const old=new Map(rows), connected=fresh.some(row=>old.has(row.requestId))
        rows.clear()
        for(const row of fresh)rows.set(row.requestId,row)
        if(connected)for(const [id,row] of old)if(!rows.has(id))rows.set(id,row)
        if(rows.size===fresh.length)cursor=page.nextCursor
      }
      renderHistory()
      const saved=pendingRequest()
      if(!submitting && saved && rows.has(saved.requestId)){
        clearPending(pendingKey(),saved.requestId)
        ticket.elements.lots.value='';ticket.elements.price.value=''
        valuePreview()
        notify('ticket-state','Previous request found in Order activity.')
      }
      const visible=[...rows.values()]
      const offset=lastChecked?visible.findIndex(row=>row.requestId===lastChecked)+1:0
      const queue=verifyAll?fresh:[...visible.slice(offset),...visible.slice(0,offset)].filter(row=>!finished(row)).slice(0,8)
      let failure=''
      for(const row of queue){
        if(seq!==historyRevision || document.hidden || pane!=='trade')return
        lastChecked=row.requestId
        let latest
        try{latest=await api('status',{...scoped,requestId:row.requestId})}
        catch(error){failure=error.message;continue}
        if(seq!==historyRevision)return
        if(validRow(latest))rows.set(latest.requestId,latest)
        renderHistory()
      }
      if(failure && seq===historyRevision)notify('history-state',failure,true)
    }catch(e){if(seq===historyRevision)notify('history-state',e.message,true)}
    finally{if(seq===historyRevision)schedule()}
  }
  function contextChanged(){
    revision++;historyRevision++;clearTimeout(timer);cursor=null;lastChecked=null;rows.clear()
    lastTicket=null
    notify('ticket-state','')
    strategies.reset()
    drawControls();renderHistory()
    if(ownHistory() && pane==='trade')void loadHistory()
  }
  function setPane(next){
    if(pane===next)return
    pane=next
    strategies.setVisible(pane==='strategies')
    if(pane==='trade')void loadHistory()
    else {historyRevision++;clearTimeout(timer)}
  }
  async function pair(code, entered=false){
    pairRequest?.abort()
    const request=pairRequest=new AbortController()
    manualPairing=entered
    const input=$('pair-code')
    notify('bridge-state','Connecting to your local agent…')
    drawControls()
    try {
      const keys=pairingKey(code)
      const next=await bridgeRead('info',{stock},keys,AbortSignal.any([request.signal,AbortSignal.timeout(20000)]))
      if(request.signal.aborted)return
      if(!matchesVenue(next) || !/^0x[\da-f]{40}$/i.test(next.agent))throw Error('This agent is configured for a different market or chain.')
      credentials=keys;info=next;pairedCode=code
      if(entered)pairing.set(code)
      input.value=''
      onAgent(info.agent);contextChanged()
    } catch(error) {
      if(request.signal.aborted)return
      if(error.status===401 && pairing.code===code)pairing.set(null)
      notify('bridge-state',error.name==='TimeoutError'?'The local agent did not respond in time. Try again.':error.message,true)
    } finally {
      if(pairRequest===request){pairRequest=null;manualPairing=false;drawControls()}
    }
  }
  function syncPairing(code){
    if(code && code===pairedCode)return
    pairRequest?.abort();pairRequest=null;manualPairing=false
    if(info){info=null;credentials=null;pairedCode=null;contextChanged()}
    if(code)void pair(code)
    else {notify('bridge-state','Agent disconnected');drawControls()}
  }
  $('pairing').onsubmit=e=>{
    e.preventDefault()
    if(!pairRequest)void pair($('pair-code').value.trim(),true)
  }
  $('disconnect-agent').onclick=()=>pairing.set(null)
  $('bind-agent').onclick=async()=>{
    if(binding || !info || !current())return
    const seq=revision, request={...scope(),version:account.version}
    binding=true;drawControls()
    try {
      await checkedSigner()
      if(seq!==revision)return
      const result=await api('bind',request)
      if(seq!==revision)return
      if(!same(result.agent,request.agent)||!same(result.owner,request.owner)||!matchesVenue(result)||result.version!==request.version)throw Error('Agent binding differs from the confirmed account.')
      info=result;contextChanged()
    }catch(e){if(seq===revision)notify('ticket-state',e.message,true)}
    finally{binding=false;drawControls()}
  }
  ticket.onsubmit=async e=>{
    e.preventDefault()
    if(submitting || !bound())return
    lastTicket=null
    const seq=revision
    let key, requestId
    try{
      const values=inputs(), request={...scope(),version:account.version,...values}
      key=pendingKey()
      const saved=readSession(key),prior=saved?JSON.parse(saved):null
      if(prior && (prior.side!==request.side || prior.lots!==request.lots || prior.limitPriceMicros!==request.limitPriceMicros)){
        throw Error('Check the previous request in Order activity or retry it with the original quantity and price.')
      }
      request.requestId=prior?.requestId || crypto.randomUUID()
      requestId=request.requestId
      ticketEdit++;submitting=true;drawControls()
      await checkedSigner()
      if(seq!==revision)return
      saveSession(key,JSON.stringify(request))
      if(!readSession(key))throw Error('Allow tab storage so this request can be recovered if the connection drops.')
      notify('ticket-state','Sending to your agent…')
      const row=await api('order',request)
      if(!validRow(row) || row.requestId!==request.requestId)throw Error('Unexpected order response. Refresh Order activity.')
      if(seq!==revision)return
      clearPending(key,requestId)
      lastTicket=row.requestId
      if(row.decision==='accepted'){
        ticket.elements.lots.value=''
        valuePreview()
      }
      historyRevision++;rows.delete(row.requestId)
      const old=[...rows];rows.clear();rows.set(row.requestId,row);for(const [id,v] of old)rows.set(id,v)
      renderHistory();void loadHistory()
    }catch(error){
      if(key && error.code==='NOT_SUBMITTED')clearPending(key,requestId)
      if(seq===revision)notify('ticket-state',error.message,true)
    }finally{submitting=false;drawControls()}
  }
  $('restore-order').onclick=()=>{
    const prior=pendingRequest()
    if(!prior)return
    ticket.elements.side.value=prior.side;ticket.elements.lots.value=prior.lots
    ticket.elements.price.value=formatUnits(prior.limitPriceMicros,6)
    valuePreview()
    notify('ticket-state','Restored. Sending will reuse the same request ID.')
  }
  $('separate-order').onclick=()=>{
    const prior=pendingRequest()
    if(!prior || !window.confirm('The previous order may still execute. Start a separate order?'))return
    clearPending(pendingKey(),prior.requestId)
    ticket.elements.lots.value='';ticket.elements.price.value='';valuePreview()
    notify('ticket-state','Enter the quantity and limit price for the separate order.')
  }
  $('history-refresh').onclick=()=>loadHistory(false,true)
  $('more-orders').onclick=()=>loadHistory(true)
  $('back-to-ticket').onclick=()=>{navigate('trade');document.getElementById('desk-heading').focus()}
  $('setup-agent').onclick=()=>navigate('account')
  $('use-reference').onclick=async()=>{
    if(submitting || checkingPrice || reference===null)return
    const edit=ticketEdit, previous=ticket.elements.price.value
    checkingPrice=true
    try {
      const mark=await refreshQuote()
      if(mark===null || mark!==reference || submitting || edit!==ticketEdit || ticket.elements.price.value!==previous)return
      ticket.elements.price.value=formatUnits(mark,6)
      ticket.elements.price.dispatchEvent(new Event('input',{bubbles:true}))
    } finally {checkingPrice=false}
  }
  ticket.addEventListener('input',()=>{ticketEdit++;lastTicket=null;notify('ticket-state','');valuePreview()})
  document.addEventListener('visibilitychange',()=>{if(document.hidden)clearTimeout(timer);else if(pane==='trade')void loadHistory()},{signal})
  function setAccount(next){
    const changed=account?.owner!==next?.owner || account?.version!==next?.version || account?.active!==next?.active || account?.agent!==next?.agent
    account=next
    clearTimeout(expiryTimer)
    if(current()){
      const remaining=account.expiry*1000-Date.now()
      if(remaining<2147483647)expiryTimer=setTimeout(drawControls,remaining+1)
    }
    if(changed && info)contextChanged()
    else drawControls()
  }
  const strategies=setupStrategies({root,signal,stock,chainId,inputs,api,checkedSigner,usd,orderState,finished,
    context:()=>ownHistory()?{...scope(),version:account.version,expiry:account.expiry}:null,
    authorized:bound, connect:()=>navigate(info && !bound() && !current()?'account':'trade')})
  renderHistory();drawControls()
  const stopPairingUpdates=pairing.subscribe(syncPairing)
  signal.addEventListener('abort',()=>{revision++;historyRevision++;clearTimeout(timer);clearTimeout(expiryTimer);pairRequest?.abort();stopPairingUpdates()},{once:true})
  if(pairing.code)void pair(pairing.code)
  return {setAccount,setReference,setPane,isBusy:()=>submitting||binding||manualPairing||strategies.isBusy()}
}
