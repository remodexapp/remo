import {brandLogos} from '../assets/stock-branding.js?v=d3f4e2e83181'
import {underlyingSymbol} from './stock-metadata.js'
import catalog from './private-stock-catalog.json' with {type:'json'}
export const stockLogos = new Map(brandLogos)
for (const symbol of Object.keys(catalog.markets)) {
  const source = stockLogos.get(underlyingSymbol(symbol))
  if (source) stockLogos.set(symbol,source)
}
