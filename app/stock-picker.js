import catalog from './private-stock-catalog.json' with {type:'json'}
import {stockLogos} from './stock-logos.js'
import {openDetailPanel} from './detail-panel.js'
import {readUnderlyingQuotes, loadSavedUnderlyingQuotes, loadUnderlyingQuotes} from './underlying-quotes.js'

const priceFormat = new Intl.NumberFormat('en-US', {style:'currency', currency:'USD'})
const changeFormat = new Intl.NumberFormat('en-US', {
  style:'percent', signDisplay:'exceptZero', minimumFractionDigits:2, maximumFractionDigits:2
})
const quoteTime = new Intl.DateTimeFormat('en-US', {
  month:'short', day:'numeric', hour:'numeric', minute:'2-digit', timeZone:'America/New_York'
})
const recentKey = 'newleaf-ely-99901.recent-stocks.v1'

function storedList(storage, key) {
  try {
    const values = JSON.parse(window[storage].getItem(key))
    if (Array.isArray(values)) return values.filter(value => typeof value === 'string')
  } catch {}
  return []
}

function stockIdentity(container, symbol) {
  const logo = document.createElement('span')
  logo.className = 'stock-picker-logo'
  logo.setAttribute('aria-hidden', 'true')
  const source = stockLogos.get(symbol)
  if (source) {
    const img = new Image(32, 32)
    img.src = source
    img.alt = ''
    img.decoding = 'async'
    logo.append(img)
  } else logo.textContent = symbol.slice(0, 3)
  const identity = document.createElement('span')
  identity.className = 'stock-picker-name'
  const ticker = document.createElement('strong')
  ticker.textContent = symbol
  const name = document.createElement('small')
  name.textContent = catalog.markets[symbol]?.name ?? symbol
  identity.append(ticker, name)
  container.append(logo, identity)
}

function mountStockScrollbar(viewport, rows, track) {
  const thumb = track.firstElementChild
  let dragOffset = 0

  function syncScrollbar() {
    const scrollRange = viewport.scrollHeight - viewport.clientHeight
    track.hidden = scrollRange <= 0
    if (track.hidden) return
    const trackHeight = track.clientHeight
    const thumbHeight = Math.min(trackHeight, Math.max(28, trackHeight * viewport.clientHeight / viewport.scrollHeight))
    thumb.style.blockSize = `${thumbHeight}px`
    thumb.style.transform = `translateY(${viewport.scrollTop / scrollRange * (trackHeight - thumbHeight)}px)`
  }

  function scrollToPointer(event) {
    const bounds = track.getBoundingClientRect()
    const travel = track.clientHeight - thumb.offsetHeight
    if (travel > 0) {
      const pointer = (event.clientY - bounds.top) * track.clientHeight / bounds.height
      viewport.scrollTop = (pointer - dragOffset) / travel * (viewport.scrollHeight - viewport.clientHeight)
    }
  }

  track.addEventListener('pointerdown', event => {
    if (event.button !== 0 || !event.isPrimary) return
    event.preventDefault()
    const bounds = thumb.getBoundingClientRect()
    dragOffset = event.target === thumb ? (event.clientY - bounds.top) * thumb.offsetHeight / bounds.height : thumb.offsetHeight / 2
    track.setPointerCapture(event.pointerId)
    if (event.target !== thumb) scrollToPointer(event)
  })
  track.addEventListener('pointermove', event => {
    if (track.hasPointerCapture(event.pointerId)) scrollToPointer(event)
  })
  viewport.addEventListener('scroll', syncScrollbar, {passive:true})
  const observer = new ResizeObserver(syncScrollbar)
  observer.observe(viewport)
  observer.observe(rows)
  viewport.closest('dialog').addEventListener('close', () => observer.disconnect(), {once:true})
}

export function mountStockPicker({root,symbol,symbols,signal,changeStock,
  identity = root.querySelector('#selected-stock'), trigger = root.querySelector('#change-stock')}) {
  identity.replaceChildren()
  stockIdentity(identity, symbol)
  const recent = [...new Set([symbol, ...storedList('sessionStorage', recentKey)])].slice(0, 8)
  try { sessionStorage.setItem(recentKey, JSON.stringify(recent)) } catch {}
  let openPanel
  signal.addEventListener('abort', () => openPanel?.close(), {once:true})
  trigger.onclick = () => {
    const panel = openPanel = openDetailPanel({title:'Choose a stock', trigger, variant:'stocks'})
    const toolbar = document.createElement('div')
    toolbar.className = 'stock-picker-toolbar'
    toolbar.innerHTML = `
      <input type="search" aria-label="Search ticker or company name" placeholder="Search ticker or company name…" autocomplete="off" spellcheck="false">
      <div class="stock-picker-filters stock-filters" role="group" aria-label="Stock list">
        <button type="button" data-list="all" aria-pressed="true">All stocks</button>
        <button type="button" data-list="favorites" aria-pressed="false">Watchlist</button>
        <button type="button" data-list="recent" aria-pressed="false">Recent</button>
      </div>
      <p class="stock-picker-feedback" role="status"></p>
      <div class="stock-picker-columns" aria-hidden="true"><span>Stock</span><span>Price (USD)</span><span>Day change</span></div>`
    const scrollArea = document.createElement('div')
    scrollArea.className = 'stock-picker-scroll-area'
    scrollArea.innerHTML = `
      <div class="stock-picker-results" role="region" aria-label="Stocks" tabindex="0"><div></div></div>
      <div class="stock-picker-scrollbar" aria-hidden="true" hidden><div class="stock-picker-scrollbar-thumb"></div></div>`
    panel.body.append(toolbar, scrollArea)
    const viewport = scrollArea.querySelector('.stock-picker-results')
    const results = viewport.firstElementChild
    mountStockScrollbar(viewport, results, scrollArea.querySelector('.stock-picker-scrollbar'))
    const search = toolbar.querySelector('input')
    const filters = toolbar.querySelectorAll('[data-list]')
    const feedback = toolbar.querySelector('[role=status]')
    const favorites = new Set(storedList('localStorage', 'newleaf-ely-99901.market-favorites.v1'))
    const sorted = [...symbols].sort((a, b) => a.localeCompare(b))
    let currentList = 'all'
    let quoteData = readUnderlyingQuotes()
    let updating = true
    const rows = new Map(sorted.map(ticker => {
      const button = document.createElement('button')
      button.type = 'button'
      button.className = 'stock-picker-row'
      const stock = document.createElement('span')
      stock.className = 'market-stock-identity'
      stockIdentity(stock, ticker)
      const strong = stock.querySelector('strong')
      if (ticker === symbol) {
        button.setAttribute('aria-current','true')
        strong.classList.add('stock-picker-current')
      }
      const price = document.createElement('span')
      const change = document.createElement('span')
      change.className = 'daily-move'
      button.append(stock, price, change)
      button.onclick = () => {
        if (ticker === symbol) panel.close()
        else if (!changeStock(ticker)) feedback.textContent = 'Finish the current action before changing stocks.'
      }
      return [ticker,{button,price,change}]
    }))
    const empty = document.createElement('p')
    empty.className = 'stock-picker-empty'

    function updateQuotes() {
      for (const [ticker,{price,change,button}] of rows) {
        const quote = quoteData.quotes[ticker]
        price.textContent = quote ? priceFormat.format(quote.price) : '—'
        change.textContent = quote ? changeFormat.format(quote.changePct / 100) : '—'
        change.dataset.direction = quote?.changePct > 0 ? 'up' : quote?.changePct < 0 ? 'down' : 'flat'
        button.title = quote ? 'Quote: ' + quoteTime.format(quote.asOf * 1000) + ' ET' : 'Quote unavailable'
      }
      feedback.textContent = updating ? 'Updating US stock quotes…'
        : quoteData.status === 'unavailable' ? 'US stock quotes unavailable'
        : quoteData.status === 'live' ? 'CNBC · US regular session'
        : 'CNBC · US regular session · may include saved quotes'
    }
    function filterRows() {
      const query = search.value.trim().toLowerCase()
      const listed = currentList === 'recent' ? recent.filter(ticker => rows.has(ticker)) : sorted
      const matches = listed.filter(ticker =>
        (currentList !== 'favorites' || favorites.has(ticker)) &&
        (ticker.toLowerCase().includes(query) || (catalog.markets[ticker]?.name ?? '').toLowerCase().includes(query))
      )
      empty.textContent = currentList === 'favorites' && !favorites.size ? 'Your watchlist is empty.' : 'No matching stocks.'
      results.replaceChildren(...(matches.length ? matches.map(ticker => rows.get(ticker).button) : [empty]))
      viewport.scrollTop = 0
    }
    search.addEventListener('input', filterRows)
    for (const filter of filters) filter.onclick = () => {
      currentList = filter.dataset.list
      for (const button of filters) button.setAttribute('aria-pressed', String(button === filter))
      filterRows()
    }
    search.addEventListener('keydown', event => {
      if (event.key !== 'Enter') return
      const first = results.querySelector('button')
      if (results.childElementCount === 1 && search.value.trim()) first?.click()
      else first?.focus()
    })
    updateQuotes()
    filterRows()
    if (matchMedia('(pointer:fine)').matches) search.focus()
    void loadSavedUnderlyingQuotes().then(data => {
      if (!updating || !panel.isOpen()) return
      quoteData = data
      updateQuotes()
    })
    void loadUnderlyingQuotes().then(data => {
      updating = false
      if (!panel.isOpen()) return
      quoteData = data
      updateQuotes()
    })
  }
}
