import catalog from './private-stock-catalog.json' with {type:'json'}
import {underlyingSymbol} from './stock-metadata.js'
import {stocks, readMarketReference} from './network.js'
import {openDetailPanel} from './detail-panel.js'
import {addStockChart, addOracleObservations} from './stock-history.js'

import {readUnderlyingQuotes, loadSavedUnderlyingQuotes, loadUnderlyingQuotes, hasUnderlyingListing} from './underlying-quotes.js'

const usd = new Intl.NumberFormat('en-US', {style:'currency', currency:'USD'})
const percent = new Intl.NumberFormat('en-US', {style:'percent', signDisplay:'exceptZero', minimumFractionDigits:2, maximumFractionDigits:2})
const eastern = new Intl.DateTimeFormat('en-US', {month:'short', day:'numeric', year:'numeric', hour:'numeric', minute:'2-digit', timeZone:'America/New_York'})
const olderQuote = quote => Date.now() - quote.asOf * 1000 > 4 * 86400000
const sessionLabel = {premarket:'Premarket',regular:'Regular session',postmarket:'Postmarket'}
function dailyChange(element, quote) {
  element.textContent = quote ? percent.format(quote.changePct / 100) : '—'
  element.dataset.direction = !quote || !quote.changePct ? 'flat' : quote.changePct > 0 ? 'up' : 'down'
}

const byId = id => document.getElementById(id)
const blockNumber = value => Number(value).toLocaleString('en-US')
const contractUrl = address => 'https://elyscan.live/address/' + address

function explorerLink(stock, label) {
  const link = document.createElement('a')
  link.href = contractUrl(stock.address)
  link.target = '_blank'
  link.rel = 'noopener noreferrer'
  link.textContent = label
  link.setAttribute('aria-label', stock.symbol + ' contract on Blockscout')
  return link
}

function deskLink(symbol, label) {
  const link = document.createElement('a')
  const url = new URL(location.href)
  url.searchParams.delete('view')
  url.searchParams.set('stock', symbol)
  url.hash = 'trade'
  link.href = url.href
  link.dataset.deskStock = symbol
  link.textContent = label
  link.setAttribute('aria-label', 'Open ' + symbol + ' / USDC trading pair')
  return link
}

function deskStatus(markets, symbol) {
  if (markets === undefined) return 'Checking…'
  if (markets === null) return 'Status unavailable'
  return markets.has(symbol) ? symbol + ' / USDC' : 'View only'
}

function stockRow(stock, open, toggle) {
  const row = document.createElement('tr')
  row.innerHTML = '<td class="stock-name"><div><button type="button" class="stock-favorite"><svg aria-hidden="true" viewBox="0 0 24 24"><path d="m12 3 2.8 5.7 6.3.9-4.6 4.4 1.1 6.3-5.6-3-5.6 3 1.1-6.3L3 9.6l6.2-.9Z"/></svg></button><button type="button" class="asset stock-identity" aria-haspopup="dialog"><span><b></b><small></small></span></button></div></td><td class="market-price" data-label="Last price"></td><td class="market-volume" data-label="24h volume"></td><td class="market-time" data-label="Last trade"></td><td class="stock-market"></td>'
  const favorite = row.querySelector('.stock-favorite')
  favorite.setAttribute('aria-label', 'Favorite ' + stock.symbol)
  favorite.onclick = () => toggle(stock.symbol)
  const button = row.querySelector('.stock-identity')
  button.setAttribute('aria-label', 'View ' + stock.symbol + ' stock details')
  if (stock.logo) {
    const image = new Image()
    image.alt = ''
    image.loading = 'lazy'
    image.decoding = 'async'
    image.src = stock.logo
    button.prepend(image)
  }
  button.querySelector('b').textContent = stock.symbol
  button.querySelector('small').textContent = stock.name
  button.addEventListener('click', () => open(stock, button))
  return row
}

function referenceSection(panel, symbol) {
  const section = document.createElement('section')
  section.className = 'stock-reference'
  section.innerHTML = '<div class="stock-reference-head"><h3>On-chain token reference · USDC</h3><button type="button" class="secondary">Refresh</button></div><div aria-live="polite"><p class="stock-reference-price"></p><p class="stock-reference-note"></p></div>'
  panel.body.append(section)
  const refresh = section.querySelector('button')
  const price = section.querySelector('.stock-reference-price')
  const note = section.querySelector('.stock-reference-note')
  let timer

  async function load() {
    clearTimeout(timer)
    refresh.disabled = true
    price.textContent = 'Checking…'
    note.textContent = ''
    try {
      const value = await readMarketReference(symbol)
      if (!panel.isOpen()) return
      const block = 'Block ' + blockNumber(value.block)
      if (value.price === undefined) {
        price.textContent = value.status
        note.textContent = block
        return
      }
      const updated = new Date(value.updated * 1000)
      const date = updated.toLocaleString('en-US', {month:'short',day:'numeric',year:'numeric',hour:'2-digit',minute:'2-digit',timeZone:'UTC'})
      note.textContent = (value.source==='HyperCore spot'?'Observed on HyperEVM ':'Oldest feed update ') + date + ' UTC · ' + block
      const remaining = value.expires * 1000 - Date.now()
      if (remaining <= 0) {
        price.textContent = 'Stale'
        return
      }
      price.textContent = Number(value.price).toLocaleString('en-US', {minimumFractionDigits:2,maximumFractionDigits:6}) + ' USDC'
      timer = setTimeout(() => { if (panel.isOpen()) price.textContent = 'Stale' }, remaining)
    } catch (error) {
      if (!panel.isOpen()) return
      price.textContent = 'Unavailable'
      note.textContent = error.message
    } finally {
      if (panel.isOpen()) refresh.disabled = false
    }
  }
  refresh.addEventListener('click', load)
  section.closest('dialog')?.addEventListener('close', () => clearTimeout(timer), {once:true})
  load()
  return refresh
}

function stockDetails(stock, trigger) {
  const panel = openDetailPanel({title:stock.name, eyebrow:stock.symbol, image:stock.logo, trigger})
  const underlying = document.createElement('section')
  underlying.className = 'underlying-summary'
  underlying.innerHTML = '<h3>Underlying price · USD</h3><div><strong></strong> <span class="daily-move"></span></div><p><a target="_blank" rel="noopener noreferrer"></a></p>'
  const source = underlying.querySelector('a')
  source.hidden = !hasUnderlyingListing(stock.symbol)
  panel.body.append(underlying)
  addStockChart(panel, stock.symbol)
  const refresh = referenceSection(panel, stock.symbol)
  addOracleObservations(panel, stock.symbol, refresh)
  const facts = document.createElement('dl')
  facts.className = 'stock-facts'
  facts.innerHTML = '<div><dt>Trading pair</dt><dd></dd></div><div class="stock-contract-fact"><dt>Token contract</dt><dd><code></code><button type="button" class="receipt-copy">Copy address</button><small role="status"></small></dd></div>'
  const market = facts.querySelector('dd')
  const address = facts.querySelector('code')
  address.textContent = stock.address
  facts.querySelector('button').addEventListener('click', async () => {
    const feedback = facts.querySelector('[role=status]')
    try {
      await navigator.clipboard.writeText(stock.address)
      feedback.textContent = 'Copied'
    } catch {
      if (!panel.isOpen()) return
      const range = document.createRange()
      range.selectNodeContents(address)
      const selection = window.getSelection()
      selection.removeAllRanges()
      selection.addRange(range)
      feedback.textContent = 'Address selected for copying.'
    }
  })
  for (const [label,value] of [['Token symbol',stock.tokenSymbol],['Issuer',stock.issuer]]) {
    const row=document.createElement('div'),dt=document.createElement('dt'),dd=document.createElement('dd')
    dt.textContent=label;dd.textContent=value;row.append(dt,dd);facts.append(row)
  }
  panel.body.append(facts)
  const explorer = explorerLink(stock, 'View on Blockscout')
  explorer.className = 'secondary'
  const desk = deskLink(stock.symbol, 'Trade ' + stock.symbol)
  desk.className = 'primary'
  panel.actions.append(desk, explorer)
  return (markets, snapshot) => {
    if (!panel.isOpen()) return
    const quote = snapshot.quotes[stock.symbol]
    underlying.querySelector('strong').textContent = quote ? usd.format(quote.price) : 'Unavailable'
    const change = underlying.querySelector('.daily-move')
    dailyChange(change, quote)
    if (quote) change.append(' vs prior close')
    const yahoo = quote?.source === 'Yahoo Finance'
    source.href = (yahoo ? 'https://finance.yahoo.com/quote/' : 'https://www.cnbc.com/quotes/') +
      encodeURIComponent(underlyingSymbol(stock.symbol))
    source.textContent = quote
      ? [quote.cached || snapshot.status === 'cached' ? 'Saved quote' : '', olderQuote(quote) ? 'Older quote' : '', quote.source, eastern.format(quote.asOf * 1000) + ' ET', sessionLabel[quote.session], quote.delayMinutes > 0 ? quote.delayMinutes + ' min delay' : ''].filter(Boolean).join(' · ')
      : 'Check price on CNBC'
    desk.hidden = !markets?.has(stock.symbol)
    market.textContent = markets && !markets.has(stock.symbol) ? 'No REMO trading pair' : deskStatus(markets, stock.symbol)

  }
}

let directoryRequest
export function readDirectoryMarkets() {
  if (!directoryRequest) {
    directoryRequest = Promise.all([
      fetch('./private-markets.json', {cache:'no-store'}),
      import('./private-market-config.js')
    ]).then(async ([response, {activePrivateMarkets}]) => {
      if (!response.ok) throw Error('The market directory is unavailable.')
      return activePrivateMarkets(await response.json(), 99901, catalog)
    }).catch(error => {
      directoryRequest = undefined
      throw error
    })
  }
  return directoryRequest
}

export function startStockDirectory() {
  const search = byId('stock-search')
  const filters = byId('stock-filters')
  const empty = byId('stock-empty')
  const key = 'newleaf-ely-99901.market-favorites.v1'
  function savedFavorites() {
    try { return new Set(JSON.parse(localStorage.getItem(key) || '[]')) } catch { return new Set() }
  }
  let favorites = savedFavorites()
  const directory = search.closest('.stock-directory')
  const views = byId('market-views')
  const table = byId('market-table')
  let view = 'prices'
  let snapshot = readUnderlyingQuotes()
  let fetchingQuotes = false
  let quoteAttempt = 0
  let activity
  let activitySaved = false
  let busy = false
  let lastAttempt = 0
  const sort = byId('market-sort')
  let filter = 'all'
  let markets
  let updatePanel
  const rows = stocks.map(stock => stockRow(stock, (token, button) => {
    updatePanel = stockDetails(token, button)
    updatePanel(markets, snapshot)
  }, symbol => {
    if (favorites.has(symbol)) favorites.delete(symbol)
    else favorites.add(symbol)
    try { localStorage.setItem(key, JSON.stringify([...favorites])) } catch {}
    filterStocks()
    if (filter === 'favorites') (rows.find(row => !row.hidden)?.querySelector('.stock-favorite') || filters.querySelector('[data-filter=favorites]')).focus()
  }))
  byId('stocks').replaceChildren(...rows)
  byId('asset-count').textContent = stocks.length
  filters.querySelector('[data-filter=all] .filter-count').textContent = stocks.length

  function filterStocks() {
    const term = search.value.trim().toLowerCase()
    let visible = 0
    stocks.forEach((stock, i) => {
      const matches = stock.symbol.toLowerCase().includes(term) || stock.name.toLowerCase().includes(term)
      rows[i].querySelector('.stock-favorite').setAttribute('aria-pressed', String(favorites.has(stock.symbol)))
      rows[i].hidden = !matches || (filter === 'favorites' && !favorites.has(stock.symbol))
      if (!rows[i].hidden) visible++
    })
    filters.querySelector('[data-filter=favorites] .filter-count').textContent = favorites.size
    const noFavorites = filter === 'favorites' && favorites.size === 0
    empty.querySelector('p').textContent = noFavorites ? 'Your watchlist is empty. Star an asset to add it.' : 'No matching assets.'
    empty.querySelector('button').textContent = noFavorites ? 'Browse all assets' : 'Clear filters'
    empty.hidden = visible > 0
    const count = byId('stock-count')
    count.textContent = visible + ' of ' + stocks.length + ' assets' + (markets === null ? ' · Market availability could not be loaded.' : '')
    for (const button of filters.children) button.setAttribute('aria-pressed', String(button.dataset.filter === filter))
  }

  function formatUSDC(value) {
    const fraction = (value % 1000000n).toString().padStart(6, '0').replace(/0+$/, '').padEnd(2, '0')
    return (value / 1000000n).toLocaleString('en-US') + '.' + fraction
  }

  const utc = new Intl.DateTimeFormat('en-GB', {year:'numeric', month:'short', day:'numeric', hour:'2-digit', minute:'2-digit', timeZone:'UTC'})
  function renderData() {
    const prices = view === 'prices'
    const available = Object.values(snapshot.quotes)
    const sources = new Set(available.map(quote => quote.source))
    const sessions = new Set(available.map(quote => sessionLabel[quote.session]))
    const order = stocks.map(({symbol}, i) => {
      const data = activity?.markets.get(symbol)
      const quote = snapshot.quotes[symbol]
      const price = rows[i].querySelector('.market-price')
      const move = rows[i].querySelector('.market-volume')
      const time = rows[i].querySelector('.market-time')
      price.dataset.label = prices ? 'Price (USD)' : 'Last fill (USDC)'
      move.dataset.label = prices ? 'Day change' : '24h volume (USDC)'
      time.dataset.label = prices ? 'Quote time (ET)' : 'Last fill (UTC)'
      if (prices) {
        price.textContent = quote ? usd.format(quote.price) : fetchingQuotes ? 'Loading…' : 'Unavailable'
        dailyChange(move, quote)
        time.textContent = quote ? eastern.format(quote.asOf * 1000) : '—'
        const note = quote && [sources.size > 1 ? quote.source : '', sessions.size > 1 ? sessionLabel[quote.session] : '',
          quote.cached && snapshot.status !== 'cached' ? 'Saved' : '', olderQuote(quote) ? 'Older quote' : '',
          quote.delayMinutes > 0 ? quote.delayMinutes + ' min delay' : ''].filter(Boolean).join(' · ')
        if (note) {
          const small = document.createElement('small')
          small.textContent = note
          time.append(small)
        }
      } else {
        const missing = markets && !markets.has(symbol) ? '—' : activity === undefined ? 'Checking…' : 'Unavailable'
        price.textContent = data ? data.lastPrice == null ? '—' : formatUSDC(data.lastPrice) : missing
        move.textContent = data ? formatUSDC(data.volume24h) : missing
        delete move.dataset.direction
        time.textContent = data ? data.lastTrade == null ? 'No fills' : utc.format(data.lastTrade * 1000) : missing
      }
      return {symbol, data, quote, i}
    })
    order.sort((a,b) => {
      if (sort.value === 'gainers' || sort.value === 'losers') {
        if (!!a.quote !== !!b.quote) return a.quote ? -1 : 1
        const delta = (b.quote?.changePct ?? 0) - (a.quote?.changePct ?? 0)
        if (delta) return sort.value === 'gainers' ? delta : -delta
      }
      if (sort.value === 'volume' || sort.value === 'recent') {
        if (!!a.data !== !!b.data) return a.data ? -1 : 1
        if (sort.value === 'volume' && a.data?.volume24h !== b.data?.volume24h) return a.data.volume24h > b.data.volume24h ? -1 : 1
        const difference = (b.data?.lastTrade ?? -1) - (a.data?.lastTrade ?? -1)
        if (difference) return difference
      }
      return a.symbol.localeCompare(b.symbol, 'en')
    })
    const quoteStatus = !available.length ? (fetchingQuotes ? 'Checking stock prices…' : 'Stock prices unavailable') :
      snapshot.status === 'cached' ? 'Saved quotes' : snapshot.status === 'partial' ? 'Partial quotes' : 'Stock & ETF prices'
    byId('market-as-of').textContent = prices
      ? [quoteStatus, sources.size > 1 ? 'Mixed sources' : [...sources][0],
        sessions.size > 1 ? 'Mixed sessions' : [...sessions][0], available.length ? 'USD' : ''].filter(Boolean).join(' · ')
      : activity?.asOf ? 'REMO fills · ' + (activitySaved || activity.stale || activity.degraded ? 'Saved as of ' : 'As of ') + utc.format(activity.asOf * 1000) + ' UTC · USDC'
      : activity?.markets.size === 0 ? 'No Elysium market has been deployed' : activity === undefined ? 'Checking REMO fills…' : 'REMO trade activity unavailable'
    updatePanel?.(markets, snapshot)
    const body = byId('stocks')
    order.forEach(({i}, position) => {
      if (body.children[position] !== rows[i]) body.insertBefore(rows[i], body.children[position])
    })
  }

  async function refreshActivity() {
    if (busy || Date.now() - lastAttempt < 60000) return
    busy = true
    lastAttempt = Date.now()
    activitySaved = false
    try {
      const {loadMarketActivity} = await import('./market-activity.js')
      activity = await loadMarketActivity({release:readDirectoryMarkets(), onSnapshot(snapshot) {
        activity = snapshot
        activitySaved = true
        renderData()
      }})
      activitySaved = false
    } catch {
      activity ??= null
      activitySaved = true
    } finally {
      busy = false
    }
    renderData()
  }

  async function refreshQuotes() {
    if (fetchingQuotes || Date.now() - quoteAttempt < 60000) return
    fetchingQuotes = true
    quoteAttempt = Date.now()
    renderData()
    try {
      if (!Object.keys(snapshot.quotes).length) {
        loadSavedUnderlyingQuotes().then(saved => {
          if (fetchingQuotes && !Object.keys(snapshot.quotes).length && Object.keys(saved.quotes).length) {
            snapshot = saved
            renderData()
          }
        }).catch(() => {})
      }
      snapshot = await loadUnderlyingQuotes()
    } catch {
      snapshot = {...snapshot, status:Object.keys(snapshot.quotes).length ? 'cached' : 'unavailable'}
    } finally {
      fetchingQuotes = false
      renderData()
    }
  }
  function refreshVisible() {
    if (document.hidden || !directory.getClientRects().length) return
    if (view === 'prices') refreshQuotes()
    else refreshActivity()
  }
  const sorts = {prices:'symbol', trades:'volume'}
  views.addEventListener('click', event => {
    const button = event.target.closest('button')
    if (!button || button.dataset.marketView === view) return
    sorts[view] = sort.value
    view = button.dataset.marketView
    directory.dataset.marketView = view
    for (const tab of views.children) tab.setAttribute('aria-pressed', String(tab === button))
    const prices = view === 'prices'
    const columns = prices ? ['Price (USD)', 'Day change', 'Quote time (ET)'] : ['Last fill (USDC)', '24h volume (USDC)', 'Last fill (UTC)']
    columns.forEach((name, index) => { table.tHead.rows[0].cells[index + 1].textContent = name })
    table.setAttribute('aria-label', button.textContent)
    const options = prices ? [['Symbol A–Z','symbol'],['Top gainers','gainers'],['Top losers','losers']] : [['24h volume','volume'],['Last fill','recent'],['Symbol A–Z','symbol']]
    sort.replaceChildren(...options.map(([label,value]) => new Option(label, value)))
    sort.value = sorts[view]
    renderData()
    refreshVisible()
  })
  sort.onchange = renderData
  window.addEventListener('storage', event => {
    if (event.key === key || event.key === null) { favorites = savedFavorites(); filterStocks() }
  })
  document.addEventListener('visibilitychange', refreshVisible)
  new IntersectionObserver(entries => { if (entries[0].isIntersecting) refreshVisible() }).observe(directory)
  setInterval(refreshVisible, 60000)

  function renderMarkets() {
    stocks.forEach(({symbol}, i) => {
      const access = markets?.has(symbol) ? deskLink(symbol, 'Trade') : deskStatus(markets, symbol)
      rows[i].querySelector('.stock-market').replaceChildren(access)
    })
    filterStocks()
    renderData()
  }

  async function loadMarkets() {
    try {
      markets = await readDirectoryMarkets()
      byId('market-count').textContent = markets.size
    } catch {
      markets = null
      byId('market-count').textContent = 'Unavailable'
    }
    renderMarkets()
  }

  search.addEventListener('input', filterStocks)
  filters.addEventListener('click', event => {
    const button = event.target.closest('button')
    if (!button || button.disabled) return
    filter = button.dataset.filter
    filterStocks()
  })
  empty.querySelector('button').addEventListener('click', () => {
    filter = 'all'
    search.value = ''
    filterStocks()
    search.focus()
  })
  renderMarkets()
  loadMarkets()
}
