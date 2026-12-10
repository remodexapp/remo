import {formatUnits} from './vendor/ethers-6.17.0.js'

const day=86400
const clock=new Intl.DateTimeFormat('en-GB',{dateStyle:'medium',timeStyle:'medium',timeZone:'UTC'})
const date=value=>clock.format(Number(value)*1000)+' UTC'
const title=word=>word.charAt(0).toUpperCase()+word.slice(1)

function element(tag,text){
  const node=document.createElement(tag)
  if(text!=null)node.textContent=text
  return node
}
function timestampInput(value){
  return new Date(Number(value)*1000).toISOString().slice(0,19)
}

export function setupStrategies({root,signal,stock,chainId,inputs,api,checkedSigner,usd,orderState,finished,context,authorized,connect}){
  const $=id=>root.querySelector('#'+id)
  function notice(id,text,error=false){
    $(id).textContent=text
    $(id).dataset.error=String(error)
  }
  const form=$('strategy-form'), fields=form.elements
  let visible=false,busy=false,available=false,generation=0,refreshId=0,timer=null,plans=[],lastProbe=null
  let pending=null

  function storageKey(scope){
    return ['folio:daily',chainId,scope.market,...(scope.marketId?[scope.marketId]:[]),scope.owner,scope.agent,scope.version].join(':')
  }
  function scopeOnly(scope){
    const {stock,market,agent,owner}=scope
    return {stock,market,...(scope.marketId?{marketId:scope.marketId}:{}),agent,owner}
  }
  function setPending(request){
    const key=storageKey(context())
    if(request)sessionStorage.setItem(key,JSON.stringify(request))
    else sessionStorage.removeItem(key)
    pending=request
  }
  function scheduleTerms(expiry){
    const days=Number(fields.days.value)
    if(!/^\d{1,3}$/.test(fields.days.value) || days<1 || days>365)throw Error('Choose a duration from 1 to 365 days.')
    const now=Math.floor(Date.now()/1000)
    const start=fields.when.value==='now'?now:Math.floor(Date.parse(fields.start.value+'Z')/1000)
    if(!Number.isSafeInteger(start) || start<now)throw Error('Choose a future start time in UTC.')
    if(start+(days-1)*day>=expiry)throw Error('The last order must be scheduled before your agent authorization expires.')
    return {days:String(days),startAt:String(start)}
  }
  function preview(){
    const summary=$('strategy-plan-preview')
    let values
    try{values=inputs(form)}catch{
      $('strategy-value').textContent='—'
      summary.hidden=true
      return
    }
    $('strategy-value').textContent=usd(BigInt(values.lots)*BigInt(values.limitPriceMicros))
    try{
      const {days}=scheduleTerms(context()?.expiry ?? Infinity)
      const total=BigInt(values.lots)*BigInt(days)
      summary.textContent=days+' planned '+(days==='1'?'order':'orders')+' · '+total+' '+(total===1n?'lot':'lots')+' total'
      summary.hidden=false
    }catch{summary.hidden=true}
  }
  function controls(){
    const scheduled=fields.when.value==='scheduled'
    $('strategy-time').hidden=!scheduled
    fields.start.required=scheduled
    for(const input of form.querySelectorAll('input'))input.disabled=busy || Boolean(pending) || (input===fields.start && !scheduled)
    $('strategy-connect').hidden=authorized()
    $('strategy-connect').textContent=context()?'Manage agent authorization':'Set up trading agent'
    $('strategy-start').disabled=busy || !available || !authorized()
    $('strategy-start').textContent=pending?'Retry same start request':'Start strategy'
    $('strategy-refresh').disabled=busy || !context()
    for(const button of $('strategy-list').querySelectorAll('button[data-action]')){
      button.disabled=busy || (button.dataset.action==='resume' && (!authorized() || button.dataset.version!==context()?.version))
    }
    preview()
  }
  function drawRuns(plan){
    const details=element('details'), count=plan.runs.length
    details.dataset.runs=plan.id
    details.append(element('summary','Execution history ('+count+')'))
    const list=element('ol')
    for(const run of [...plan.runs].sort((a,b)=>Number(b.slot)-Number(a.slot))){
      const item=element('li'), order=run.order
      const status=order?orderState(order):title(run.state.replaceAll('-',' '))
      item.append(element('strong','Day '+run.slot+' · '+status),element('p',date(run.scheduledAt)))
      const reason=order?.reason && order.reason!=='OK'?order.reason:run.reason
      if(reason && reason!=='OK')item.append(element('p',reason))
      if(order?.settlement?.state==='included'){
        const {filled,price}=order.settlement
        item.append(element('p','Filled '+filled+' / '+plan.lots+' '+stock+(BigInt(filled)>0n?' at '+usd(price):'')))
      }
      if(order?.settlement?.txHash){
        const hash=order.settlement.txHash
        if(chainId===99901 && /^0x[0-9a-f]{64}$/i.test(hash)){
          const link=element('a','Settlement transaction')
          link.className='receipt-copy';link.href='https://elyscan.live/tx/'+hash;link.target='_blank';link.rel='noopener noreferrer'
          item.append(link)
        }else item.append(element('p',hash))
      }
      list.append(item)
    }
    details.append(list)
    return details
  }
  function render(){
    const container=$('strategy-list')
    const open=new Set([...container.querySelectorAll('details[open]')].map(el=>el.dataset.runs))
    const focus=document.activeElement?.closest('#strategy-list button,#strategy-list summary')
    const fragment=document.createDocumentFragment()
    for(const plan of plans){
      const card=element('article'),header=element('div'),actions=element('div')
      card.className='strategy-record';card.dataset.state=plan.state;card.dataset.id=plan.id
      header.className='strategy-heading';actions.className='strategy-actions'
      const inactive=plan.state==='active' && (!authorized() || context()?.version!==plan.version)
      header.append(element('h3',title(plan.side)+' '+plan.lots+' '+stock+' daily'),element('span',inactive?'Authorization inactive':title(plan.state)))
      card.append(header,element('p','Limit '+usd(plan.limitPriceMicros)+' · '+plan.days+' '+(plan.days==='1'?'day':'days')))
      const timing=element('p',plan.nextAt && plan.state==='active' && !inactive?'Next order · '+date(plan.nextAt):'First scheduled order · '+date(plan.startAt))
      timing.className='subtle';card.append(timing)
      if(plan.reason)card.append(element('p',plan.reason))
      if(plan.runs.length){
        const details=drawRuns(plan)
        details.open=open.has(plan.id)
        card.append(details)
      }
      if(['active','paused'].includes(plan.state)){
        const action=plan.state==='active'?'pause':'resume'
        const button=element('button',title(action)+' strategy')
        button.type='button';button.className='secondary';button.dataset.action=action;button.dataset.version=plan.version
        button.onclick=()=>changeState(action,plan)
        actions.append(button);card.append(actions)
      }
      fragment.append(card)
    }
    const focusId=focus?.closest('article')?.dataset.id
    container.replaceChildren(fragment)
    if(focusId)Array.from(container.querySelectorAll('article')).find(card=>card.dataset.id===focusId)?.querySelector(focus.tagName)?.focus({preventScroll:true})
    notice('strategy-history',plans.length?'':context()?'No strategies for this account and market.':'Open your trading account and pair its agent to view strategies.')
    controls()
  }
  async function reload(force=false){
    clearTimeout(timer)
    const scope=context(),seq=++refreshId
    if(!visible || document.hidden || !scope || busy)return
    let failure=''
    try{
      const {strategies}=await api('strategies',scopeOnly(scope))
      if(seq!==refreshId)return
      available=true;plans=strategies
      $('strategy-update').hidden=true
      if(pending && plans.some(plan=>plan.id===pending.id)){
        setPending(null)
        form.reset()
        notice('strategy-message','Strategy saved.')
      }
      render()
      const candidates=plans.flatMap(plan=>plan.runs).filter(run=>run.order && (force || !finished(run.order)))
      const offset=candidates.findIndex(run=>run.requestId===lastProbe)+1
      const queue=[...candidates.slice(offset),...candidates.slice(0,offset)].slice(0,4)
      for(const run of queue){
        if(seq!==refreshId || busy)break
        lastProbe=run.requestId
        try{
          const updated=await api('status',{...scopeOnly(scope),requestId:run.requestId})
          if(seq!==refreshId)return
          if(updated.requestId===run.requestId && updated.orderDigest===run.order.orderDigest)run.order=updated
        }catch(error){failure=error.message}
      }
      if(seq===refreshId && queue.length)render()
    }catch(error){
      if(seq===refreshId && error.message==='Unknown endpoint.'){
        available=false;controls()
        $('strategy-update').hidden=false
        failure='Restart your local agent with the updated tools to use strategies.'
      }else failure=error.message
    }
    finally{
      if(seq===refreshId && visible){
        if(failure)notice('strategy-history',failure,true)
        if(!document.hidden){
          const near=plans.some(plan=>plan.state==='active' && Number(plan.nextAt)*1000<Date.now()+30000)
          const awaiting=plans.some(plan=>plan.runs.some(run=>run.order && !finished(run.order)))
          timer=setTimeout(reload,(near || awaiting)?4500:30000)
        }
      }
    }
  }

  function restore(){
    pending=null
    if(!context())return
    try{pending=JSON.parse(sessionStorage.getItem(storageKey(context()))||'null')}catch{}
    if(!pending)return
    fields.side.value=pending.side;fields.lots.value=pending.lots;fields.days.value=pending.days
    fields.price.value=formatUnits(pending.limitPriceMicros,6)
    fields.when.value='scheduled';fields.start.value=timestampInput(pending.startAt)
    notice('strategy-message','Checking your previous start request.')
  }
  function newRequest(scope){
    const values=inputs(form)
    return {...scopeOnly(scope),version:scope.version,id:crypto.randomUUID(),...values,...scheduleTerms(scope.expiry)}
  }
  async function changeState(action,plan=null){
    const scope=context()
    if(busy || !scope || (action!=='pause' && !authorized()))return
    const token=generation
    busy=true;refreshId++;clearTimeout(timer);controls()
    try{
      if(action!=='pause')await checkedSigner()
      if(token!==generation || (action!=='pause' && !authorized()))return
      let request
      if(action==='start'){
        request=pending || newRequest(scope)
        setPending(request)
      }else request={...scopeOnly(scope),version:plan.version,id:plan.id}
      await api('strategy-'+action,request)
      if(token!==generation)return
      if(action==='start'){setPending(null);form.reset()}
      notice('strategy-message',{start:'Strategy started.',pause:'Future orders paused.',resume:'Future orders resumed.'}[action])
    }catch(error){
      if(token===generation){
        if(action==='start' && error.code==='STRATEGY_NOT_CREATED')setPending(null)
        notice('strategy-message',error.message,true)
      }
    }finally{
      busy=false;controls()
      if(visible)void reload()
    }
  }
  function reset(){
    generation++;refreshId++;clearTimeout(timer);lastProbe=null;plans=[];available=false
    $('strategy-update').hidden=true
    form.reset();notice('strategy-message','');restore();render()
    if(visible)void reload()
  }
  function setVisible(value){
    visible=value;refreshId++;clearTimeout(timer)
    if(visible){controls();if(context())void reload();else render()}
  }
  form.addEventListener('change',event=>{if(event.target.name==='when')controls()})
  form.oninput=preview
  form.onsubmit=e=>{e.preventDefault();void changeState('start')}
  $('strategy-refresh').onclick=()=>reload(true)
  $('strategy-connect').onclick=connect
  document.addEventListener('visibilitychange',()=>{
    refreshId++;clearTimeout(timer)
    if(visible && !document.hidden)void reload()
  },{signal})
  signal.addEventListener('abort',()=>{generation++;setVisible(false)},{once:true})
  return {controls,reset,setVisible,isBusy:()=>busy}
}
