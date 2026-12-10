import {chainConfig} from './chain-config.js'
import './folio-picker.js'
import {mountWalletButton} from './wallet-session.js'
import {setTitleScene} from '../assets/title-motion.js?v=20b5e55f0d16'

mountWalletButton(document.getElementById('wallet'))

const sidebar = document.getElementById('sidebar')
const nav = sidebar.querySelector('nav')
const toggle = document.getElementById('menu')
const backdrop = document.getElementById('backdrop')
const narrow = matchMedia('(max-width: 800px)')
const workspaceSprite = '/assets/workspace.svg?v=5f67bf4e95b0'
const navigationGroups = [
  { key: 'research', label: 'Research', icon: 'search', pages: [
    { key: 'radar', label: 'Spread Radar', icon: 'spread-radar' }
  ] },
  { key: 'trading', label: 'Trading', icon: 'market-icon', pages: [
    { key: 'markets', label: 'Markets', icon: 'activity' },
    { key: 'trade', label: 'Trade', icon: 'trade-arrows', desk: true },
    { key: 'strategies', label: 'Strategies', icon: 'schedule', desk: true }
  ] },
  { key: 'account', label: 'Account', icon: 'portfolio-icon', pages: [
    { key: 'portfolio', label: 'Portfolio', icon: 'holdings-pie' },
    { key: 'account', label: 'Account & limits', icon: 'limits', desk: true }
  ] },
  { key: 'activity', label: 'Activity', icon: 'receipt-icon', pages: [
    { key: 'transactions', label: 'Your orders', icon: 'order-list' },
    { key: 'receipts', label: 'Batch receipts', icon: 'batch', desk: true }
  ] },
  { key: 'market', label: 'Legacy market', icon: 'archive', pages: [
    { key: 'market/account', label: 'Withdraw', icon: 'withdrawal' },
    { key: 'market/mandate', label: 'Agent access', icon: 'agent-key' },
    { key: 'market/automation', label: 'Instructions', icon: 'instruction-list' },
    { key: 'market/order', label: 'Orders', icon: 'order-book' },
    { key: 'market/batches', label: 'Settlement', icon: 'settlement-bank' }
  ] }
].filter(group=>group.key!=='market' || chainConfig.capabilities?.legacyMarket===true)

function workspaceGlyph(icon) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('aria-hidden', 'true')
  svg.setAttribute('focusable', 'false')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.classList.add('folio-icon')
  svg.dataset.glyph = icon
  const use = document.createElementNS(svg.namespaceURI, 'use')
  use.setAttribute('href', workspaceSprite + '#' + icon)
  const detail = use.cloneNode()
  detail.setAttribute('href', workspaceSprite + '#' + icon + '-detail')
  svg.append(use, detail)
  return svg
}

function navigationLink({ key, label, icon, desk }) {
  const link = document.createElement('a')
  link.dataset.section = key
  link.href = '#' + key
  if (desk) link.id = key + '-view'
  if (key === 'market') link.id = 'market-link'
  const text = document.createElement('span')
  text.className = 'nav-label'
  text.textContent = label
  link.append(workspaceGlyph(icon), text)
  return link
}

function setNavigationGroupExpanded(group, expanded) {
  group.querySelector('.nav-parent').setAttribute('aria-expanded', String(expanded))
  group.querySelector('.nav-children').hidden = !expanded
}

nav.append(navigationLink({ key: 'overview', label: 'Overview', icon: 'grid' }))
for (const { key, label, icon, pages } of navigationGroups) {
  const group = document.createElement('div')
  group.className = 'nav-section'
  if (key === 'market') group.classList.add('nav-archive')
  const button = document.createElement('button')
  button.type = 'button'
  button.className = 'nav-parent'
  button.setAttribute('aria-expanded', 'true')
  button.setAttribute('aria-controls', 'nav-' + key)
  if (key === 'market') button.id = 'market-link'
  const text = document.createElement('span')
  text.className = 'nav-label'
  text.textContent = label
  const chevron = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  chevron.setAttribute('viewBox', '0 0 24 24')
  chevron.setAttribute('aria-hidden', 'true')
  chevron.classList.add('nav-chevron')
  chevron.innerHTML = '<path d="m9 5 7 7-7 7"/>'
  button.append(workspaceGlyph(icon), text, chevron)
  const children = document.createElement('ul')
  children.id = 'nav-' + key
  children.className = 'nav-children'
  children.hidden = false
  children.setAttribute('aria-label', label)
  for (const page of pages) {
    const item = document.createElement('li')
    item.append(navigationLink(page))
    children.append(item)
  }
  button.onclick = () => setNavigationGroupExpanded(group, button.getAttribute('aria-expanded') !== 'true')
  group.append(button, children)
  nav.append(group)
}

const actionGlyphs = [
  ['.banner-action', 'activity'],
  ['#balance-form button', 'search'],
  ['#lookup button', 'receipt-icon'],
  ['#open-account button, #move-funds button', 'portfolio-icon'],
  ['#setup-agent', 'limits'],
  ['#back-to-ticket', 'trade-arrows']
]
export function mountActionGlyphs(root) {
  for (const [selector, glyph] of actionGlyphs) {
    for (const action of root.querySelectorAll(selector)) {
      if (!action.querySelector('svg')) action.prepend(workspaceGlyph(glyph))
    }
  }
}
mountActionGlyphs(document)

const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)')
function playNavigationIcon(control, selected = false) {
  if (!control || reduceMotion.matches) return
  const icon = control.querySelector('.folio-icon')
  if (!icon) return
  const easing = getComputedStyle(icon).getPropertyValue('--glyph-ease').trim()
  for (const layer of icon.querySelectorAll('use')) {
    for (const animation of layer.getAnimations()) animation.cancel()
    const style = getComputedStyle(layer)
    const pose = style.getPropertyValue('--layer-pose').trim() || 'none'
    const trace = style.getPropertyValue('--trace-start').trim() || '0'
    const frames = selected ? [
      { transform: 'none', strokeDashoffset: trace, offset: 0 },
      { transform: pose, offset: .32 },
      { transform: pose, offset: .47 },
      { transform: 'none', strokeDashoffset: '0', offset: 1 }
    ] : [
      { transform: 'none', strokeDashoffset: trace, offset: 0 },
      { transform: pose, offset: .42 },
      { transform: 'none', strokeDashoffset: '0', offset: 1 }
    ]
    // Match the existing CSS timeline: ease each segment, including the return.
    layer.animate(frames.map(frame => ({ ...frame, easing })), { duration: selected ? 600 : 540 })
  }
}
function navigationControl(event) {
  return event.target.closest('a[data-section], button.nav-parent')
}
sidebar.addEventListener('pointerover', event => {
  const control = navigationControl(event)
  if (control && !control.contains(event.relatedTarget)) playNavigationIcon(control)
})
sidebar.addEventListener('pointerdown', event => playNavigationIcon(navigationControl(event), true))
sidebar.addEventListener('focusin', event => {
  const control = navigationControl(event)
  if (control?.matches(':focus-visible')) playNavigationIcon(control)
})
sidebar.addEventListener('click', event => {
  if (event.detail === 0) playNavigationIcon(navigationControl(event), true)
})
reduceMotion.addEventListener('change', () => {
  if (reduceMotion.matches) {
    for (const layer of sidebar.querySelectorAll('.folio-icon use')) {
      for (const animation of layer.getAnimations()) animation.cancel()
    }
  }
})
export function markSection(key) {
  const previous = sidebar.querySelector('[aria-current="page"]')?.dataset.section
  if (previous && previous !== key && !reduceMotion.matches) {
    document.querySelector('.banner-copy')?.animate([
      { opacity: .75, transform: 'translateX(-10px)' },
      { opacity: 1, transform: 'none' }
    ], { duration: 290, easing: 'cubic-bezier(.18,.75,.23,1)' })
  }
  for (const link of sidebar.querySelectorAll('a[data-section]')) {
    if (link.dataset.section === key) link.setAttribute('aria-current', 'page')
    else link.removeAttribute('aria-current')
  }
  const selected = sidebar.querySelector('[aria-current="page"]')
  if (previous !== key) playNavigationIcon(selected, true)
  const parent = selected?.closest('.nav-section')
  for (const group of nav.querySelectorAll('.nav-section')) {
    group.querySelector('.nav-parent').toggleAttribute('data-active', group === parent)
  }
  if (selected) {
    document.getElementById('breadcrumb').textContent = selected.querySelector('.nav-label').textContent
    document.querySelector('.breadcrumbs .crumb').textContent = parent
      ? parent.querySelector('.nav-parent .nav-label').textContent : 'Workspace'
  }
}

function menu(open) {
  document.body.classList.toggle('menu-open', open)
  document.querySelector('main').inert = open
  backdrop.hidden = !open
  toggle.setAttribute('aria-expanded', String(narrow.matches ? open : !sidebar.inert))
  if (open) {
    const selected = sidebar.querySelector('[aria-current="page"]')
    const target = selected?.closest('[hidden]')
      ? selected.closest('.nav-section').querySelector('.nav-parent') : selected || nav.querySelector('a')
    target.focus()
  }
}

function closeNavigation() {
  menu(false)
  toggle.focus()
}

function collapseSidebar(collapsed) {
  document.body.classList.toggle('sidebar-collapsed', collapsed)
  sidebar.inert = collapsed
  toggle.setAttribute('aria-expanded', String(!collapsed))
}

toggle.onclick = () => {
  if (narrow.matches) menu(true)
  else collapseSidebar(!sidebar.inert)
}
backdrop.onclick = closeNavigation
sidebar.addEventListener('click', event => {
  if (event.target.closest('a[data-section]') && !backdrop.hidden) closeNavigation()
})
window.addEventListener('keydown', event => {
  if (!backdrop.hidden && event.key === 'Escape') closeNavigation()
})
function resetNavigation() {
  collapseSidebar(false)
  menu(false)
}
narrow.addEventListener('change', resetNavigation)
resetNavigation()
const deskHeading = document.getElementById('desk-heading')
const deskDescription = document.getElementById('desk-description')
const deskViews = {
  trade: [deskHeading?.textContent, deskDescription?.textContent],
  strategies: ['Schedule daily orders', 'Your agent uses the same quantity and limit price each day.'],
  account: ['Manage trading limits', 'Choose how much your agent can trade per order, per day and in total.'],
  receipts: ['Find a batch receipt', 'Enter a settlement transaction hash to see how many lots matched and at what price.']
}

export function isDeskView(view) {
  return Object.hasOwn(deskViews, view)
}

export function paintDeskView(selected) {
  const [title, description] = deskViews[selected]
  if (deskHeading.textContent !== title) {
    deskHeading.textContent = title
    deskDescription.textContent = description
  }
  document.title = title + ' · REMO · Elysium'
  for (const view of Object.keys(deskViews)) {
    document.getElementById(view + '-desk').hidden = view !== selected
  }
  const marketForm = document.getElementById({
    trade: 'ticket', strategies: 'strategy-form', account: 'open-account', receipts: 'lookup'
  }[selected])
  const marketField = document.getElementById('desk-market-field')
  if (marketForm && marketField && marketField.parentElement !== marketForm) marketForm.prepend(marketField)
  const reference = document.getElementById('venue-price')
  reference.hidden = selected !== 'trade' && selected !== 'strategies'
  if (!reference.hidden) marketForm.querySelector('.desk-field-row').after(reference)
  markSection(selected)
  setTitleScene(document.querySelector('.workspace-banner--desk'), selected)
}

export function showMarketMark(symbol, image) {
  const mark = document.querySelector('.market-identity .market-mark')
  if (image) {
    const img = new Image()
    img.alt = ''
    img.src = image
    mark.replaceChildren(img)
  } else mark.textContent = symbol
  mark.setAttribute('aria-hidden', 'true')
  mark.hidden = false
}
