import {brandLogos} from './stock-branding.js?v=d3f4e2e83181'
// Static image sources already provide first-paint coverage. Keep every surface synchronized.
for (const image of document.querySelectorAll('[data-stock-logo], .stock-node[data-ticker] img')) {
  const symbol = image.dataset.stockLogo || image.closest('[data-ticker]')?.dataset.ticker
  const source = brandLogos.get(symbol)
  if (source && image.getAttribute('src') !== source) image.src = source
}
