import {stockDecimals} from './stock-metadata.js'
import {BrowserProvider, Contract, JsonRpcProvider, formatUnits, getAddress, parseUnits, ZeroAddress} from './vendor/ethers-6.17.0.js'

import {getWalletSession, subscribeWallet, openWalletChooser, switchWalletChain} from './wallet-session.js'

const $ = id => document.getElementById(id)
let chain, rpc, venue, read, stockUnits, cashUnits, baseDecimals=18
const tokenAbi = ['function allowance(address,address) view returns (uint256)','function balanceOf(address) view returns (uint256)','function approve(address,uint256) returns (bool)']
const fields = form => Object.fromEntries(new FormData(form).entries())
const short = address => address.slice(0,8) + '…' + address.slice(-5)
const cash = value => formatUnits(value,6).replace(/\.0$/,'')
const equity = value => formatUnits(value,baseDecimals).replace(/\.0$/,'')
const stamp = seconds => new Date(Number(seconds)*1000).toLocaleString('en-US')
let config, market, account, busy = false, displayedEpoch, request = 0
let trackedAgent, viewedGrant, grantSequence = 0
let settlementReady = false, cutoffTimer, automation, wallet, actionWallet
let guidedTab
function message(value, error=false) {
  $('trade-status').textContent = value
  $('trade-status').dataset.error = String(error)
}
function details(node, entries) {
  node.replaceChildren(...entries.map(([key,value]) => {
    const row = document.createElement('div'), dt = document.createElement('dt'), dd = document.createElement('dd')
    dt.textContent = key
    dd.textContent = String(value)
    row.append(dt,dd)
    return row
  }))
}
function formatError(error) {
  if (error.code === 4001 || error.code === 'ACTION_REJECTED') return 'Wallet request cancelled.'
  let failure = error.revert?.name
  try { failure ??= market.interface.parseError(error.data || error.info?.error?.data)?.name } catch {}
  const reasons = {InstructionChanged:'This instruction changed. Review the latest order and try again.',
    ExistingInstruction:'Cancel your queued instruction before creating another.',NotQueued:'This instruction is no longer queued.',
    MandateChanged:'Your mandate changed or expired.',InsufficientFunding:'Check your available balance and mandate limits.',
    Unauthorized:'This wallet has no valid mandate for this order.',CapExceeded:'Order exceeds the spending limit.',
    WindowClosed:'This batch is closed. Settle it before placing another order.',WindowOpen:'The batch is still accepting orders.',
    StaleEpoch:'The batch changed. Review the current batch and try again.',InsufficientBalance:'Available trading balance is too low.',
    CustodyShortfall:'The market has insufficient token backing for this operation.',BookFull:'The batch is full.',InvalidMandate:'Check the agent, limits and expiry.',UnknownOrder:'This order is no longer open.'}
  return reasons[failure] || error.shortMessage || error.message || 'Request failed.'
}
function amount(text, decimals, bits=256) {
  if (!/^\d+(?:\.\d+)?$/.test(text) || ((text.split('.')[1] || '').length > decimals)) throw Error('Enter a positive amount with up to ' + decimals + ' decimal places.')
  const value = parseUnits(text,decimals)
  if (value <= 0n || value >= (1n << BigInt(bits))) throw Error('Amount is outside the permitted range.')
  return value
}
function address(text) {
  let value
  try { value = getAddress(text.trim()) } catch {}
  if (!value || value === ZeroAddress) throw Error('Enter a valid nonzero wallet address.')
  return value
}
function tab(view) {
  guidedTab=null
  document.querySelectorAll('[data-tab]').forEach(b => b.setAttribute('aria-pressed',String(b.dataset.tab === view)))
  document.querySelectorAll('[data-view]').forEach(panel => { panel.hidden = panel.dataset.view !== view })
}
function clearGrant() {
  grantSequence++
  viewedGrant = null
  trackedAgent = null
  $('mandate-details').replaceChildren()
  $('revoke').hidden = true
  $('session-binding').hidden = true
  $('session-command').value = ''
}
async function inspectGrant() {
  if (!account) throw Error('Connect the account owner’s wallet first.')
  const seq = ++grantSequence
  const agent = address($('mandate-form').elements.agent.value)
  const block = await read.getBlock('latest')
  const at = {blockTag:block.number}
  const [grant, agentCode] = await Promise.all([market.mandateOf(account,agent,at),read.getCode(agent,block.number)])
  if (seq !== grantSequence) return
  trackedAgent = agent
  viewedGrant = grant
  const unit = grant.buy ? cashUnits : stockUnits
  const unitValue = value => (grant.buy ? cash(value) : String(value)) + unit
  const active = grant.expiry > BigInt(block.timestamp)
  const rows = grant.expiry ? [['Status',active ? 'Active' : 'Expired'],['Grant version',grant.version],['Permission',grant.buy ? 'Buy' : 'Sell'],['Per order',unitValue(grant.maxOrderSpend)],
    ['Total limit',unitValue(grant.totalSpend)],['Spent',unitValue(grant.spent)],['Reserved',unitValue(grant.reserved)],['Expires',stamp(grant.expiry)]] : [['Status',grant.version ? 'Revoked' : 'No grant']]
  details($('mandate-details'),rows)
  $('revoke').hidden = !grant.expiry
  const bindable = !venue.pair?.legacyExitsOnly && active && agentCode === '0x' && agent !== account && !venue.fork && chain === 99901
  $('session-binding').hidden = !bindable
  $('session-command').value = bindable ? 'node tools/session_agent.mjs bind --owner ' + account + ' --version ' + grant.version + (venue.stock === 'NVDA' ? '' : ' --stock ' + venue.stock) : ''
  $('copy-session').textContent = 'Copy command'
}
function canWrite() {
  document.querySelectorAll('.trade-action').forEach(b => { b.disabled = busy || !account })
  $('connect').disabled = busy || (venue.fork && !!account)
  $('settle').disabled = busy || !account || !settlementReady
}
function requireWallet(selected) {
  if (!selected?.provider || !selected.account) throw Error('Connect your wallet to the market.')
  if (selected !== wallet || !account || selected.chainId !== chain) throw Error('Your wallet network or account changed. Review the action again.')
}
async function verifyAccount(selected) {
  requireWallet(selected)
  const [network, accounts] = await Promise.all([
    selected.provider.request({method:'eth_chainId'}),
    selected.provider.request({method:'eth_accounts'})
  ])
  requireWallet(selected)
  if (Number(network) !== chain || accounts[0]?.toLowerCase() !== selected.account.toLowerCase())
    throw Error('Your wallet network or account changed. Review the action again.')
}
async function verifiedSigner(selected) {
  await verifyAccount(selected)
  const provider = new BrowserProvider({request:async args => {
    // getSigner may request permission again if the account disappears mid-operation.
    if (args.method === 'eth_requestAccounts') throw Error('Choose your wallet again to continue.')
    if (args.method === 'eth_sendTransaction') {
      await verifyAccount(selected)
      requireWallet(selected)
    }
    return selected.provider.request(args)
  }})
  const signing = await provider.getSigner(selected.account)
  const code = await provider.send('eth_getCode',[config.market,'latest'])
  if (code !== config.runtime) throw Error('The wallet is connected to a different market deployment.')
  requireWallet(selected)
  return signing
}
async function transact(contract,method,args,prompt) {
  const selected = actionWallet
  const signing = await verifiedSigner(selected)
  requireWallet(selected)
  message(prompt)
  const tx = await contract.connect(signing)[method](...args,{chainId:chain})
  message('Submitted · ' + tx.hash)
  let receipt
  try { receipt = await tx.wait(1,60000) } catch (error) {
    if (error.code === 'TIMEOUT') throw Error('Confirmation pending · ' + tx.hash)
    throw error
  }
  if (!receipt || receipt.status !== 1) throw Error('Transaction not confirmed. Hash ' + tx.hash)
  if (selected !== wallet) throw Error('Transaction confirmed for the previous wallet session · ' + tx.hash)
  message('Confirmed · ' + tx.hash)
  return receipt
}
async function run(action) {
  if (busy) return
  busy = true
  actionWallet = wallet
  canWrite()
  try { await action() } catch(error) { message(formatError(error),true) }
  finally {
    try { await refresh(); if (trackedAgent && viewedGrant) await inspectGrant() }
    catch(error) { message('Could not refresh market data. ' + formatError(error),true) }
    actionWallet = null
    busy = false
    canWrite()
  }
}
function useWallet(session) {
  const nextAccount = session?.account ? getAddress(session.account) : null
  if (wallet && wallet.provider === session?.provider && wallet.account === nextAccount && wallet.chainId === session?.chainId) return
  const previousAccount = account
  wallet = {provider:session?.provider, account:nextAccount, chainId:session?.chainId}
  const wrongChain = nextAccount && wallet.chainId !== chain
  account = wrongChain ? null : nextAccount
  const control = $('connect')
  control.textContent = wrongChain ? 'Switch to ' + venue.name : account ? short(account) : venue.fork ? 'Connect local wallet' : 'Connect wallet'
  control.title = wrongChain ? 'Switch the selected wallet to ' + venue.name : account ? (session.name || 'Wallet') + ' · ' + account : ''
  const ownerField = $('order-form').elements.owner
  if (!ownerField.value || ownerField.value === previousAccount) ownerField.value = account || ''
  request++
  clearGrant()
  guidedTab = null
  automation?.reset()
  $('my-orders').hidden = true
  $('order-history').replaceChildren()
  $('orders').querySelectorAll('.trade-action').forEach(button => button.remove())
  details($('account-details'),[['Wallet',wrongChain ? 'Switch to ' + venue.name : account ? short(account) : 'Disconnected']])
  canWrite()
}
async function connectLocalFork() {
  const provider = {request:({method,params=[]}) => read.send(method,params)}
  const [owner] = await provider.request({method:'eth_accounts'})
  if (!owner) throw Error('The local fork has no available wallet.')
  useWallet({provider, account:owner, chainId:chain, name:'Local fork'})
}
function walletControl() {
  if (venue.fork) return run(connectLocalFork)
  const session = getWalletSession()
  if (session?.account && session.chainId !== chain) return run(() => switchWalletChain(chain))
  openWalletChooser()
}
async function refresh() {
  const seq = ++request
  const block = await read.getBlock('latest')
  if (!block) throw Error('The market network is unavailable.')
  const at = {blockTag:block.number}
  const topics = ['BatchCleared','OrderSubmitted','OrderVoided','OrderFilled'].map(name => market.interface.getEvent(name).topicHash)
  const [epoch,close,n,preview,balance] = await Promise.all([
    market.epoch(at),market.closesAt(at),market.orderCount(at),market.preview(at),
    account ? market.balanceOf(account,at) : null])
  const orders = await Promise.all(Array.from({length:Number(n)},(_,i) => market.getOrder(i,at)))
  if (seq !== request) return
  automation?.update(account,block,balance)
  displayedEpoch = epoch
  const secondsLeft = Number(close) - block.timestamp
  const idle = n === 0n && secondsLeft <= 0
  settlementReady = n > 0n && secondsLeft <= 0
  clearTimeout(cutoffTimer)
  if (n > 0n && !document.hidden && location.hash.slice(1).split('/')[0] === 'market') {
    const delay = secondsLeft > 0 ? secondsLeft + 1 : 8
    cutoffTimer = setTimeout(() => {
      if (!document.hidden && location.hash.slice(1).split('/')[0] === 'market') refresh().catch(e => message(formatError(e),true))
    },delay * 1000)
  }
  details($('batch-details'),[['Batch',epoch],['Cutoff',idle ? 'Starts with next order' : stamp(close)],['Status',!idle && BigInt(block.timestamp) >= close ? 'Ready to settle' : 'Accepting orders'],
    ['Matched if settled now',preview.matchedLots + stockUnits],['Clearing price',preview.matchedLots ? cash(preview.price) + cashUnits : '—']])
  details($('account-details'),balance ? [['Available cash',cash(balance.quoteFree) + cashUnits],['Reserved cash',cash(balance.quoteLocked) + cashUnits],
    ['Available stock',equity(balance.baseFree) + stockUnits],['Reserved stock',equity(balance.baseLocked) + stockUnits]] : [['Wallet',wallet?.account ? 'Switch to ' + venue.name : 'Disconnected']])
  $('orders').replaceChildren()
  for (const o of orders.filter(o => o.open)) {
    const row = document.createElement('div')
    row.append('Order ' + o.id + ' · ' + (o.buy ? 'Buy ' : 'Sell ') + o.lots + stockUnits + ' at ' + cash(o.limitPrice) + cashUnits)
    if (account && [o.agent,o.owner].some(a => a.toLowerCase() === account.toLowerCase())) {
      const cancel = document.createElement('button')
      cancel.className = 'secondary trade-action'
      cancel.textContent = 'Cancel'
      cancel.onclick = () => run(() => transact(market,'cancelOrder',[epoch,o.id],'Confirm cancellation in your wallet.'))
      row.append(cancel)
    }
    $('orders').append(row)
  }
  if (!$('orders').childElementCount) $('orders').textContent = 'No open orders.'
  $('my-orders').hidden = !account
  canWrite()
  let logs
  try {
    logs = await read.getLogs({address:config.market,topics:[topics],fromBlock:Math.max(config.block,block.number-9999),toBlock:block.number})
  } catch {
    if (seq === request) {
      $('order-history').textContent = 'Order history unavailable.'
      $('settlements').textContent = 'Settlement history unavailable.'
    }
    return
  }
  if (seq !== request) return
  const settlements = [], mine = [], cleared = new Map(), voided = new Map(), filled = new Map(), fillsByTx = new Map()
  for (const log of logs) {
    const event = market.interface.parseLog(log)
    const args = event.args
    const key = args.epochId + '/' + args.id
    if (event.name === 'OrderFilled') {
      filled.set(key,{args,log})
      if (!fillsByTx.has(log.transactionHash)) fillsByTx.set(log.transactionHash,[])
      fillsByTx.get(log.transactionHash).push(event)
    } else if (event.name === 'OrderVoided') voided.set(key,log)
    else if (event.name === 'BatchCleared') {
      cleared.set(String(args.epochId),log)
      settlements.unshift({event:{args,blockNumber:log.blockNumber,transactionHash:log.transactionHash},fills:fillsByTx.get(log.transactionHash) || []})
    } else if (account && [args.owner,args.agent].some(a => a.toLowerCase() === account.toLowerCase())) {
      mine.unshift({args,log,key})
    }
  }
  $('order-history').replaceChildren()
  for (const {args,log,key} of mine.slice(0,20)) {
    const fill = filled.get(key), cancelled = voided.get(key), settlement = cleared.get(String(args.epochId))
    const status = fill ? (fill.args.lots === args.lots ? 'Filled' : 'Partially filled') : cancelled ? 'Cancelled' : settlement ? 'Unfilled' : 'Open'
    const box = document.createElement('details'), summary = document.createElement('summary'), info = document.createElement('p')
    summary.textContent = 'Batch ' + args.epochId + ' · Order ' + args.id + ' · ' + status
    info.textContent = (args.buy ? 'Buy ' : 'Sell ') + args.lots + ' at limit ' + cash(args.limitPrice) + cashUnits + ' · Submitted ' + log.transactionHash
    box.append(summary,info)
    if (cancelled || settlement || fill) {
      const result = document.createElement('p')
      result.textContent = (fill ? fill.args.lots + ' filled at ' + cash(fill.args.price) + cashUnits : status) + ' · ' + (fill?.log || cancelled || settlement).transactionHash
      box.append(result)
    }
    $('order-history').append(box)
  }
  if (!mine.length && account) $('order-history').textContent = 'No recent orders for this wallet.'
  $('settlements').replaceChildren()
  for (const {event,fills} of settlements.slice(0,6)) {
    const row = document.createElement('div')
    const summary = document.createElement('details')
    const title = document.createElement('summary')
    title.textContent = 'Batch ' + event.args.epochId + ' · ' + event.args.matchedLots + stockUnits +
      (event.args.matchedLots ? ' at ' + cash(event.args.price) + cashUnits : '')
    summary.append(title)
    for (const fill of fills) {
      const line = document.createElement('p')
      line.textContent = 'Order ' + fill.args.id + ' · ' + (fill.args.buy ? 'Buy ' : 'Sell ') + fill.args.lots + ' · ' + fill.args.owner
      summary.append(line)
    }
    const reference = document.createElement('p')
    reference.textContent = 'Block ' + event.blockNumber + ' · ' + event.transactionHash
    summary.append(reference)
    row.append(summary)
    $('settlements').append(row)
  }
  if (!settlements.length) $('settlements').textContent = 'No recent settlements.'
  canWrite()
}
function submit(form,action) {
  $(form).addEventListener('submit',event => {
    event.preventDefault()
    const values = fields(event.currentTarget)
    run(() => action(values))
  })
}
export async function start(selectedVenue) {
  venue = selectedVenue
  baseDecimals=venue.stock==='EQUITY'?18:stockDecimals(venue.stock)
  chain = venue.chain
  rpc = venue.rpc
  stockUnits = ' ' + venue.stock
  cashUnits = ' ' + venue.cash
  const exitsOnly = !venue.fork && venue.pair?.legacyExitsOnly === true
  $('pair').textContent = venue.stock + ' / ' + venue.cash
  const fundingAssets=$('funds-form').elements.asset.options
  for (const option of fundingAssets) option.textContent=option.value==='base' ? venue.stock : venue.cash
  if (exitsOnly) {
    document.querySelector('[data-view="mandate"] h2').textContent='Revoke agent access'
    document.querySelector('[data-view="mandate"] .subtle').hidden=true
    document.querySelector('[data-view="mandate"] a').hidden=true
    const mf=$('mandate-form')
    for(const item of mf.children) if (!item.contains(mf.elements.agent)) item.hidden=true
    $('order-form').hidden=true
    $('funds-form').elements.action.querySelector('[value="deposit"]')?.remove()
    $('funds-form').querySelector('button').textContent = 'Withdraw'
    $('funds-form').elements.action.closest('label').hidden = true
    const exits = {account:'Withdraw',mandate:'Agent access',automation:'Instructions',order:'Orders',batches:'Settlement'}
    for (const button of document.querySelectorAll('[data-tab]')) button.querySelector('span').textContent = exits[button.dataset.tab]
    document.querySelector('[data-view="account"] h2').textContent = 'Withdraw funds'
    document.querySelector('[data-view="automation"] h2').textContent = 'Queued instructions'
    document.querySelector('[data-view="order"] h2').textContent = 'Existing orders'
    document.body.classList.add('legacy-exits')
  }
  const initialView = new URLSearchParams(location.search).get('view')
  if (initialView === 'session') tab('mandate')
  if (initialView === 'automation' && venue.pair?.automation) tab('automation')
  $('legacy-tabs').hidden = false
  for (const button of $('legacy-tabs').querySelectorAll('[data-tab]')) {
    button.onclick = () => {
      tab(button.dataset.tab)
      if (!$('market-controls').disabled) refresh().catch(error => message(formatError(error), true))
    }
  }
  $('market-controls').disabled = true
  $('market-controls').hidden = false
  message('Loading market…')
  read = new JsonRpcProvider(rpc, undefined, {cacheTimeout:-1})
  const response = await fetch(venue.manifest,{cache:'no-store'})
  if (!response.ok) { $('connect').hidden = true; throw Error('Market deployment unavailable.') }
  config = await response.json()
  const [networkId, runtime] = await Promise.all([read.send('eth_chainId',[]), read.getCode(config.market)])
  if (config.chainId !== chain || Number(networkId) !== chain || runtime !== config.runtime)
    throw Error('Deployment does not match the running chain.')
  market = new Contract(config.market,config.abi,read)
  const [base,quote,baseOracle,quoteOracle] = await Promise.all([
    market.base(), market.quote(), venue.pair && market.baseUsdFeed(), venue.pair && market.quoteUsdFeed()
  ])
  if (getAddress(config.base) !== base || getAddress(config.quote) !== quote) throw Error('Market asset addresses do not match the deployment.')
  if (venue.pair) {
    const pair = venue.pair
    if (getAddress(pair.deployment) !== getAddress(config.market) || getAddress(pair.stock) !== base ||
        getAddress(pair.cash) !== quote || getAddress(pair.stockUsd) !== baseOracle || getAddress(pair.cashUsd) !== quoteOracle)
      throw Error('Deployed market does not match the registered assets and feeds.')
  }
  $('connect').hidden = false
  $('deployment').textContent = 'Market ' + short(config.market)
  $('deployment').title = config.market
  $('connect').onclick = walletControl
  $('refresh').onclick = () => run(async () => { message('') })
  $('funds-form').elements.action.addEventListener('change', e => { $('funds-form').querySelector('button').textContent = e.target.value === 'deposit' ? 'Deposit' : 'Withdraw' })
  if (venue.pair?.automation) {
    try {
      const module = await import('./automation.js?v=571fd5223992')
      const openSetup=view=>{ tab(view); guidedTab=view }
      automation = await module.startAutomation({venue,market,read,amount,run,transact,tab:openSetup,account:()=>account})
    } catch {
      $('automation-tab').hidden = false
      $('automation-status').textContent = 'Could not verify the automation contract. Reload to try again.'
    }
  }
  submit('funds-form',async v => {
    const owner=account
    if (exitsOnly && v.action !== 'withdraw') throw Error('Open the trading desk to deposit.')
    const isBase = v.asset === 'base', value = amount(v.amount,isBase ? baseDecimals : 6)
    if (v.action === 'deposit') {
      const token = new Contract(isBase ? config.base : config.quote,tokenAbi,read)
      if (await token.balanceOf(account) < value) throw Error('Wallet balance is too low for this deposit.')
      if (await token.allowance(account,config.market) < value) await transact(token,'approve',[config.market,value],'Approve the deposit amount in your wallet.')
    }
    if (account!==owner) throw Error('Your wallet account changed. Review the amount again.')
    await transact(market,v.action,[isBase,value],'Confirm the ' + v.action + ' in your wallet.')
    if (guidedTab==='account' && v.action==='deposit' && account===owner && location.hash.slice(1).split('/')[0] === 'market') {
      automation.reset(false)
      tab('automation')
    }
  })
  const mandateForm = $('mandate-form')
  mandateForm.elements.permission.addEventListener('change',e => {
    const unit = e.target.value === 'buy' ? venue.cash : venue.stock
    $('per-label').textContent = 'Per-order limit · ' + unit
    $('total-label').textContent = 'Total limit · ' + unit
  })
  mandateForm.elements.permission.dispatchEvent(new Event('change'))
  mandateForm.elements.agent.addEventListener('input',clearGrant)
  $('copy-session').onclick = async () => {
    const input = $('session-command')
    if (!input.value || $('session-binding').hidden) return
    try { await navigator.clipboard.writeText(input.value); $('copy-session').textContent = 'Copied' }
    catch { input.focus(); input.select() }
  }
  $('inspect-grant').onclick = () => inspectGrant().catch(e => message(formatError(e),true))
  submit('mandate-form',async v => {
    if(exitsOnly) throw Error('Open the trading desk to authorize an agent.')
    const owner=account
    const agent = address(v.agent), buy = v.permission === 'buy'
    if (agent === owner) throw Error('Enter a separate public address for the agent.')
    const per = amount(v.per,buy ? 6 : 0,128), total = amount(v.total,buy ? 6 : 0,128)
    const expiry = Math.floor(new Date(v.expiry).getTime()/1000)
    if (!Number.isSafeInteger(expiry) || expiry <= (await read.getBlock('latest')).timestamp) throw Error('Choose a future expiry.')
    if (total < per) throw Error('Total limit must cover the per-order limit.')
    await transact(market,'setMandate',[agent,buy,expiry,per,total],'Confirm the mandate in your wallet.')
    if (guidedTab==='mandate' && account===owner && location.hash.slice(1).split('/')[0] === 'market' && agent.toLowerCase()===venue.pair?.automation?.toLowerCase()) {
      automation.reset()
      tab('automation')
    } else if (account===owner) await inspectGrant()
  })
  $('revoke').onclick = () => run(() => transact(market,'revokeMandate',[address(mandateForm.elements.agent.value)],'Confirm revocation in your wallet.'))
  submit('order-form',async v => {
    if(exitsOnly) throw Error('Open the trading desk to submit orders.')
    const owner = address(v.owner), buy = v.side === 'buy'
    const grant = await market.mandateOf(owner,account)
    if (!grant.expiry || grant.buy !== buy) throw Error('This wallet needs an active ' + v.side + ' mandate from the owner.')
    await transact(market,'submitOrder',[displayedEpoch,grant.version,owner,buy,amount(v.quantity,0,64),amount(v.price,6,64)],'Sign the limit order in your wallet.')
  })
  $('settle').onclick = () => run(() => transact(market,'clear',[displayedEpoch],'Confirm batch settlement in your wallet.'))
  const updateWhenVisible = () => {
    if (!document.hidden && location.hash.slice(1).split('/')[0] === 'market') refresh().catch(e => message(formatError(e),true))
    else clearTimeout(cutoffTimer)
  }
  document.addEventListener('visibilitychange',updateWhenVisible)
  window.addEventListener('hashchange',updateWhenVisible)
  canWrite()
  $('market-controls').disabled = false
  message('')
  if (venue.fork) useWallet(null)
  else subscribeWallet(session => {
    const previous = wallet
    useWallet(session)
    if (previous && previous !== wallet) updateWhenVisible()
  })
  await refresh().catch(error => message(formatError(error),true))
  canWrite()
}
