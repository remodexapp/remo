import {readStockObservations} from './network.js'
import {tradingViewSymbol} from './tradingview-symbols.js'

const stamp = new Intl.DateTimeFormat('en-GB', {
  day:'numeric', month:'short', year:'numeric', hour:'2-digit', minute:'2-digit', second:'2-digit', timeZone:'UTC'
})
const dateOf = point => stamp.format(point.updated * 1000)
export function addStockChart(panel, ticker) {
  const section = document.createElement('section')
  section.className = 'stock-chart'
  section.innerHTML = '<header><h3>Underlying market price</h3><span>USD</span></header>'
  panel.body.append(section)
  const symbol = tradingViewSymbol(ticker)
  if (!symbol) {
    const note = document.createElement('p')
    note.textContent = 'No underlying market chart is available for this token.'
    section.append(note)
    return
  }

  // Use the provider's Advanced Chart iframe directly to isolate it from the wallet page.
  const url = new URL('https://www.tradingview-widget.com/embed-widget/advanced-chart/?locale=en')
  url.hash = encodeURIComponent(JSON.stringify({
    symbol, interval:'D', timezone:'Etc/UTC', theme:document.body.dataset.theme === 'dark' ? 'dark' : 'light', style:'1',
    autosize:true, allow_symbol_change:false, hide_side_toolbar:true, withdateranges:true,
    support_host:'https://www.tradingview.com', 'page-uri':location.host + location.pathname,
    utm_source:location.hostname, utm_medium:'widget_new', utm_campaign:'advanced-chart'
  }))
  const frame = document.createElement('iframe')
  frame.title = ticker + ' underlying market price in USD, interactive TradingView chart'
  frame.src = url.href
  frame.referrerPolicy = 'strict-origin-when-cross-origin'
  frame.allowFullscreen = true

  const link = document.createElement('a')
  link.href = 'https://www.tradingview.com/chart/?symbol=' + encodeURIComponent(symbol)
  link.target = '_blank'
  link.rel = 'noopener noreferrer'
  link.textContent = 'View ' + ticker + ' chart on TradingView'
  section.append(frame, link)
}

export function addOracleObservations(panel, symbol, refresh) {
  const section = document.createElement('section')
  section.className = 'stock-history'
  section.innerHTML = '<h3>Delivered reference observations</h3><p class="stock-history-status" role="status">Loading observations…</p><div class="stock-history-data" hidden><details><summary></summary><table aria-label="Delivered price observations"><thead><tr><th scope="col">Updated (UTC)</th><th scope="col">Price (USDC)</th></tr></thead><tbody></tbody></table></details></div>'
  panel.body.append(section)
  const status = section.querySelector('[role=status]')
  const data = section.querySelector('.stock-history-data')
  const rows = section.querySelector('tbody')
  let generation = 0

  async function load() {
    const request = ++generation
    data.hidden = true
    status.hidden = false
    status.textContent = 'Loading observations…'
    try {
      const points = await readStockObservations(symbol)
      if (!panel.isOpen() || request !== generation) return
      if (!points.length) {
        status.textContent = 'No delivered observations available.'
        return
      }
      section.querySelector('summary').textContent = 'View ' + points.length + (points.length === 1 ? ' observation' : ' observations')
      rows.replaceChildren()
      for (const point of [...points].reverse()) {
        const row = rows.insertRow()
        row.insertCell().textContent = dateOf(point)
        row.insertCell().textContent = point.price
      }
      data.hidden = false
      status.hidden = true
    } catch {
      if (panel.isOpen() && request === generation) status.textContent = 'Reference history unavailable. Refresh to try again.'
    }
  }
  refresh.addEventListener('click', load)
  load()
}
