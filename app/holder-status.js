import {isTokenConfigured, loadHolderConfig} from './holder-utility.js'

export function renderHolderContract(output, config) {
  if (config && isTokenConfigured(config)) {
    if (output.firstElementChild?.textContent === config.address) return
    const link = document.createElement('a')
    link.className = 'docs-inline-link'
    link.href = 'https://elyscan.live/address/' + config.address
    link.textContent = config.address
    output.replaceChildren(link)
    return
  }
  const message = config ? 'Waiting for the token launch' : 'Token status unavailable'
  if (output.textContent !== message) output.textContent = message
}

export function watchHolderBinding(elements, update, signal) {
  const visible = new Set()
  let timer, reading = false
  async function refresh() {
    if (signal?.aborted || document.hidden || !visible.size || reading) return
    reading = true
    let config = null
    try {
      config = {...await loadHolderConfig()}
    } catch { /* Retry the public binding on the next poll. */ }
    try {
      if (!signal?.aborted && !document.hidden && visible.size) await update(config)
    } finally {
      reading = false
    }
  }
  function schedule() {
    clearInterval(timer)
    if (!document.hidden && visible.size) {
      void refresh()
      timer = setInterval(refresh, 5000)
    }
  }
  const observer = new IntersectionObserver(entries => {
    for (const entry of entries) {
      if (entry.isIntersecting) visible.add(entry.target)
      else visible.delete(entry.target)
    }
    schedule()
  })
  elements.forEach(element => observer.observe(element))
  document.addEventListener('visibilitychange', schedule, {signal})
  signal?.addEventListener('abort', () => {
    observer.disconnect()
    clearInterval(timer)
    visible.clear()
  }, {once:true})
}
