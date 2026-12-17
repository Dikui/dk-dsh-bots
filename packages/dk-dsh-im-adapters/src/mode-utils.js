// Shared Satori Mode builders and node-stream assembly helpers used across the 6 IM adapters.
import { defineMode, ElementRegistry } from './core-bridge.js'
import { chunkMarkdown, escapeHtml } from './format.js'

export const BLOCK = Object.freeze({ kind: 'block' })
export const isBlock = node => typeof node === 'object' && node !== null && node.kind === 'block'
export const isVerbatim = node => typeof node === 'object' && node !== null && node.kind === 'verbatim'
export const isMediaNode = node => typeof node === 'object' && node !== null && node.kind === 'media'
export const isButtonNode = node => typeof node === 'object' && node !== null && node.kind === 'button'

export const verbatim = text => ({ kind: 'verbatim', text })

const isObjectToken = node => isMediaNode(node) || isButtonNode(node)

function collectObjects(nodes, out = []) {
  for (const node of nodes) {
    if (Array.isArray(node)) collectObjects(node, out)
    else if (isObjectToken(node)) out.push(node)
  }
  return out
}

export function block(nodes, wrap) {
  const joined = joinTextRuns(nodes)
  const text = wrap ? wrap(joined) : joined
  const objs = collectObjects(nodes)
  return [...(text ? [BLOCK, text, BLOCK] : []), ...objs]
}

export function wrapInline(nodes, open, close) {
  const inner = joinTextRuns(nodes)
  const objs = collectObjects(nodes)
  return [...(inner === '' ? [] : [`${open}${inner}${close}`]), ...objs]
}

export function joinTextRuns(nodes) {
  const out = []
  let prevWasBlock = false
  for (const node of nodes) {
    if (isBlock(node)) {
      if (out.length > 0 && !prevWasBlock) out.push('\n')
      prevWasBlock = true
      continue
    }
    if (isVerbatim(node)) {
      out.push(node.text)
      prevWasBlock = false
      continue
    }
    if (typeof node === 'string') {
      out.push(node)
      prevWasBlock = false
    }
  }
  return out.join('').replace(/^\n+|\n+$/g, '')
}

export function flattenNodes(nodes) {
  const textParts = []
  const media = []
  const buttons = []
  let prevBlock = false
  let hasText = false

  const flushBreak = () => {
    if (hasText && prevBlock) textParts.push('\n\n')
    prevBlock = false
  }

  for (const node of nodes) {
    if (isBlock(node)) {
      if (hasText) prevBlock = true
      continue
    }
    if (isMediaNode(node)) {
      media.push(node)
      continue
    }
    if (isButtonNode(node)) {
      buttons.push(node)
      continue
    }
    if (isVerbatim(node)) {
      flushBreak()
      textParts.push(node.text)
      hasText = true
      continue
    }
    if (typeof node === 'string' && node !== '') {
      flushBreak()
      textParts.push(node)
      hasText = true
    }
  }

  return {
    text: textParts.join('').replace(/^\n+|\n+$/g, ''),
    media,
    buttons,
  }
}

export function mediaNode(el, ctx) {
  const kind = el.type === 'img' ? 'image' : el.type
  const meta = {}
  if (el.attrs.name !== undefined) meta.name = String(el.attrs.name)
  else if (el.attrs.alt !== undefined) meta.name = String(el.attrs.alt)
  if (el.attrs.mime !== undefined) meta.mime = String(el.attrs.mime)
  if (el.attrs.width !== undefined) meta.width = Number(el.attrs.width)
  if (el.attrs.height !== undefined) meta.height = Number(el.attrs.height)
  return {
    kind: 'media',
    tag: el.type,
    ref: ctx.resource(kind, el.attrs.src, meta),
    alt: String(el.attrs.alt ?? el.attrs.name ?? ''),
  }
}

export function buttonNode(el, ctx, options = {}) {
  const label = ctx.text(el.children).trim() || String(el.attrs.id ?? el.attrs.href ?? 'button')
  const row = options.row ?? ''
  if (el.attrs.type === 'link') {
    return {
      kind: 'button',
      buttonType: 'link',
      label,
      url: String(el.attrs.href ?? ''),
      data: String(el.attrs.id ?? el.attrs.href ?? ''),
      row,
    }
  }
  const id = String(el.attrs.id ?? label)
  const data = el.attrs.data !== undefined ? String(el.attrs.data) : id
  return {
    kind: 'button',
    buttonType: 'action',
    label,
    id,
    data,
    theme: el.attrs.theme,
    row,
  }
}

export function buttonGroupNodes(el, ctx) {
  const row = ctx.stableId(el)
  return el.children
    .filter(child => child.type === 'button')
    .map(child => buttonNode(child, ctx, { row }))
}

export function renderList(el, ctx, formatLine) {
  const ordered = el.type === 'ol'
  let index = ordered && typeof el.attrs.start === 'number' ? el.attrs.start : 1
  const lines = []
  const objs = []
  for (const child of el.children) {
    if (child.type !== 'li') continue
    const marker = ordered ? `${index++}. ` : '- '
    const rendered = ctx.render([child])
    collectObjects(rendered, objs)
    const body = joinTextRuns(rendered)
    const split = body.split('\n')
    const indent = ' '.repeat(marker.length)
    lines.push(split.map((line, i) => `${i === 0 ? marker : indent}${formatLine ? formatLine(line) : line}`).join('\n'))
  }
  return [...(lines.length > 0 ? [BLOCK, lines.join('\n'), BLOCK] : []), ...objs]
}

export function renderFence(el, ctx, { html = false } = {}) {
  const body = ctx.text(el.children).replace(/\n$/, '')
  const lang = String(el.attrs.lang ?? '').replace(/[^\w+#.-]/g, '')
  if (html) {
    const open = lang ? `<pre><code class="language-${escapeHtml(lang)}">` : '<pre><code>'
    return [BLOCK, verbatim(`${open}${escapeHtml(body)}</code></pre>`), BLOCK]
  }
  return [BLOCK, verbatim(`\`\`\`${lang}\n${body}\n\`\`\``), BLOCK]
}

export function createPlainTextMode({
  id = 'text',
  textLimit = 4000,
  chunkUnit = 'code-point',
  mediaTags = true,
  limits = {},
  serializeText,
  serializeMedia,
}) {
  const elements = new ElementRegistry()
    .register('text', el => String(el.attrs.content ?? ''))
    .register('p', (el, ctx) => block(ctx.render(el.children)))
    .register('br', () => '\n')

  if (mediaTags) {
    elements
      .register('img', mediaNode, { variants: ['inline'] })
      .register('audio', mediaNode)
      .register('video', mediaNode)
      .register('file', mediaNode)
  }

  return defineMode()({
    id,
    elements,
    limits: { 'limit.text.chars': textLimit, ...limits },
    assemble(nodes) {
      const { text, media } = flattenNodes(nodes)
      const drafts = []
      const chunks = text ? chunkMarkdown(text, textLimit, { unit: chunkUnit }) : []
      for (const chunk of chunks) drafts.push({ kind: 'text', text: chunk })
      for (const item of media) drafts.push({ kind: 'media', tag: item.tag, ref: item.ref, alt: item.alt })
      if (drafts.length === 0) drafts.push({ kind: 'text', text: '' })
      return drafts
    },
    serialize(msg, ctx) {
      if (msg.draft.kind === 'media' && serializeMedia) {
        return serializeMedia(msg.draft, msg.resolved.get(msg.draft.ref), ctx)
      }
      return serializeText(msg.draft, ctx)
    },
  })
}

export function createMarkdownMode({
  id = 'markdown',
  textLimit = 4000,
  chunkUnit = 'code-point',
  dialect = 'commonmark',
  buttons = false,
  mediaTags = true,
  limits = {},
  extraTags,
  serializeText,
  serializeMedia,
}) {
  const elements = new ElementRegistry()
    .register('text', el => String(el.attrs.content ?? ''))
    .register('p', (el, ctx) => block(ctx.render(el.children)))
    .register('br', () => '\n')
    .register('b', (el, ctx) => wrapInline(ctx.render(el.children), dialect === 'slack' ? '*' : '**', dialect === 'slack' ? '*' : '**'))
    .register('i', (el, ctx) => wrapInline(ctx.render(el.children), dialect === 'slack' ? '_' : '*', dialect === 'slack' ? '_' : '*'))
    .register('s', (el, ctx) => wrapInline(ctx.render(el.children), dialect === 'slack' ? '~' : '~~', dialect === 'slack' ? '~' : '~~'))
    .register('code', (el, ctx) => {
      const inner = ctx.text(el.children)
      return inner.includes('`') ? `\`\` ${inner} \`\`` : `\`${inner}\``
    })
    .register('h1', (el, ctx) => block(ctx.render(el.children), text => (dialect === 'slack' ? `*${text}*` : `# ${text}`)))
    .register('h2', (el, ctx) => block(ctx.render(el.children), text => (dialect === 'slack' ? `*${text}*` : `## ${text}`)))
    .register('h3', (el, ctx) => block(ctx.render(el.children), text => (dialect === 'slack' ? `*${text}*` : `### ${text}`)))
    .register('ul', (el, ctx) => renderList(el, ctx))
    .register('ol', (el, ctx) => renderList(el, ctx))
    .register('li', (el, ctx) => ctx.render(el.children), { variants: ['nested'] })
    .register('blockquote', (el, ctx) => {
      const rendered = ctx.render(el.children)
      const inner = joinTextRuns(rendered)
      const objs = collectObjects(rendered)
      const quoted = inner ? inner.split('\n').map(line => `> ${line}`).join('\n') : ''
      return [...(quoted ? [BLOCK, quoted, BLOCK] : []), ...objs]
    })
    .register('pre', (el, ctx) => renderFence(el, ctx), { variants: ['lang'] })
    .register('hr', () => [BLOCK, '---', BLOCK])
    .register('a', (el, ctx) => {
      const rendered = ctx.render(el.children)
      const label = joinTextRuns(rendered) || el.attrs.href
      const link = dialect === 'slack' ? `<${el.attrs.href}|${label}>` : `[${label}](${el.attrs.href})`
      const objs = collectObjects(rendered)
      return objs.length > 0 ? [link, ...objs] : link
    })

  if (mediaTags) {
    elements
      .register('img', mediaNode, { variants: ['inline'] })
      .register('audio', mediaNode)
      .register('video', mediaNode)
      .register('file', mediaNode)
  }

  if (buttons) {
    elements
      .register('button', (el, ctx) => buttonNode(el, ctx), { variants: ['action', 'link', 'theme', 'inline'] })
      .register('button-group', (el, ctx) => buttonGroupNodes(el, ctx))
  }

  if (typeof extraTags === 'function') extraTags(elements)

  return defineMode()({
    id,
    elements,
    limits: { 'limit.text.chars': textLimit, ...limits },
    assemble(nodes) {
      const { text, media, buttons: collectedButtons } = flattenNodes(nodes)
      const drafts = []
      const chunks = text ? chunkMarkdown(text, textLimit, { unit: chunkUnit }) : []
      for (const [index, chunk] of chunks.entries()) {
        const hasButtons = index === chunks.length - 1 && collectedButtons.length > 0
        drafts.push({
          kind: 'text',
          text: chunk,
          ...(hasButtons ? { buttons: collectedButtons } : {}),
        })
      }
      if (chunks.length === 0 && collectedButtons.length > 0) {
        drafts.push({ kind: 'text', text: '', buttons: collectedButtons })
      }
      for (const item of media) drafts.push({ kind: 'media', tag: item.tag, ref: item.ref, alt: item.alt })
      if (drafts.length === 0) drafts.push({ kind: 'text', text: '' })
      return drafts
    },
    serialize(msg, ctx) {
      if (msg.draft.kind === 'media' && serializeMedia) {
        return serializeMedia(msg.draft, msg.resolved.get(msg.draft.ref), ctx)
      }
      return serializeText(msg.draft, ctx)
    },
  })
}
