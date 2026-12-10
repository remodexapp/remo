// TradingView's US listing IDs for the underlying assets in the token directory.
const exchanges = {
  AAPL: 'NASDAQ', AMD: 'NASDAQ', AMZN: 'NASDAQ', ASML: 'NASDAQ',
  BABA: 'NYSE', CLSK: 'NASDAQ', COIN: 'NASDAQ', CRCL: 'NYSE', CRWV: 'NASDAQ',
  DELL: 'NYSE', EWY: 'AMEX', GME: 'NYSE', GOOGL: 'NASDAQ',
  INTC: 'NASDAQ', IONQ: 'NYSE', META: 'NASDAQ', MSFT: 'NASDAQ', MSTR: 'NASDAQ',
  MU: 'NASDAQ', NBIS: 'NASDAQ', NVDA: 'NASDAQ', ORCL: 'NYSE', PLTR: 'NASDAQ',
  QQQ: 'NASDAQ', RGTI: 'NASDAQ', RKLB: 'NASDAQ', SGOV: 'NYSE', SLV: 'AMEX',
  SNDK: 'NASDAQ', SPCX: 'NASDAQ', SPY: 'AMEX', TSLA: 'NASDAQ',
  TSM: 'NYSE', USAR: 'NASDAQ', USO: 'AMEX'
}

export function tradingViewSymbol(symbol) {
  symbol=underlyingSymbol(symbol)
  if (Object.hasOwn(exchanges, symbol)) return exchanges[symbol] + ':' + symbol
}
import {underlyingSymbol} from './stock-metadata.js'
