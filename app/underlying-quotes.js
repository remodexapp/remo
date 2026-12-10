import catalog from './private-stock-catalog.json' with {type:'json'}
import {underlyingSymbol} from './stock-metadata.js'
// CNBC listing identifiers pin the US shares, ADRs and funds, including SpaceX's Nasdaq listing.
const listings = {
  NVDA: '218647', AAPL: '36276', AMD: '44307', AMZN: '45294', ASML: '49137',
  BABA: '78118731', CLSK: '33144330', COIN: '652573085', CRCL: '990953911', CRWV: '975417647',
  DELL: '507527580', EWY: '103540', GME: '139905', GOOGL: '140864', INTC: '167459',
  IONQ: '636213817', META: '45563793', MSFT: '205778', MSTR: '206090', MU: '207106',
  NBIS: '34458806', ORCL: '222854', PLTR: '618436812', QQQ: '238029', RGTI: '654722884',
  RKLB: '628953785', SGOV: '597886577', SLV: '4704576', SNDK: '964642122', SPCX: '1079652646',
  SPY: '258981', TSLA: '24812378', TSM: '272831', USAR: '814032325', USO: '4567385'
}

const symbols = [...new Set(Object.keys(catalog.markets).map(underlyingSymbol))].filter(symbol=>Object.hasOwn(listings,symbol))
const scopedSymbols=new Set(symbols)
const endpoint = new URL('https://quote.cnbc.com/quote-html-webservice/restQuote/symbolType/symbol')
endpoint.search = new URLSearchParams({symbols:symbols.join('|'),requestMethod:'itv',output:'json',noform:'1',
  fund:'1',exthrs:'1',partnerId:'2'})
const cacheKey = 'newleaf-ely-99901:cnbc-regular-quotes:v1'
const yahooSource = 'Yahoo Finance'
const sessions = [['pre','premarket'],['regular','regular'],['post','postmarket']]
const currentQuote = (asOf, now) => asOf >= now - 900
const priceValid = value => Number.isFinite(value) && value > 0
const timestampValid = (value, now) => Number.isSafeInteger(value) && value > 0 && value <= now
const rows = new Map()
let restored = false
let seedRequest
let activeRequest

export function hasUnderlyingListing(symbol) {
  return Object.hasOwn(listings,underlyingSymbol(symbol))
}

function amount(value) {
  if (typeof value !== 'string' || !/^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/.test(value)) return NaN
  return Number(value.replaceAll(',', ''))
}

// Only the top-level regular quote belongs here. Extended-hours quotes use a different baseline.
function cnbcQuote(row, now) {
  if (!row || !scopedSymbols.has(row.symbol) || row.issue_id !== listings[row.symbol] ||
      row.code !== 0 || row.currencyCode !== 'USD') return
  const price = amount(row.last)
  const previousClose = amount(row.previous_day_closing)
  if (!(price > 0 && previousClose > 0 && Number.isFinite(price) && Number.isFinite(previousClose))) return
  if (typeof row.last_time !== 'string' || !/(?:Z|[+-]\d\d:?\d\d)$/.test(row.last_time)) return
  const asOf = Math.floor(Date.parse(row.last_time.replace(/([+-]\d\d)(\d\d)$/, '$1:$2'))/1000)
  if (!timestampValid(asOf, now)) return
  const calculated = (price-previousClose)/previousClose*100
  if (!Number.isFinite(calculated)) return
  // Withhold inconsistent corporate-action baselines. Allow for the provider rounding USD to cents.
  const changePct = /^[+-]?\d+(\.\d+)?%$/.test(row.change_pct) ? parseFloat(row.change_pct) : calculated
  if (Math.abs(changePct-calculated) > 0.015 + (1+price/previousClose)*0.5/previousClose) return
  return {price,previousClose,changePct,asOf,currency:'USD',source:'CNBC',session:'regular',
    delayMinutes:row.realTime === 'true' ? 0 : null}
}

function yahooQuote(row, now) {
  if (!scopedSymbols.has(row.symbol) || row.currency !== 'USD' ||
      !priceValid(row.price) || !priceValid(row.previousClose) || !timestampValid(row.asOf, now) ||
      !sessions.some(([,session]) => row.session === session)) return
  const changePct = (row.price-row.previousClose)/row.previousClose*100
  if (!Number.isFinite(changePct)) return
  return {price:row.price,previousClose:row.previousClose,asOf:row.asOf,currency:'USD',
    source:yahooSource,session:row.session,changePct,delayMinutes:null}
}

// Use Yahoo's own session windows. A candle timestamp marks its minute, even during extended hours.
export function yahooChartQuote(payload, symbol, now = Date.now()/1000) {
  const chart = payload?.chart
  if (chart?.error || chart?.result?.length !== 1 || !scopedSymbols.has(symbol)) return
  const {meta, timestamp, indicators} = chart.result[0] ?? {}
  if (meta?.symbol !== symbol || meta.currency !== 'USD') return
  const {currentTradingPeriod, regularMarketPrice, regularMarketTime} = meta
  const previousClose = meta.chartPreviousClose ?? meta.previousClose
  const row = {symbol,source:yahooSource,currency:'USD',previousClose}
  if (!priceValid(previousClose)) return

  const closes = indicators?.quote?.[0]?.close
  let candle
  if (meta.dataGranularity === '1m' && Array.isArray(timestamp) && Array.isArray(closes) && timestamp.length === closes.length) {
    for (const [index, asOf] of timestamp.entries()) {
      const price = closes[index]
      if (!timestampValid(asOf, now) || !currentQuote(asOf, now) ||
          !priceValid(price) || asOf <= (candle?.asOf ?? 0)) continue
      const period = sessions.find(([key]) => {
        const {start, end} = currentTradingPeriod?.[key] ?? {}
        return Number.isSafeInteger(start) && start > 0 && Number.isSafeInteger(end) && start <= asOf && asOf < end
      })
      if (period) candle = {...row,price,asOf,session:period[1]}
    }
  }
  const regular = {...row,price:regularMarketPrice,asOf:regularMarketTime,session:'regular'}
  if (candle && (!yahooQuote(regular, now) || candle.asOf >= regular.asOf)) return candle
  if (yahooQuote(regular, now)) return regular
}

function merge(incoming, fresh) {
  if (!Array.isArray(incoming)) return
  const now = Date.now()/1000
  for (const row of incoming) {
    if (!row) continue
    const yahoo = row.source === yahooSource
    const value = yahoo ? yahooQuote(row,now) : cnbcQuote(row,now)
    if (!value) continue
    const current = rows.get(row.symbol)?.value
    if (current && (value.asOf < current.asOf || (value.asOf === current.asOf &&
        (value.source === current.source ? !fresh : yahoo)))) continue
    // Store only the provider fields required to validate and reconstruct a quote.
    const {symbol,issue_id,last,previous_day_closing,change_pct,last_time,realTime,code,currencyCode} = row
    const raw = yahoo
      ? {symbol,source:yahooSource,currency:'USD',price:value.price,previousClose:value.previousClose,asOf:value.asOf,session:value.session}
      : {symbol,issue_id,last,previous_day_closing,change_pct,last_time,realTime,code,currencyCode}
    rows.set(symbol,{value,raw})
    if (currentQuote(value.asOf, now)) fresh?.add(symbol)
  }
}

function result(fresh = new Set()) {
  const quotes = Object.fromEntries(Object.keys(catalog.markets).flatMap(symbol=>{
    const underlying=underlyingSymbol(symbol), row=rows.get(underlying)
    return row?[[symbol,{...row.value,underlyingSymbol:underlying,cached:!fresh.has(underlying)}]]:[]
  }))
  const status = fresh.size === symbols.length ? 'live' : fresh.size ? 'partial' : rows.size ? 'cached' : 'unavailable'
  return {quotes,status}
}

export function readUnderlyingQuotes() {
  if (!restored) {
    restored = true
    try { merge(JSON.parse(localStorage.getItem(cacheKey))) } catch {}
  }
  return result()
}

export function seedUnderlyingQuotes(raw) {
  merge(raw)
}

export function loadSavedUnderlyingQuotes() {
  readUnderlyingQuotes()
  seedRequest ??= fetch(new URL('./underlying-quotes.json',import.meta.url),{cache:'no-store',signal:AbortSignal.timeout(4000)})
    .then(response=>response.ok ? response.json() : []).then(data=>merge(data)).catch(()=>{})
    .finally(()=>{ seedRequest = undefined })
  return seedRequest.then(()=>result())
}

async function refresh({headers, fallback}) {
  const saved = loadSavedUnderlyingQuotes()
  const fresh = new Set()
  let cnbc
  try {
    const response = await fetch(endpoint,{cache:'no-store',credentials:'omit',headers,signal:AbortSignal.timeout(7000)})
    if (response.ok) cnbc = (await response.json()).FormattedQuoteResult?.FormattedQuote
  } catch {}
  await saved
  merge(cnbc,fresh)
  if (fallback) {
    const now = Date.now()/1000
    const missing = symbols.filter(symbol => {
      const current = rows.get(symbol)?.value
      return current?.source !== 'CNBC' || !currentQuote(current.asOf, now)
    })
    if (missing.length) merge(await fallback(missing),fresh)
  }
  if (fresh.size) {
    try { localStorage.setItem(cacheKey,JSON.stringify(Array.from(rows.values(),({raw})=>raw))) } catch {}
  }
  return result(fresh)
}

export function loadUnderlyingQuotes(options = {}) {
  activeRequest ??= refresh(options).finally(()=>{ activeRequest = undefined })
  return activeRequest
}

// The ELY snapshot publisher exports only validated provider fields, never synthetic ticks.
export function capturedUnderlyingRows() {
  return Array.from(rows.values(),({raw})=>({...raw}))
}
