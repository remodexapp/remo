import {getWalletSession, openWalletChooser, subscribeWallet, switchWalletChain} from './wallet-session.js'
import {openDetailPanel} from './detail-panel.js'
import {stockLogos} from './stock-logos.js'

const hash = /^0x[0-9a-f]{64}$/i
const short = value => value.slice(0, 7) + '…' + value.slice(-5)
const number = new Intl.NumberFormat('en-US')
const date = new Intl.DateTimeFormat('en-GB', {dateStyle:'medium',timeStyle:'short',timeZone:'UTC'})
const byId = id => document.getElementById(id)

function node(tag, text, className) {
  const item = document.createElement(tag)
  if (text != null) item.textContent = text
  if (className) item.className = className
  return item
}

function price(micros, quote = 'USDC') {
  if (micros == null || !/^\d+$/.test(String(micros))) return null
  const digits = String(micros).padStart(7, '0')
  const fraction = digits.slice(-6).replace(/0+$/, '')
  return number.format(BigInt(digits.slice(0, -6))) + (fraction ? '.' + fraction : '') + ' ' + quote
}

function hasFill(order) {
  return hash.test(order.settlementHash) && /^\d+$/.test(String(order.filled)) && BigInt(order.filled) > 0n
}

function orderName(order) {
  return (order.side === 'buy' ? 'Buy ' : 'Sell ') + order.stock
}

function fact(list, title, value, className) {
  if (value == null || value === '') return
  const row = node('div')
  const cell = node('dd', null, className)
  cell.append(value instanceof Node ? value : String(value))
  row.append(node('dt',title),cell)
  list.append(row)
}

function detail(order, trigger, explorer) {
  const panel = openDetailPanel({title:orderName(order), image:stockLogos.get(order.stock), trigger})
  const summary = node('dl', null, 'receipt-confirmation')
  const status = node('span',order.status,'receipt-outcome')
  status.dataset.state = hasFill(order) ? 'filled' : order.status === 'Rejected' ? 'rejected' : 'order'
  const timestamp = Number(order.timestamp)
  if (Number.isFinite(timestamp) && timestamp > 0) fact(summary,'Time',date.format(timestamp * 1000) + ' UTC')
  fact(summary,'Order status',status)
  panel.summary.append(summary)
  const amounts = node('dl',null,'receipt-metrics')
  if (order.lots != null) fact(amounts,'Ordered',order.lots + ' lots')
  fact(amounts,'Limit per lot',price(order.limitPriceMicros,order.quote))
  if (order.filled != null) fact(amounts,'Filled',order.filled + ' lots')
  if (hasFill(order)) fact(amounts,'Fill price per lot',price(order.fillPriceMicros,order.quote))
  const facts = node('dl',null,'receipt-identifiers')
  fact(facts,'Trading account',order.owner,'receipt-address')
  fact(facts,'Batch',order.batchId,'receipt-address')
  fact(facts,'Order digest',order.orderDigest,'receipt-address')
  fact(facts,'Request',order.requestId,'receipt-address')
  if (order.block != null) fact(facts,'Block',number.format(BigInt(order.block)))
  if (order.reason && order.reason !== 'OK') fact(facts,'Reason',order.reason)
  if (hash.test(order.txHash) && order.txHash !== order.settlementHash) fact(facts,'Order transaction',order.txHash,'receipt-address')
  if (hash.test(order.settlementHash)) fact(facts,'Settlement transaction',order.settlementHash,'receipt-address')
  else if (hash.test(order.resultHash) && order.resultHash !== order.txHash) fact(facts,'Result transaction',order.resultHash,'receipt-address')
  panel.body.append(amounts,facts)
  const receiptHash = [order.settlementHash,order.resultHash,order.txHash].find(value => hash.test(value))
  if (hash.test(receiptHash)) {
    if (explorer) {
      const link = node('a','Open in explorer','primary')
      link.href = explorer + '/tx/' + receiptHash
      link.target = '_blank'
      link.rel = 'noopener noreferrer'
      panel.actions.append(link)
    }
    const copy = node('button','Copy hash','secondary')
    copy.type = 'button'
    copy.setAttribute('aria-live','polite')
    copy.onclick = async () => {
      try { await navigator.clipboard.writeText(receiptHash); copy.textContent = 'Hash copied' }
      catch { copy.textContent = 'Copy unavailable' }
    }
    panel.actions.append(copy)
  }
  return panel
}

function orderRow(order, select) {
  const row = node('button',null,'activity-row')
  row.type = 'button'
  row.setAttribute('aria-haspopup','dialog')
  const logo = stockLogos.get(order.stock)
  const mark = node('span',null,'activity-mark')
  if (logo) {
    const img = new Image()
    img.alt = ''
    img.src = logo
    mark.append(img)
  } else mark.textContent = order.stock
  const identity = node('span',null,'activity-identity')
  const terms = [order.lots != null ? order.lots + ' lots' : null, price(order.limitPriceMicros,order.quote)].filter(Boolean)
  identity.append(node('strong',orderName(order)))
  if (terms.length) identity.append(node('small',terms.join(' · ')))
  const result = node('span',null,'activity-block')
  result.append(node('span',order.status))
  if (hasFill(order)) result.append(node('small',order.filled + (order.lots == null ? ' lots' : ' / ' + order.lots) + ' filled'))
  row.append(mark,identity,result)
  row.onclick = () => select(order,row)
  return row
}

export function startTransactionActivity({chainId,explorer,historyMarkets}) {
  const list = byId('personal-orders'), status = byId('history-status')
  const toolbar = byId('history-toolbar'), filters = byId('history-filters')
  const walletLabel = byId('history-wallet'), actions = byId('history-actions')
  const connect = byId('history-connect'), refresh = byId('history-refresh-personal')
  let controller, panel, active = false, wallet = '', mode = 'connect', kind = 'orders'
  let records = [], notices = [], reading = false
  let requestedHash = location.hash === '#transactions' ? new URLSearchParams(location.search).get('tx') : null

  function select(order, trigger) {
    panel = detail(order,trigger,chainId === 99901 ? explorer : null)
  }
  function render() {
    const visible = kind === 'orders' ? records : records.filter(hasFill)
    list.replaceChildren(...visible.map(order => orderRow(order,select)))
    const empty = kind === 'fills' ? 'No fills found in this history.' : 'No buy or sell orders found in this history.'
    status.textContent = [reading ? 'Loading orders…' : (!visible.length ? empty : ''),...notices].filter(Boolean).join(' ')
    refresh.disabled = reading
    for (const filter of filters.children) filter.setAttribute('aria-pressed',String(kind === filter.dataset.kind))
  }
  function clear() {
    controller?.abort()
    panel?.close()
    panel = null
    wallet = ''
    records = []
    notices = []
    reading = false
    list.replaceChildren()
    walletLabel.textContent = ''
    walletLabel.removeAttribute('title')
    walletLabel.hidden = toolbar.hidden = actions.hidden = true
    status.textContent = ''
  }
  function prompt(text, next = 'connect') {
    mode = next
    connect.textContent = next === 'switch' ? 'Switch network' : 'Connect wallet'
    actions.hidden = false
    status.textContent = text
  }
  async function sync() {
    clear()
    if (!active || document.hidden) return
    const session = getWalletSession()
    if (!session?.account) { prompt('Connect your wallet to view your orders and fills.'); return }
    if (session.chainId !== chainId) { prompt('Switch to the trading network to view your orders.','switch'); return }
    const abort = new AbortController()
    controller = abort
    const {signal} = abort
    wallet = session.account
    walletLabel.textContent = short(wallet)
    walletLabel.title = wallet
    toolbar.hidden = walletLabel.hidden = false
    reading = true
    render()
    const scope = {wallet,chainId,signal}
    const sources = [
      {label:'Private orders', read:async () => {
        const [{readPersonalHistory}, markets] = await Promise.all([import('./personal-history.js'), historyMarkets(signal)])
        signal.throwIfAborted()
        return readPersonalHistory({...scope,markets})
      }},
      {label:'Legacy orders', read:async () => (await import('./legacy-history.js')).readLegacyHistory(scope)}
    ]
    await Promise.all(sources.map(async source => {
      try {
        const result = await source.read()
        if (signal.aborted) return
        records.push(...result.orders)
        records.sort((a,b) => Number(b.timestamp ?? 0)-Number(a.timestamp ?? 0) || Number(b.block ?? 0)-Number(a.block ?? 0))
        if (result.notice) notices.push(result.notice)
      } catch {
        if (signal.aborted) return
        notices.push(source.label + ' could not be loaded. Please refresh.')
      }
      render()
    }))
    if (signal.aborted) return
    reading = false
    render()
    if (hash.test(requestedHash)) {
      const match = records.find(row => [row.settlementHash,row.resultHash,row.txHash].some(h=>typeof h === 'string' && h.toLowerCase() === requestedHash.toLowerCase()))
      if (match) select(match,refresh)
      else status.textContent = [status.textContent,'No matching order receipt for this wallet.'].filter(Boolean).join(' ')
      requestedHash = null
    }
  }
  subscribeWallet(() => { kind = 'orders'; void sync() })
  document.addEventListener('visibilitychange',() => { if (!document.hidden && active) void sync() })
  window.addEventListener('pagehide',clear)
  window.addEventListener('pageshow',event => { if (event.persisted && active) void sync() })
  connect.onclick = async () => {
    if (mode !== 'switch') { openWalletChooser(connect); return }
    const session = getWalletSession()
    try { await switchWalletChain(chainId) }
    catch (error) {
      if (active && session?.provider === getWalletSession()?.provider && getWalletSession()?.chainId !== chainId) {
        prompt(error.code === 4001 ? 'Network switch cancelled.' : 'Could not switch networks. Select the trading network in your wallet.','switch')
      }
    }
  }
  refresh.onclick = () => void sync()
  filters.onclick = event => {
    const button = event.target.closest('button[data-kind]')
    if (!button) return
    kind = button.dataset.kind
    render()
  }
  return {
    setVisible(visible) {
      if (active === visible) return
      active = visible
      void sync()
    }
  }
}
