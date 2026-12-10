import {chainConfig} from './chain-config.js'
import {chainId as targetChainId, explorerUrl} from './chain-config.js'
import {startTransactionActivity} from './transaction-activity.js'
import {readDirectoryMarkets, startStockDirectory} from './stock-directory.js'
import {isDeskView, markSection, mountActionGlyphs, paintDeskView, showMarketMark} from './workspace.js'
import {enhancePickers} from './folio-picker.js'
import {mountSpreadRadar} from './spread-radar.js'
import {mountAgentPairing} from './agent-pairing.js'
import {mountDocs} from './docs.js'
import {mountRadarBenefits} from './radar-benefits.js'
import {stocks, rpcUrl, getPairConfig, readBlock, readBalances} from './network.js'

const byId = id => document.getElementById(id)
const explorer = explorerUrl
const local = ['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname)
const screens = {markets: 'Markets', overview: 'Overview', radar: 'Spread Radar', portfolio: 'Portfolio', transactions: 'Transactions', market: 'Legacy market', docs: 'Docs'}
const docs = mountDocs(byId('docs'))
mountRadarBenefits(byId('radar-benefits'))
const mobileLink = byId('mobile-workspace-link')
let venue, marketDiscovery, marketReady, legacyViewReady = false
const marketSymbol = location.hash.slice(1).split('/')[0] === 'market'
  ? new URLSearchParams(location.search).get('stock') || 'NVDA' : 'NVDA'
const legacyViews = ['account', 'mandate', 'automation', 'order', 'batches']
let privateModule, privateDesk, deskStock, lastUrl

function navigate(view, stock) {
  const url = new URL(location.href)
  url.hash = view
  if (stock) url.searchParams.set('stock', stock)
  if (url.href === location.href) return true
  if (stock && stock !== deskStock && privateDesk?.isBusy()) return false
  const oldURL = location.href
  history.pushState(history.state, '', url)
  window.dispatchEvent(new HashChangeEvent('hashchange', {oldURL, newURL:url.href}))
  return true
}

async function showDesk() {
  const screen = byId('desk-screen')
  try {
    privateModule ??= import('./private.js')
    const {mountPrivateDesk} = await privateModule
    const view = location.hash.slice(1)
    if (!isDeskView(view)) return
    let stock = new URLSearchParams(location.search).get('stock')
    if (privateDesk && deskStock !== stock && privateDesk.isBusy()) {
      const url = new URL(location.href)
      if (deskStock) url.searchParams.set('stock', deskStock)
      else url.searchParams.delete('stock')
      history.replaceState(history.state, '', url)
      lastUrl = location.href
      stock = deskStock
    }
    const changed = privateDesk && deskStock !== stock
    if (!privateDesk || changed) {
      privateDesk?.dispose()
      const controller = new AbortController()
      const wrapper = document.createElement('div')
      wrapper.className = 'desk-content'
      wrapper.append(byId('desk-operation-template').content.cloneNode(true))
      byId('desk-operation').replaceChildren(wrapper)
      mountActionGlyphs(wrapper)
      enhancePickers(wrapper, controller.signal)
      deskStock = stock
      privateDesk = mountPrivateDesk(wrapper, stock, {
        controller, navigate, changeStock: symbol => navigate(location.hash.slice(1), symbol)
      })
    }
    paintDeskView(view)
    privateDesk.setPane(view)
    if (changed) byId('desk-heading').focus({preventScroll:true})
  } catch {
    if (!screen.hidden) byId('desk-operation').textContent = 'Could not load the trading desk. Reload to try again.'
    privateModule = undefined
  }
}

document.addEventListener('click', event => {
  const link = event.target.closest('a[data-desk-stock]')
  if (!link || event.defaultPrevented || event.button !== 0 ||
      event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
  event.preventDefault()
  navigate('trade', link.dataset.deskStock)
})
function legacyViewFromLocation() {
  const view = location.hash.slice(1).split('/')[1]
  if (legacyViews.includes(view)) return view
  const previousView = new URLSearchParams(location.search).get('view')
  return previousView === 'session' ? 'mandate' : previousView === 'automation' ? 'automation' : 'account'
}
function syncLegacyNavigation() {
  // Keep the sidebar's complete navigation until the lazy-loaded market has
  // established its labels and available operations.
  if (!legacyViewReady) return
  for (const button of byId('legacy-tabs').querySelectorAll('[data-tab]')) {
    const link = document.querySelector(`#nav-market [data-section="market/${button.dataset.tab}"]`)
    link.hidden = button.hidden
    link.querySelector('.nav-label').textContent = button.querySelector('span').textContent
  }
  if (location.hash.slice(1).split('/')[0] !== 'market') return
  const active = byId('legacy-tabs').querySelector('[aria-pressed="true"]')?.dataset.tab
  if (!active) return
  const url = new URL(location.href)
  url.hash = 'market/' + active
  if (url.href !== location.href) history.replaceState(history.state, '', url)
  markSection('market/' + active)
}
function activateLegacyView() {
  if (!legacyViewReady || location.hash.slice(1).split('/')[0] !== 'market') return
  const view = legacyViewFromLocation()
  const button = byId('legacy-tabs').querySelector(`[data-tab="${view}"]`)
  const available = button && !button.hidden ? button : byId('legacy-tabs').querySelector('[data-tab="account"]')
  if (available.getAttribute('aria-pressed') !== 'true') available.click()
  syncLegacyNavigation()
}
new MutationObserver(syncLegacyNavigation).observe(byId('legacy-tabs'), {
  subtree: true, childList: true, characterData: true, attributes: true,
  attributeFilter: ['hidden', 'aria-pressed']
})
syncLegacyNavigation()
async function marketSelector(fork) {
  if (fork || !venue?.pair) return
  const field = byId('market-select')
  const symbols = stocks.map(stock => stock.symbol)
  const pairs = await Promise.allSettled(symbols.map(symbol => getPairConfig(symbol)))
  const options = pairs.flatMap((result,index) => {
    if (result.status !== 'fulfilled' || !/^0x[0-9a-f]{40}$/i.test(result.value.deployment || '')) return []
    const symbol = symbols[index]
    return [new Option(symbol + ' / USDC',symbol,false,symbol === marketSymbol)]
  })
  if (options.length < 2) return
  field.replaceChildren(...options)
  field.hidden = false
  field.onchange = () => {
    const url = new URL(location.href)
    url.searchParams.set('stock',field.value)
    url.hash='market/' + legacyViewFromLocation()
    location.assign(url.href)
  }
}
async function discoverMarket() {
  const fork = local && new URLSearchParams(location.search).get('network') === 'fork'
  let pair
  try {
    if (fork) {
      const response = await fetch('./local/fork/pair.json',{cache:'no-store'})
      if (!response.ok) throw Error()
      pair = await response.json()
      if (pair.chainId !== 31338) throw Error()
    } else pair = await getPairConfig(marketSymbol)
  } catch {
    byId('trade-status').textContent = fork ? 'Local fork unavailable.' : 'Could not load the market. Reload to try again.'
    return
  }
  if (pair?.deployment && /^0x[0-9a-f]{40}$/i.test(pair.deployment)) {
    venue = {chain:pair.chainId, name:fork ? 'Elysium · local fork' : 'Elysium', rpc:fork ? 'http://127.0.0.1:19550' : rpcUrl, stock:fork ? 'NVDA' : marketSymbol, cash:'USDC', fork,
      manifest:(fork ? './local/fork/releases/' : './releases/') + pair.deployment.toLowerCase() + '.json', pair}
  } else if (local && (!pair || fork)) {
    venue = {chain:31337, name:'Local chain · 31337', rpc:'http://127.0.0.1:19545', stock:'EQUITY', cash:'CASH', manifest:'./local/deployment.json'}
  }
  if (venue) {
    screens.market = !fork && pair?.legacyExitsOnly ? 'Legacy market' : 'Batch market'
    byId('legacy-heading').textContent = screens.market
    showMarketMark(venue.stock, stocks.find(stock => stock.symbol === venue.stock)?.logo)
    byId('market-link').querySelector('.nav-label').textContent = screens.market
    marketSelector(fork)
  } else {
    byId('trade-status').textContent = 'This market has no active deployment.'
  }
  if (location.hash.slice(1).split('/')[0] === 'market') showPage()
}
function showPage() {
  const [hash, subpage] = location.hash.slice(1).split('/')
  if(hash==='market' && chainConfig.capabilities?.legacyMarket!==true){location.replace('#account');return}
  const wasDesk = !byId('desk-screen').hidden
  const deskView = isDeskView(hash)
  lastUrl = location.href
  byId('desk-screen').hidden = !deskView
  mobileLink.hidden = hash === 'docs'
  if (hash !== 'radar') radar.hide()
  if (deskView) {
    for (const id of Object.keys(screens)) byId(id).hidden = true
    mobileLink.href = '#markets'
    mobileLink.textContent = 'Markets'
    activity.setVisible(false)
    refreshBlock()
    markSection(hash)
    if (!wasDesk) requestAnimationFrame(() => window.scrollTo(0,0))
    void showDesk()
    return
  }
  privateDesk?.setPane(null)
  const page = Object.hasOwn(screens, hash) ? hash : 'overview'
  byId('breadcrumb').textContent = screens[page]
  document.title = screens[page] + ' · REMO · Elysium'
  markSection(page === 'market' ? 'market/' + legacyViewFromLocation() : page)
  for (const id of Object.keys(screens)) byId(id).hidden = page !== id
  // Reuse the live market list beneath the overview's original content.
  const markets = byId('markets')
  byId('markets-banner').hidden = page === 'overview'
  if (page === 'overview') {
    byId('overview').append(markets)
    markets.hidden = false
  } else {
    byId('transactions').before(markets)
  }
  mobileLink.href = page === 'markets' ? '#trade' : '#markets'
  mobileLink.textContent = page === 'markets' ? 'Trade' : 'Markets'
  if (page === 'market') {
    marketDiscovery ??= discoverMarket()
    if (venue) {
      marketReady ??= import('./market.js').then(m => m.start(venue)).then(() => {
        legacyViewReady = true
        activateLegacyView()
      }).catch(error => {
        marketReady = undefined
        byId('trade-status').dataset.error = 'true'
        byId('trade-status').textContent = error.message
      })
      activateLegacyView()
    }
  }
  activity.setVisible(page === 'transactions')
  if (page === 'radar') radar.show(subpage)
  refreshBlock()
  if (page === 'docs') docs.show(subpage)
  else requestAnimationFrame(() => window.scrollTo(0,0))
}
function routeChanged() {
  if (location.href !== lastUrl) showPage()
}
addEventListener('hashchange', routeChanged)
addEventListener('popstate', routeChanged)
addEventListener('load', () => {
  if (byId('docs').hidden) requestAnimationFrame(() => window.scrollTo(0,0))
}, {once:true})
const networkMode = local ? new URLSearchParams(location.search).get('network') : null
const historyChain = networkMode === 'local' ? 31337 : networkMode === 'fork' ? 31338 : targetChainId
mountAgentPairing(byId('agent-toggle'), networkMode === 'local' ? 31337 : targetChainId, () => privateDesk?.isBusy())
startStockDirectory()
const radar = mountSpreadRadar(byId('radar'), {select: symbol => navigate('radar/' + symbol), release:readDirectoryMarkets})
async function historyMarkets(signal) {
  if (historyChain === targetChainId) return readDirectoryMarkets()
  if (historyChain === 31338) return new Map()
  const path = './local/private-markets.json'
  const [reply, {activePrivateMarkets}] = await Promise.all([
    fetch(path, {signal,cache:'no-store'}), import('./private-market-config.js')
  ])
  if (!reply.ok) throw Error('The market directory is unavailable.')
  return activePrivateMarkets(await reply.json(), historyChain)
}
const activity = startTransactionActivity({chainId:historyChain, explorer, historyMarkets})
let observation = 0
let refreshTimer
async function refreshBlock() {
  const revision = ++observation
  clearTimeout(refreshTimer)
  if (document.hidden || byId('overview').hidden) return
  const latestBlock = byId('latest-block')
  try {
    const block = await readBlock()
    if (revision === observation) latestBlock.textContent = Number(block).toLocaleString('en-US')
  } catch {
    if (revision === observation) latestBlock.textContent = 'Unavailable'
  } finally { if (revision === observation) refreshTimer = setTimeout(refreshBlock,60000) }
}
document.addEventListener('visibilitychange',refreshBlock)
function queryForm(form, input, statusId, reset, read, display) {
  let sequence = 0
  const status = byId(statusId)
  const clear = () => { sequence++; reset(); status.textContent = ''; delete status.dataset.error }
  byId(input).addEventListener('input',clear)
  byId(form).addEventListener('submit',async event => {
    event.preventDefault()
    clear()
    const request = sequence
    byId(input).value = byId(input).value.trim()
    status.textContent = 'Looking up…'
    try {
      const result = await read(byId(input).value)
      if (sequence === request) status.textContent = display(result)
    } catch (error) {
      if (sequence === request) { status.dataset.error = 'true'; status.textContent = error.message }
    }
  })
}
const balanceResults = byId('balance-results')
const balanceHoldings = byId('balance-holdings')
queryForm('balance-form','address','balance-status',() => {
  balanceResults.hidden = true
  balanceHoldings.replaceChildren()
},readBalances,({block, usdc, balances}) => {
  for (const [symbol, balance] of [['USDC', usdc], ...Object.entries(balances)]) {
    const row = balanceHoldings.insertRow()
    row.insertCell().textContent = symbol
    row.insertCell().textContent = balance
  }
  balanceResults.hidden = false
  return 'Block ' + Number(block).toLocaleString('en-US')
})
showPage()
