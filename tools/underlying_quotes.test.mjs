import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import test from 'node:test'

const read = async name=>JSON.parse(await readFile(new URL('../app/'+name,import.meta.url)))
const seed = Object.entries({NVDA:'218647',SPY:'258981',QQQ:'238029',MU:'207106',TSLA:'24812378',AAPL:'36276',GOOGL:'140864',META:'45563793',MSFT:'205778',AMZN:'45294',SPCX:'1079652646'}).map(([symbol,issue_id])=>({symbol,issue_id,last:'100.00',previous_day_closing:'100.00',change_pct:'0.00%',last_time:new Date().toISOString(),realTime:'true',code:0,currencyCode:'USD'}))
const catalog = await read('private-stock-catalog.json')
const {yahooChartQuote} = await import('../app/underlying-quotes.js')

const yahooPayload = ({meta = {}, timestamp = [], close = []} = {}) => ({chart:{error:null,result:[{
  meta:{symbol:'NVDA',currency:'USD',chartPreviousClose:100,regularMarketPrice:102,regularMarketTime:10000,
    dataGranularity:'1m',currentTradingPeriod:{pre:{start:10000,end:11000},
      regular:{start:11000,end:12000},post:{start:12000,end:13000}}, ...meta},
  timestamp,indicators:{quote:[{close}]}
}]}})

test('Yahoo keeps the timestamp of the latest valid premarket or postmarket candle', () => {
  const pre = yahooPayload({timestamp:[10300,10360,10420,10500],close:[103,104,null,105]})
  assert.deepEqual(yahooChartQuote(pre,'NVDA',10450),{symbol:'NVDA',source:'Yahoo Finance',currency:'USD',
    price:104,previousClose:100,asOf:10360,session:'premarket'})
  const post = yahooPayload({timestamp:[11940,12000,12060],close:[104,106,107]})
  assert.deepEqual(yahooChartQuote(post,'NVDA',12099),{symbol:'NVDA',source:'Yahoo Finance',currency:'USD',
    price:107,previousClose:100,asOf:12060,session:'postmarket'})
})

test('Yahoo rejects the wrong ticker, non-USD quotes and future or invalid regular metadata', () => {
  for (const meta of [{symbol:'AAPL'},{currency:'CAD'},{regularMarketTime:12001},{regularMarketTime:10000.5},
    {regularMarketPrice:0},{chartPreviousClose:NaN},{chartPreviousClose:'100'}]) {
    assert.equal(yahooChartQuote(yahooPayload({meta}),'NVDA',12000),undefined)
  }
  const old = yahooPayload({timestamp:[10360],close:[104]})
  assert.deepEqual(yahooChartQuote(old,'NVDA',12000),{symbol:'NVDA',source:'Yahoo Finance',currency:'USD',
    price:102,previousClose:100,asOf:10000,session:'regular'})
})

test('regular US listings use a matched USD quote and prior close with per-row fallback',async t=>{
  let incoming = seed
  t.mock.method(globalThis,'fetch',async url=>{
    if (url.protocol === 'file:') return Response.json(seed)
    assert.deepEqual(url.searchParams.get('symbols').split('|').sort(),seed.map(row=>row.symbol).sort())
    return Response.json({FormattedQuoteResult:{FormattedQuote:incoming}})
  })
  const {loadUnderlyingQuotes,capturedUnderlyingRows} = await import('../app/underlying-quotes.js')
  const first = await loadUnderlyingQuotes()
  assert.equal(first.status,'live')
  assert.equal(Object.keys(first.quotes).length,15)
  assert.equal(first.quotes.EQAAPL.underlyingSymbol,'AAPL')
  assert.equal(first.quotes.EQNVDA.price,first.quotes.NVDA.price)
  assert.equal(first.quotes.EQNVDA.underlyingSymbol,'NVDA')
  assert.equal(first.quotes.ANT,undefined)
  assert.equal(first.quotes.EQANT,undefined)
  assert.equal(first.quotes.SKHY,undefined)
  assert.equal(capturedUnderlyingRows().length,seed.length)
  assert.ok(capturedUnderlyingRows().every(row=>seed.some(known=>known.symbol===row.symbol)))
  for (const [symbol,row] of Object.entries(first.quotes)) {
    assert.ok(row.price > 0 && row.previousClose > 0 && row.asOf > 0,symbol)
    assert.equal(row.cached,false)
  }
  const sample = seed.find(row=>row.symbol === 'NVDA')
  const row = first.quotes.NVDA
  incoming = [{...sample,last:sample.previous_day_closing,change_pct:'0.00%'}]
  const flat = await loadUnderlyingQuotes()
  assert.equal(flat.status,'partial')
  assert.equal(flat.quotes.NVDA.changePct,0)
  assert.equal(flat.quotes.SPY.cached,true)
  assert.equal(flat.quotes.NVDA.asOf,row.asOf)
  for (const invalid of [{issue_id:'old-fund'},{currencyCode:'CAD'},{previous_day_closing:'0'},
    {last:'N/A'},{last_time:'N/A'},{change_pct:'+490.00%'}]) {
    incoming = [{...sample,...invalid}]
    const failed = await loadUnderlyingQuotes()
    assert.equal(failed.status,'cached')
    assert.equal(failed.quotes.NVDA.cached,true)
    assert.equal(failed.quotes.NVDA.changePct,0)
  }
})

test('snapshot refresh keeps newer observations and updates Yahoo source and session', async t => {
  const now = Math.floor(Date.now()/1000)
  const pre = {symbol:'NVDA',source:'Yahoo Finance',currency:'USD',price:104,previousClose:100,asOf:now-60,session:'premarket'}
  const saved = [pre]
  const cnbc = seed.find(row=>row.symbol==='NVDA')
  let incoming = [...seed.filter(row=>row.symbol!=='NVDA'),{...cnbc,last_time:new Date((now-120)*1000).toISOString()}]
  t.mock.method(globalThis,'fetch',async url=>Response.json(url.protocol==='file:' ? saved :
    {FormattedQuoteResult:{FormattedQuote:incoming}}))
  const {loadUnderlyingQuotes,capturedUnderlyingRows} = await import('../app/underlying-quotes.js?yahoo-fallback')
  const first = await loadUnderlyingQuotes({fallback:async symbols=>{
    assert.deepEqual(symbols,['NVDA'])
    return [{...pre,asOf:now-80,price:80}]
  }})
  assert.equal(first.quotes.NVDA.price,104)
  assert.equal(first.quotes.NVDA.source,'Yahoo Finance')
  assert.equal(first.quotes.NVDA.session,'premarket')
  assert.equal(first.quotes.NVDA.cached,true)
  assert.equal(first.quotes.SPY.source,'CNBC')
  assert.equal(capturedUnderlyingRows().find(row=>row.symbol==='NVDA').issue_id,undefined)

  saved[0] = {...pre,asOf:now-20,price:106,session:'regular'}
  const second = await loadUnderlyingQuotes()
  assert.equal(second.quotes.NVDA.asOf,now-20)
  assert.equal(second.quotes.NVDA.price,106)
  assert.equal(second.quotes.NVDA.session,'regular')

  incoming = [...incoming.filter(row=>row.symbol!=='NVDA'),{...cnbc,last_time:new Date((now-20)*1000).toISOString()}]
  const third = await loadUnderlyingQuotes({fallback:async () => assert.fail('CNBC is current for every symbol')})
  assert.equal(third.quotes.NVDA.source,'CNBC')
})
