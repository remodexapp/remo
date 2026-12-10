import {createOrderReceiptReader} from './order-receipt.js'
import {stockDecimals} from './stock-metadata.js'
import {Contract, getAddress, formatUnits} from './vendor/ethers-6.17.0.js'

const $ = id => document.getElementById(id)
const cash = value => formatUnits(value,6).replace(/\.0$/,'')
const when = seconds => new Date(Number(seconds)*1000).toLocaleString('en-US')

function fundingIssue(grant,balance,lots,price,symbol,decimals) {
  const spend = grant.buy ? lots*price : lots
  if (spend>grant.maxOrderSpend) return 'This order exceeds your per-order limit.'
  if (spend>grant.totalSpend-grant.spent-grant.reserved) return 'This order exceeds your remaining mandate budget.'
  if (grant.buy && spend>balance.quoteFree) return 'Deposit '+cash(spend-balance.quoteFree)+' more USDC for this order.'
  const needed=lots*10n**BigInt(decimals)
  if (!grant.buy && needed>balance.baseFree) return 'Deposit '+formatUnits(needed-balance.baseFree,decimals)+' more '+symbol+' for this order.'
  return ''
}

export async function startAutomation({venue,market,read,amount,run,transact,tab,account}) {
  const symbol=venue.stock, decimals=symbol==='EQUITY'?18:stockDecimals(symbol)
  const stock=value=>formatUnits(value,decimals).replace(/\.0$/,'')
  const budget=(value,buy)=>buy?cash(value)+' USDC':value+' '+symbol
  const address = getAddress(venue.pair.automation)
  const url = new URL(address.toLowerCase()+'.json',new URL(venue.manifest,document.baseURI))
  const response = await fetch(url,{cache:'no-store'})
  if (!response.ok) throw Error()
  const release = await response.json()
  if (release.chainId !== venue.chain || getAddress(release.market) !== address ||
      getAddress(release.targetMarket) !== getAddress(market.target) ||
      !/^0x[0-9a-f]+$/i.test(release.runtime) || await read.getCode(address) !== release.runtime) throw Error()
  const agent = new Contract(address,release.abi,read)
  if (getAddress(await agent.market()) !== getAddress(market.target)) throw Error()

  const form = $('automation-form'), authorize = $('automation-authorize'), cancel = $('automation-cancel')
  const submit = $('automation-submit')
  const deposit = $('automation-deposit'), preview = $('automation-value')
  let state, revision = 0, timer
  function previewOrder() {
    preview.hidden=true
    if (form.hidden || !state) return
    let lots, price
    try {
      lots=amount(form.elements.quantity.value,0,64)
      price=amount(form.elements.price.value,6,64)
    } catch { return }
    const issue=fundingIssue(state.grant,state.balance,lots,price,symbol,decimals)
    preview.textContent='Value at limit · '+cash(lots*price)+' USDC'+(issue ? '. '+issue : '')
    preview.hidden=false
  }
  form.addEventListener('input',previewOrder)
  function reset(clearInput=true) {
    ++revision
    clearTimeout(timer)
    state = null
    form.hidden = submit.hidden = cancel.hidden = authorize.hidden = deposit.hidden = preview.hidden = true
    if (clearInput) form.reset()
    $('automation-details').replaceChildren()
    $('automation-status').textContent = ''
  }
  function display(rows) {
    $('automation-details').replaceChildren(...rows.map(([label,value])=>{
      const row=document.createElement('div'), dt=document.createElement('dt'), dd=document.createElement('dd')
      dt.textContent=label
      if (label==='Transaction') {
        const item=document.createElement(venue.fork ? 'button' : 'a')
        item.textContent=value.slice(0,10)+'…'+value.slice(-8)
        item.title=value
        if (venue.fork) {
          item.type='button'
          item.className='receipt-copy'
          item.setAttribute('aria-label','Copy transaction hash')
          item.onclick=async()=>{
            try { await navigator.clipboard.writeText(value); item.textContent='Copied' }
            catch { dd.textContent=value }
          }
        } else {
          item.href='https://elyscan.live/tx/'+value
          item.target='_blank'
          item.rel='noopener noreferrer'
        }
        dd.append(item)
      } else dd.textContent=value
      row.append(dt,dd)
      return row
    }))
  }
  function visible() {
    return !document.hidden && location.hash.slice(1).split('/')[0] === 'market' && !$('automation-tab').hidden &&
      $('automation-tab').getAttribute('aria-pressed') === 'true'
  }
  const orderReceipt=createOrderReceiptReader({market,agent,read,deployed:release.block,cash,symbol})
  async function update(owner,block,knownBalance) {
    if (!visible()) { clearTimeout(timer); return }
    const seq = ++revision
    let interval=60000
    clearTimeout(timer)
    if (!owner) { reset(); $('automation-status').textContent=venue.pair.legacyExitsOnly && !venue.fork ? 'Connect your wallet to view queued instructions.' : 'Connect your wallet to set an instruction.'; return }
    try {
      block ??= await read.getBlock('latest')
      const at={blockTag:block.number}
      const [latest,grant,balance] = await Promise.all([
        agent.latestInstruction(owner,at),market.mandateOf(owner,address,at),knownBalance ?? market.balanceOf(owner,at)
      ])
      const task=latest ? await agent.instructions(latest,at) : null
      let receipt, queuedReason
      if (task?.state===2n) receipt=await orderReceipt(latest,task,block)
      if (task?.state===1n && task.version===grant.version && task.expiry>BigInt(block.timestamp)) {
        try {
          const [floor,ceiling]=await market.oraclePriceBand(at)
          if (floor>ceiling || (task.buy ? task.limitPrice<floor : task.limitPrice>ceiling)) queuedReason='Waiting for the price range'
        } catch { queuedReason='Waiting for a valid price' }
      }
      if (seq!==revision || account()!==owner) return
      const active=grant.expiry>BigInt(block.timestamp)
      const queued=task?.state===1n && task.version===grant.version && task.expiry>BigInt(block.timestamp)
      if (queued || receipt?.status==='Submitted') interval=12000
      const rows=[['Mandate',active ? (grant.buy ? 'Buy '+symbol : 'Sell '+symbol) : 'No active mandate']]
      if (!active || grant.buy) rows.push(['Available USDC',cash(balance.quoteFree)+' USDC'])
      if (!active || !grant.buy) rows.push(['Available '+symbol,stock(balance.baseFree)+' '+symbol])
      if (active) rows.push(['Per order',budget(grant.maxOrderSpend,grant.buy)],['Mandate remaining',budget(grant.totalSpend-grant.spent-grant.reserved,grant.buy)],['Expires',when(grant.expiry)])
      if (task) {
        const status = task.state===2n ? (receipt?.status || 'Submitted') : task.state===3n ? 'Cancelled' :
          task.version!==grant.version ? 'Mandate changed' : !queued ? 'Expired' : queuedReason || 'Queued'
        rows.push(['Instruction #'+latest,status],['Order',(task.buy?'Buy ':'Sell ')+task.lots+' '+symbol+' at a limit of '+cash(task.limitPrice)+' USDC'])
        if (task.state===2n) rows.push(['Market order','Batch '+task.epoch+' · Order '+task.orderId])
        if (receipt?.fill) rows.push(['Fill',receipt.fill])
        if (receipt?.hash) rows.push(['Transaction',receipt.hash])
      }
      display(rows)
      const canSubmit = queued && !queuedReason
      state={owner,latest,version:grant.version,queued,active,canSubmit,grant,balance}
      deposit.hidden=false
      deposit.textContent=active ? (grant.buy ? 'Deposit USDC' : 'Deposit '+symbol) : 'Deposit funds'
      authorize.hidden=false
      authorize.textContent=active ? 'Manage mandate' : 'Set agent mandate'
      form.hidden=!active || queued
      previewOrder()
      form.querySelector('button').textContent=grant.buy ? 'Queue buy order' : 'Queue sell order'
      cancel.hidden=!queued
      submit.hidden=!canSubmit
      $('automation-status').textContent=form.hidden || (venue.pair.legacyExitsOnly && !venue.fork) ? '' : 'Sign once to queue this order for automatic submission.'
    } catch {
      if (seq!==revision) return
      reset(false)
      interval=12000
      $('automation-status').textContent='Could not read your instruction. Retrying…'
    }
    if (visible() && account()===owner) timer=setTimeout(()=>update(account()),interval)
  }
  deposit.onclick=()=>{
    if (!state || state.owner!==account()) return
    const funds=$('funds-form')
    funds.elements.action.value='deposit'
    funds.elements.action.dispatchEvent(new Event('change'))
    funds.elements.asset.value=state.active && !state.grant.buy ? 'base' : 'quote'
    funds.elements.amount.value=''
    tab('account')
    funds.elements.amount.focus()
  }
  authorize.onclick=()=>{
    if (!state || state.owner!==account()) return
    const mandate=$('mandate-form'), fields=mandate.elements
    mandate.reset()
    fields.agent.value=address
    fields.agent.dispatchEvent(new Event('input'))
    if (state.active) {
      const grant=state.grant
      fields.permission.value=grant.buy ? 'buy' : 'sell'
      fields.per.value=grant.buy ? cash(grant.maxOrderSpend) : String(grant.maxOrderSpend)
      fields.total.value=grant.buy ? cash(grant.totalSpend) : String(grant.totalSpend)
      const expiry=new Date(Number(grant.expiry)*1000)
      if (Number.isFinite(expiry.getTime())) {
        const local=new Date(expiry.getTime()-expiry.getTimezoneOffset()*60000)
        fields.expiry.value=local.toISOString().slice(0,19)
      }
    }
    fields.permission.dispatchEvent(new Event('change'))
    tab('mandate')
    $('inspect-grant').click()
    fields.permission.focus()
  }
  form.onsubmit=e=>{
    e.preventDefault()
    const shown=state
    if (!shown?.active || shown.queued || shown.owner!==account()) return
    const values=new FormData(form)
    run(async ()=>{
      const lots=amount(values.get('quantity'),0,64), price=amount(values.get('price'),6,64)
      const block=await read.getBlock('latest')
      const at={blockTag:block.number}
      const [grant,balance]=await Promise.all([market.mandateOf(shown.owner,address,at),market.balanceOf(shown.owner,at)])
      if (grant.version!==shown.version || account()!==shown.owner) throw Error('Mandate changed. Review it again.')
      if (grant.expiry<=BigInt(block.timestamp)) throw Error('Your mandate has expired.')
      const issue=fundingIssue(grant,balance,lots,price,symbol,decimals)
      if (issue) throw Error(issue)
      await transact(agent,'queue',[shown.latest,shown.version,grant.buy,lots,price],'Confirm this one-time instruction in your wallet.')
      form.reset()
    })
  }
  submit.onclick=()=>{
    const shown=state
    if (shown?.canSubmit && shown.owner===account()) run(()=>transact(agent,'execute',[shown.latest],'Confirm order submission in your wallet.'))
  }
  cancel.onclick=()=>{
    const shown=state
    if (shown?.queued && shown.owner===account()) run(()=>transact(agent,'cancel',[shown.latest],'Confirm instruction cancellation in your wallet.'))
  }
  $('automation-tab').hidden=false
  return {update,reset}
}
