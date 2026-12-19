// Lightweight global error toast for actions that fail away from any form
// (menus, the command palette).
import { createElement as h, useEffect, useState } from 'react'
import { t } from './i18n.js'
import { CloseIcon } from './icons.js'
import { SPRING_SHAPE } from './motion.js'

const TOAST_MS = 6000

// One failure at a time, bottom center; a newer one replaces it.
export function ErrorToast({ useUi, actions }) {
  const toast = useUi(state => state.toast)
  const [leaving, setLeaving] = useState(false)
  const [paused, setPaused] = useState(false)
  useEffect(() => {
    if (!toast) return undefined
    setLeaving(false)
    setPaused(false)
    return undefined
  }, [toast?.token])
  useEffect(() => {
    if (!toast || paused || leaving) return undefined
    const fade = setTimeout(() => setLeaving(true), TOAST_MS)
    return () => clearTimeout(fade)
  }, [toast?.token, paused, leaving])
  useEffect(() => {
    if (!toast || !leaving) return undefined
    const gone = setTimeout(() => actions.dismissToast(toast.token), 190)
    return () => clearTimeout(gone)
  }, [toast?.token, leaving])
  if (!toast) return null
  const tone = toast.tone ?? 'error'
  const isError = tone === 'error'
  return h('div', {
    className: 'bt-toast',
    role: isError ? 'alert' : 'status',
    'data-tone': isError ? undefined : tone,
    'data-leaving': leaving || undefined,
    onMouseEnter: () => setPaused(true),
    onMouseLeave: () => setPaused(false),
    onFocus: () => setPaused(true),
    onBlur: (event) => { if (!event.currentTarget.contains(event.relatedTarget)) setPaused(false) },
  },
    h('span', { className: 'bt-toast-text' }, toast.text),
    toast.action && typeof toast.action.run === 'function'
      ? h('button', { type: 'button', className: 'bt-toast-link', onClick: () => { actions.dismissToast(toast.token); toast.action.run() } }, toast.action.label)
      : null,
    h('button', { type: 'button', className: 'bt-icon-btn bt-toast-close', 'aria-label': t('Dismiss'), onClick: () => setLeaving(true) }, h(CloseIcon)))
}

export const ERROR_TOAST_CSS = `
.bt-event-error{color:var(--bt-danger,#e02135)}
.bt-toast{position:fixed;left:50%;bottom:74px;z-index:var(--bt-z-toast);display:flex;align-items:center;gap:8px;max-width:min(560px,calc(100vw - 32px));padding:8px 8px 8px 14px;border-radius:12px;background:var(--bt-card,#fff);color:var(--bt-ink,#141414);border:1px solid var(--bt-line-2,rgba(0,0,0,.15));box-shadow:0 8px 28px rgba(0,0,0,.14);font-size:13px;line-height:18px;transform:translateX(-50%);animation:bt-toast-in ${SPRING_SHAPE.duration}ms ${SPRING_SHAPE.easing},bt-veil-in .2s ease-out}
.bt-toast{bottom:calc(74px + env(safe-area-inset-bottom,0px))}
.bt-toast[data-leaving]{opacity:0;transform:translate(-50%,6px) scale(.98);filter:blur(3px);transition:opacity .18s ease-in,transform .18s ease-in,filter .18s ease-in}
.bt-toast-text{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical}
.bt-toast-text::before{content:'';display:inline-block;width:6px;height:6px;border-radius:50%;corner-shape:round;background:var(--bt-danger,#e02135);margin:0 8px 1px 0}
.bt-toast[data-tone=success] .bt-toast-text::before{background:var(--bt-green)}
.bt-toast[data-tone=info] .bt-toast-text::before{background:var(--bt-accent)}
.bt-toast[data-tone=warn] .bt-toast-text::before{background:var(--bt-warn)}
.bt-toast-link{flex:none;border:0;background:none;color:var(--bt-ink-2);font:inherit;font-size:12px;cursor:pointer;padding:4px 6px;border-radius:6px}
.bt-toast-link:hover{background:var(--bt-hover);color:var(--bt-ink)}
.bt-toast-close{flex:none}
@keyframes bt-toast-in{from{transform:translate(-50%,16px) scale(.94)}}
@media (prefers-reduced-motion:reduce){.bt-toast{animation:none}.bt-toast[data-leaving]{transition:none}}
`
