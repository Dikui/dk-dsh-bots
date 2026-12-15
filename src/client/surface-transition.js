import { reducedEffects } from './effects.js'
import { LAYER } from './ui/layers.js'

// The sidebar unmounts at the handoff. Keep the short-lived cover owned by the
// plugin instead, so it can finish revealing either surface or be disposed early.
export function surfaceTransition() {
  let active
  function start(button, mode, effects, commit) {
    if (active) return
    const doc = button?.ownerDocument
    const view = doc?.defaultView
    if (!view || doc.hidden || effects !== 'full' || reducedEffects()) return commit()
    const icon = button.querySelector('svg, img')
    const box = icon?.getBoundingClientRect()
    if (!box?.width || !box.height || !icon.animate) return commit()

    const duration = mode === 'bot' ? 720 : 620
    const layer = doc.createElement('div')
    const backdrop = doc.createElement('div')
    const copy = icon.cloneNode(true)
    const ink = doc.body.hasAttribute('data-ds-dark-theme') ? 'white' : 'black'
    const x = box.left + box.width / 2 - view.innerWidth / 2
    const y = box.top + box.height / 2 - view.innerHeight / 2
    const zoom = 2 * Math.hypot(view.innerWidth, view.innerHeight) / box.width
    layer.setAttribute('aria-hidden', 'true')
    Object.assign(layer.style, { position: 'fixed', inset: '0', overflow: 'hidden', pointerEvents: 'none', zIndex: String(LAYER.DRAG), color: ink })
    Object.assign(backdrop.style, { position: 'absolute', inset: '0', backgroundColor: ink })
    Object.assign(copy.style, {
      position: 'absolute', left: '50%', top: '50%', width: `${box.width}px`, height: `${box.height}px`,
      visibility: 'visible', transformOrigin: 'center', borderRadius: icon.localName === 'img' ? '50%' : '',
      filter: icon.localName === 'img' ? 'none' : `brightness(0)${ink === 'white' ? ' invert(1)' : ''}`,
    })
    // Keep the source SVG's masks addressable only once, even if the slot
    // is withdrawn while the icon is moving.
    for (const def of copy.querySelectorAll('[id]')) {
      const ref = `url(#${def.id})`
      def.id += '-flight'
      for (const node of copy.querySelectorAll('[mask], [fill]')) {
        for (const attr of ['mask', 'fill']) {
          if (node.getAttribute(attr) === ref) node.setAttribute(attr, `url(#${def.id})`)
        }
      }
    }
    layer.append(backdrop, copy)
    const opacity = button.style.opacity
    let timeout
    let handedOff = false
    const cleanup = () => {
      if (active !== cleanup) return
      clearTimeout(timeout)
      layer.remove()
      button.style.opacity = opacity
      active = undefined
    }
    active = cleanup
    const finish = () => {
      if (active !== cleanup || handedOff) return
      handedOff = true
      clearTimeout(timeout)
      // Pin the cover even on timeout or cancellation, but keep the zoom running.
      backdrop.style.setProperty('opacity', '1', 'important')
      try {
        commit()
      } finally {
        timeout = setTimeout(cleanup, 500)
        try {
          const reveal = layer.animate([{ opacity: 1 }, { opacity: 0 }], { duration: duration * .32, easing: 'ease-out', fill: 'forwards' })
          reveal.finished.then(cleanup, cleanup)
        } catch {
          cleanup()
        }
      }
    }
    try {
      doc.body.append(layer)
      button.style.opacity = '0'
      const timing = { duration: duration * .76, fill: 'forwards' }
      const pose = (dx, dy, scale) => `translate(-50%, -50%) translate(${dx}px, ${dy}px) scale(${scale})`
      copy.animate([
        { transform: pose(x, y, 1), easing: 'cubic-bezier(.32,0,.32,1)' },
        { transform: pose(0, 0, Math.sqrt(zoom)), offset: .59, easing: 'ease-in' },
        { opacity: 1, offset: .8 },
        { transform: pose(0, 0, zoom), opacity: 0 },
      ], timing)
      // Irregular silhouettes, transparent photos and eye cutouts must all
      // be entirely opaque before switching the underlying workspace.
      // Fade a solid plane rather than repainting a viewport-sized color each
      // frame. Mount the destination under the last part of the icon flight.
      const coverDuration = timing.duration * .82
      const cover = backdrop.animate([{ opacity: 0 }, { opacity: 0, offset: .8 }, { opacity: 1 }], { ...timing, duration: coverDuration })
      timeout = setTimeout(finish, coverDuration + 150)
      cover.finished.then(finish, finish)
    } catch {
      cleanup()
      commit()
    }
  }
  return { start, dispose: () => active?.() }
}
