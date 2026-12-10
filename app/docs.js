import {renderHolderContract, watchHolderBinding} from './holder-status.js'

export function mountDocs(root) {
  const contract = root.querySelector('#docs-holder-contract')
  watchHolderBinding([contract], config => renderHolderContract(contract, config))
  const contents = root.querySelector('.docs-contents')
  const list = contents.querySelector('ol')
  const chapters = [...root.querySelectorAll('.docs-articles > article')]
  const header = document.querySelector('.app-header')
  const compact = matchMedia('(max-width: 980px)')
  const links = chapters.map(chapter => {
    const item = document.createElement('li')
    const link = document.createElement('a')
    link.href = '#' + chapter.id
    link.textContent = chapter.querySelector('h2').textContent
    item.append(link)
    list.append(item)
    return link
  })
  let active
  let frame

  function updateCurrent() {
    frame = undefined
    if (root.hidden) return
    const boundary = header.getBoundingClientRect().bottom + 56
    let current = 0
    for (let index = 1; index < chapters.length; index++) {
      if (chapters[index].getBoundingClientRect().top > boundary) break
      current = index
    }
    const scroller = document.scrollingElement
    if (scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 2) current = chapters.length - 1
    const link = links[current]
    if (link === active) return
    active?.removeAttribute('aria-current')
    link.setAttribute('aria-current', 'location')
    active = link
    if (!contents.open) return
    const rail = list.getBoundingClientRect()
    const row = link.getBoundingClientRect()
    if (row.top < rail.top) list.scrollTop += row.top - rail.top
    if (row.bottom > rail.bottom) list.scrollTop += row.bottom - rail.bottom
  }

  function updateContents() { contents.open = !compact.matches }
  compact.addEventListener('change', updateContents)
  updateContents()
  list.addEventListener('click', event => {
    if (compact.matches && event.target.closest('a') &&
        !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) contents.open = false
  })
  window.addEventListener('scroll', () => {
    if (!root.hidden && frame === undefined) frame = requestAnimationFrame(updateCurrent)
  }, {passive:true})

  return {
    show(key) {
      const chapter = chapters.find(section => section.id === 'docs/' + key)
      requestAnimationFrame(() => {
        if (root.hidden) return
        if (chapter) chapter.scrollIntoView({block:'start'})
        else window.scrollTo(0, 0)
        if (frame !== undefined) cancelAnimationFrame(frame)
        updateCurrent()
      })
    }
  }
}
