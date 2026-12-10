import catalog from './private-stock-catalog.json' with {type:'json'}

// Issuer variants retain distinct market IDs while sharing an informational underlying quote.
export function underlyingSymbol(symbol) {
  return catalog.markets[symbol]?.underlyingSymbol ?? symbol
}

export function stockDecimals(symbol) {
  const asset = catalog.markets[symbol]
  if (!asset || ![8,18].includes(asset.decimals)) throw Error('Unverified stock token precision for ' + symbol + '.')
  return asset.decimals
}

export function stockUnit(symbol) {
  return 10n ** BigInt(stockDecimals(symbol))
}
