import { readFileSync } from 'node:fs'

const asset = name => readFileSync(new URL(`../../assets/pwa/${name}`, import.meta.url))

const MANIFEST = JSON.stringify({
  name: 'DS Bot',
  short_name: 'DS Bot',
  start_url: '../',
  scope: '../',
  display: 'standalone',
  background_color: '#ffffff',
  theme_color: '#ffffff',
  icons: [
    { src: './icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
    { src: './icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
    { src: './icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
  ],
}, null, 2) + '\n'

function reply(response, type, body) {
  response.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' })
  response.end(body)
}

export function install(rt) {
  const routes = [
    ['manifest.webmanifest', 'application/manifest+json; charset=utf-8', MANIFEST],
    ['icon.svg', 'image/svg+xml', asset('icon.svg')],
    ['apple-touch-icon.png', 'image/png', asset('apple-touch-icon.png')],
    ['icon-192.png', 'image/png', asset('icon-192.png')],
    ['icon-512.png', 'image/png', asset('icon-512.png')],
    ['icon-maskable-512.png', 'image/png', asset('icon-maskable-512.png')],
  ]
  const attach = (sub) => {
    const web = sub.webServer ?? sub.get?.('webServer')
    if (!web) return
    // Keep existing /ds-bot/ URLs available without rebranding the host index.
    for (const [name, type, body] of routes) {
      sub.effect(() => web.register({
        kind: 'exact',
        path: `/ds-bot/${name}`,
        handler: (request, response) => reply(response, type, body),
      }), `ds-bot: PWA ${name}`)
    }
  }
  if (typeof rt.ctx.inject === 'function') {
    rt.ctx.inject(['webServer'], attach)
  } else if (rt.ctx.get?.('webServer') !== undefined) {
    attach({ webServer: rt.ctx.get('webServer'), effect: (execute, label) => rt.ctx.effect(execute, label) })
  }
}
