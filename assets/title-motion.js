// Published stock footage, attribution and licenses: title-animations/sources.json.
const scenes = new Set(['overview', 'markets', 'spread-radar', 'trade', 'strategies', 'portfolio', 'account', 'transactions', 'receipts', 'market'])
const controllers = new Map()
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)')
const visibility = new IntersectionObserver(entries => {
  for (const entry of entries) {
    const controller = controllers.get(entry.target)
    if (!controller) continue
    controller.visible = entry.isIntersecting
    controller.updatePlayback()
  }
})

export function setTitleScene(element, scene) {
  if (!element || !scenes.has(scene)) return
  const existing = controllers.get(element)
  if (existing) return existing.setScene(scene)
  const layer = document.createElement('div')
  layer.className = 'title-animation'
  layer.setAttribute('aria-hidden', 'true')
  element.prepend(layer)
  let video, currentScene, ready = false
  const controller = {
    visible: false,
    updatePlayback() {
      if (!video && this.visible) {
        const loadingVideo = document.createElement('video')
        loadingVideo.muted = true
        loadingVideo.loop = true
        loadingVideo.playsInline = true
        loadingVideo.preload = 'auto'
        loadingVideo.setAttribute('tabindex', '-1')
        loadingVideo.src = `/assets/title-animations/${currentScene}.mp4`
        video = loadingVideo
        layer.append(video)
        video.addEventListener('loadeddata', () => {
          if (video !== loadingVideo) return
          ready = true
          layer.dataset.loaded = 'true'
          this.updatePlayback()
        }, { once: true })
        video.addEventListener('error', () => {
          if (video === loadingVideo) layer.dataset.loaded = 'false'
        }, { once: true })
      }
      if (!ready) return
      if (reducedMotion.matches) {
        video.pause()
        const poster = Math.min(2, video.duration || 0)
        if (Math.abs(video.currentTime - poster) > .05) video.currentTime = poster
      } else if (this.visible && !document.hidden) {
        video.play().catch(() => {})
      } else {
        video.pause()
      }
    },
    setScene(nextScene) {
      if (currentScene === nextScene) return
      if (video) {
        video.pause()
        video.removeAttribute('src')
        video.load()
        video.remove()
      }
      video = undefined
      ready = false
      currentScene = nextScene
      element.dataset.titleScene = nextScene
      delete layer.dataset.loaded
      this.updatePlayback()
    }
  }
  controllers.set(element, controller)
  controller.setScene(scene)
  visibility.observe(element)
}

function updatePlayback() {
  for (const controller of controllers.values()) controller.updatePlayback()
}
reducedMotion.addEventListener('change', updatePlayback)
document.addEventListener('visibilitychange', updatePlayback)

for (const element of document.querySelectorAll('[data-title-scene]')) {
  setTitleScene(element, element.dataset.titleScene)
}
