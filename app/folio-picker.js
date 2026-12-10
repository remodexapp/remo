import { stockLogos } from './stock-logos.js'

const list = document.createElement('div')
list.className = 'folio-listbox'
list.id = 'folio-options'
list.setAttribute('role', 'listbox')
list.hidden = true
document.body.append(list)

let openPicker
let activeOption
let matches = ''
let lastKey = 0

function optionImage(option) {
  const src = stockLogos.get(option?.value) || stockLogos.get(option?.label)
  if (!src) return null
  const img = new Image(24, 24)
  img.alt = ''
  img.src = src
  img.className = 'folio-option-logo'
  return img
}

function closeList() {
  if (!openPicker) return
  openPicker.trigger.setAttribute('aria-expanded', 'false')
  openPicker.trigger.removeAttribute('aria-activedescendant')
  list.hidden = true
  list.replaceChildren()
  openPicker = activeOption = null
  matches = ''
}

function placeList() {
  if (!openPicker) return
  const rect = openPicker.trigger.getBoundingClientRect()
  const viewport = window.visualViewport
  const top = viewport?.offsetTop ?? 0
  const left = viewport?.offsetLeft ?? 0
  const right = left + (viewport?.width ?? document.documentElement.clientWidth)
  const bottom = top + (viewport?.height ?? innerHeight)
  if (!rect.height || rect.bottom < top || rect.top > bottom) return closeList()
  const width = Math.min(Math.max(rect.width, 196), right - left - 16)
  const below = bottom - rect.bottom - 12
  const above = rect.top - top - 12
  const up = below < Math.min(280, list.children.length * 44 + 12) && above > below
  Object.assign(list.style, {
    width: width + 'px',
    left: Math.max(left + 8, Math.min(rect.left, right - 8 - width)) + 'px',
    maxHeight: Math.min(320, Math.max(0, up ? above : below)) + 'px',
    top: up ? 'auto' : rect.bottom + 4 + 'px',
    bottom: up ? document.documentElement.clientHeight - rect.top + 4 + 'px' : 'auto'
  })
  list.dataset.placement = up ? 'above' : 'below'
}

function highlight(row, reveal = true) {
  if (!row || row.getAttribute('aria-disabled') === 'true') return
  activeOption?.removeAttribute('data-active')
  activeOption = row
  row.dataset.active = ''
  openPicker.trigger.setAttribute('aria-activedescendant', row.id)
  if (reveal) row.scrollIntoView({ block: 'nearest', inline: 'nearest' })
}

function renderList(preferredIndex) {
  const { select, trigger } = openPicker
  const rows = []
  for (const option of select.options) {
    if (option.closest('[hidden]')) continue
    const row = document.createElement('div')
    row.id = 'folio-option-' + option.index
    row.dataset.index = option.index
    row.setAttribute('role', 'option')
    row.setAttribute('aria-selected', String(option.selected))
    if (option.matches(':disabled')) row.setAttribute('aria-disabled', 'true')
    const img = optionImage(option)
    if (img) row.append(img)
    const caption = document.createElement('span')
    caption.textContent = option.label
    row.append(caption)
    rows.push(row)
  }
  if (!rows.length) return closeList()
  list.replaceChildren(...rows)
  trigger.removeAttribute('aria-activedescendant')
  activeOption = null
  list.setAttribute('aria-label', trigger.getAttribute('aria-label'))
  list.hidden = false
  placeList()
  if (!openPicker) return
  const enabled = rows.filter(row => !row.hasAttribute('aria-disabled'))
  highlight(enabled.find(row => row.dataset.index === preferredIndex)
    || enabled.find(row => row.getAttribute('aria-selected') === 'true') || enabled[0])
}

function openList(picker) {
  if (picker.select.matches(':disabled') || picker.select.closest('[hidden], [inert]') || !picker.select.options.length) return
  closeList()
  openPicker = picker
  picker.trigger.setAttribute('aria-expanded', 'true')
  renderList()
}

function commit(row) {
  if (!row || !openPicker) return
  const { select } = openPicker
  const option = select.options[Number(row.dataset.index)]
  if (!option || select.matches(':disabled') || option.matches(':disabled') || option.closest('[hidden]')) return
  closeList()
  if (option.selected) return
  select.selectedIndex = option.index
  select.dispatchEvent(new Event('input', { bubbles: true }))
  select.dispatchEvent(new Event('change', { bubbles: true }))
}

function handleKey(event, picker) {
  if (event.ctrlKey || event.metaKey || picker.select.matches(':disabled')) return
  const { key } = event
  const expanded = openPicker === picker
  if (key === 'Tab') return closeList()
  if (key === 'Escape') {
    if (expanded) {
      event.preventDefault()
      event.stopPropagation()
      closeList()
    }
    return
  }
  const movement = ['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(key)
  const activate = key === 'Enter' || key === ' '
  const typing = key.length === 1 && !activate && !event.altKey
  if (!movement && !activate && !typing) return
  event.preventDefault()
  if (activate) return expanded ? commit(activeOption) : openList(picker)
  if (!expanded) openList(picker)
  if (!openPicker) return
  const rows = [...list.children].filter(row => !row.hasAttribute('aria-disabled'))
  const index = rows.indexOf(activeOption)
  if (key === 'Home') highlight(rows[0])
  else if (key === 'End') highlight(rows.at(-1))
  else if (key === 'ArrowDown' && expanded) highlight(rows[Math.min(index + 1, rows.length - 1)])
  else if (key === 'ArrowUp' && expanded) highlight(rows[Math.max(index - 1, 0)])
  else if (typing) {
    const now = performance.now()
    const letter = key.toLocaleLowerCase()
    matches = now - lastKey < 650 && matches !== letter ? matches + letter : letter
    lastKey = now
    const start = matches.length > 1 ? Math.max(index, 0) : index + 1
    const ordered = rows.slice(start).concat(rows.slice(0, start))
    highlight(ordered.find(row => row.textContent.trim().toLocaleLowerCase().startsWith(matches)))
  }
}

function enhance(select, signal) {
  const label = select.labels[0]
  const name = select.getAttribute('aria-label') || [...label.childNodes]
    .filter(node => node !== select).map(node => node.textContent).join(' ').trim()
  const trigger = document.createElement('span')
  trigger.className = 'folio-picker'
  trigger.setAttribute('role', 'combobox')
  trigger.setAttribute('aria-label', name)
  trigger.setAttribute('aria-haspopup', 'listbox')
  trigger.setAttribute('aria-controls', list.id)
  trigger.setAttribute('aria-expanded', 'false')
  const value = document.createElement('span')
  value.className = 'folio-picker-value'
  trigger.append(value)
  const picker = { select, trigger }
  let lastSelected
  const sync = () => {
    const option = select.options[select.selectedIndex]
    value.textContent = option?.label ?? ''
    trigger.querySelector('img')?.remove()
    if (select.name === 'asset') {
      const img = optionImage(option)
      if (img) trigger.prepend(img)
    }
    const disabled = select.matches(':disabled')
    trigger.tabIndex = disabled ? -1 : 0
    trigger.setAttribute('aria-disabled', String(disabled))
    trigger.hidden = select.hidden
    if (openPicker === picker) {
      if (disabled || select.closest('[hidden], [inert]')) closeList()
      else renderList(lastSelected === option ? activeOption?.dataset.index : undefined)
    }
    lastSelected = option
  }

  // Assignment during order recovery and prefilling emits no native change event.
  // Mirror those writes on this control while preserving standard form semantics.
  for (const key of ['value', 'selectedIndex']) {
    const descriptor = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, key)
    Object.defineProperty(select, key, {
      configurable: true, get: descriptor.get,
      set(value) { descriptor.set.call(this, value); sync() }
    })
  }
  select.addEventListener('change', sync)
  select.addEventListener('input', sync)
  select.form?.addEventListener('reset', () => queueMicrotask(sync))
  const observer = new MutationObserver(sync)
  observer.observe(select, {
    childList: true, subtree: true, characterData: true, attributes: true,
    attributeFilter: ['disabled', 'hidden', 'selected', 'label', 'value']
  })
  for (let parent = select.parentElement; parent; parent = parent.parentElement) {
    if (signal && parent.id === 'desk-operation') {
      observer.observe(parent, { attributes: true, attributeFilter: ['hidden', 'inert'] })
      break
    }
    observer.observe(parent, { attributes: true, attributeFilter: ['disabled', 'hidden', 'inert'] })
  }
  signal?.addEventListener('abort', () => {
    observer.disconnect()
    if (openPicker === picker) closeList()
  }, {once:true})

  const toggle = event => {
    // The wrapping label would otherwise also activate the backing native control.
    event.preventDefault()
    if (select.matches(':disabled')) return
    trigger.focus({ preventScroll: true })
    if (openPicker === picker) closeList()
    else openList(picker)
  }
  const clickTarget = label || trigger
  clickTarget.addEventListener('click', toggle)
  trigger.addEventListener('keydown', event => handleKey(event, picker))
  trigger.addEventListener('blur', () => { if (openPicker === picker) closeList() })
  select.after(trigger)
  select.classList.add('folio-native')
  sync()
}

list.addEventListener('mousedown', event => event.preventDefault())
list.addEventListener('click', event => commit(event.target.closest('[role="option"]')))
document.addEventListener('pointerdown', event => {
  if (openPicker && !list.contains(event.target) && !openPicker.trigger.contains(event.target)
      && !openPicker.select.labels[0]?.contains(event.target)) closeList()
})
document.addEventListener('scroll', event => { if (event.target !== list) placeList() }, true)
window.addEventListener('resize', placeList)
window.visualViewport?.addEventListener('resize', placeList)
window.visualViewport?.addEventListener('scroll', placeList)
window.addEventListener('pagehide', closeList)
export function enhancePickers(root, signal) {
  for (const select of root.querySelectorAll('select:not(.folio-native)')) enhance(select, signal)
}
enhancePickers(document)
