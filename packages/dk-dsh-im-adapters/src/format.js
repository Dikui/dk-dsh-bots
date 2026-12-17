// Outbound text formatting and platform-limit chunking for IM platforms.
import { inlineCodeRanges } from './markdown-code.js'

export const escapeHtml = text => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

const INLINE_LINK = /\[([^\]]*)\]\(([^()\s]*(?:\([^()\s]*\)[^()\s]*)*)\)/g
const LINK_MARKER = '\x01'
const LINK_ESCAPE = LINK_MARKER.repeat(2)
const LINK_RESTORE = new RegExp(`${LINK_MARKER}(?:${LINK_MARKER}|(\\d+)${LINK_MARKER})`, 'g')

const CODE_SPAN_RESTORE = /\ue000(\d+)\ue000/g

function withCodeSpans(line, renderCode, renderInline) {
  if (!line.includes('`')) return renderInline(line)
  const spans = []
  let kept = ''
  let at = 0
  for (const [start, end] of inlineCodeRanges(line)) {
    let bodyStart = start + 1
    while (line[bodyStart] === '`') bodyStart += 1
    const width = bodyStart - start
    let code = line.slice(bodyStart, end - width)
    if (width > 1 && code.startsWith(' ') && code.endsWith(' ') && /[^ ]/.test(code)) code = code.slice(1, -1)
    kept += line.slice(at, start) + `\ue000${spans.length}\ue000`
    spans.push(renderCode(code))
    at = end
  }
  return renderInline(kept + line.slice(at)).replace(CODE_SPAN_RESTORE, (_all, index) => spans[Number(index)])
}

function withLinkDestinations(line, render) {
  const destinations = []
  const keep = (value) => {
    destinations.push(value.replaceAll(LINK_ESCAPE, LINK_MARKER))
    return `${LINK_MARKER}${destinations.length - 1}${LINK_MARKER}`
  }
  return render(line.replaceAll(LINK_MARKER, LINK_ESCAPE), keep)
    .replace(LINK_RESTORE, (_token, index) => (index === undefined ? LINK_MARKER : destinations[Number(index)]))
}

function inlineHtml(line) {
  return withCodeSpans(line, code => `<code>${escapeHtml(code)}</code>`, kept =>
    withLinkDestinations(kept, (marked, keep) => escapeHtml(marked)
      .replace(INLINE_LINK, (_all, label, escapedUrl) => `<a href="${keep(escapedUrl.replace(/"/g, '&quot;'))}">${label}</a>`)
      .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
      .replace(/__([^_]+)__/g, '<b>$1</b>')
      .replace(/\*([^*]+)\*/g, '<i>$1</i>')
      .replace(/\b_([^_]+)_\b/g, '<i>$1</i>')
      .replace(/~~([^~]+)~~/g, '<s>$1</s>')))
}

function boldInlineHtml(line) {
  const html = inlineHtml(line).replace(/<\/?b>/g, '')
  const tags = []
  let rendered = ''
  let segment = ''
  let hasText = false
  let at = 0
  for (const match of html.matchAll(/<code>[\s\S]*?<\/code>|<a href="[^"]*">|<\/?[ais]>/g)) {
    const text = html.slice(at, match.index)
    const tag = match[0]
    segment += text
    hasText ||= text !== ''
    if (tag.startsWith('<code>') && tags.some(open => open.startsWith('<a '))) {
      segment += tag.slice('<code>'.length, -'</code>'.length)
      hasText = true
    } else if (tag.startsWith('<code>')) {
      if (hasText) rendered += '<b>' + segment + tags.slice().reverse().map(open => '</' + open[1] + '>').join('') + '</b>'
      rendered += tag
      segment = tags.join('')
      hasText = false
    } else {
      if (tag[1] === '/') tags.pop()
      else tags.push(tag)
      segment += tag
    }
    at = match.index + tag.length
  }
  const tail = html.slice(at)
  return hasText || tail !== '' ? rendered + '<b>' + segment + tail + '</b>' : rendered
}

function stripInlineFormatting(line) {
  return withLinkDestinations(line, (marked, keep) => marked
    .replace(INLINE_LINK, (_all, label, url) => (label === url ? keep(url) : `${label} (${keep(url)})`))
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/\b_([^_]+)_\b/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1'))
}

const inlinePlain = line => withCodeSpans(line, code => code, stripInlineFormatting)

function blocks(markdown) {
  const out = []
  const lines = String(markdown).split('\n')
  let at = 0
  let buffer = []
  const flush = () => {
    if (buffer.length > 0) out.push({ kind: 'text', lines: buffer })
    buffer = []
  }
  while (at < lines.length) {
    const line = lines[at]
    const fence = /^(`{3,})([^`]*)$/.exec(line)
    if (fence !== null) {
      flush()
      const [, marker, info] = fence
      let close = at + 1
      while (close < lines.length) {
        const ending = /^(`{3,})\s*$/.exec(lines[close])
        if (ending !== null && ending[1].length >= marker.length) break
        close += 1
      }
      out.push({ kind: 'code', lang: info.trim().split(/\s+/, 1)[0], lines: lines.slice(at + 1, close), open: true })
      at = close + 1
      continue
    }
    if (line.trim() === '') flush()
    else buffer.push(line)
    at += 1
  }
  flush()
  return out
}

const codeHtmlOpen = lang => (lang ? `<pre><code class="language-${escapeHtml(lang)}">` : '<pre><code>')
const renderCodeHtml = block => `${codeHtmlOpen(block.lang)}${escapeHtml(block.lines.join('\n'))}</code></pre>`
const renderPlain = block => (block.kind === 'code' ? block.lines.join('\n') : block.lines.map(inlinePlain).join('\n'))

const ATX_HEADING = /^ {0,3}#{1,6}[ \t]+(.+?)\s*$/
const LIST_ITEM = /^ {0,3}(?:[-+*]|\d{1,9}[.)])(?:[ \t]|$)/
const TABLE_DELIMITER = /^:?-+:?$/
const FENCE_LIKE = /^\s*(?:(?:[-+*]|\d+[.)])\s+|>\s*)*(?:`{3,}[^`]*$|~{3,})/

function tableCells(line) {
  if (/^ {0,3}[\t>]|^ {4}/.test(line) || ATX_HEADING.test(line)) return undefined
  const cells = ['']
  for (const part of line.trim().match(/\\.|(?<!`)(`+)(?!`).*?(?<!`)\1(?!`)|[^\\`|]+|`+|\\|\|/g) ?? []) {
    if (part === '|') cells.push('')
    else cells[cells.length - 1] += part.replace(/\\./g, esc => (esc === '\\|' ? '|' : esc))
  }
  if (cells.length === 1) return undefined
  const leadingPipe = cells[0] === ''
  const trailingPipe = cells.at(-1) === ''
  if (leadingPipe) cells.shift()
  if (trailingPipe) cells.pop()
  return { cells: cells.map(cell => cell.trim()), leadingPipe, trailingPipe }
}

function tableRow(line, header) {
  if (LIST_ITEM.test(line)) return undefined
  const row = tableCells(line)
  if (row === undefined || header === undefined) return row
  return row.cells.length === header.cells.length
    && (!header.leadingPipe || row.leadingPipe)
    && (!header.trailingPipe || row.trailingPipe)
    ? row
    : undefined
}

const renderLine = line => ({ html: inlineHtml(line), text: inlinePlain(line) })

function telegramLines(lines, formatBefore, limit) {
  const rendered = []
  const tableLine = at => (at < formatBefore ? lines[at] : '')
  const fits = ({ html, text }) => points(html) <= limit && points(text) <= limit
  const renderTableRow = (headers, row) => headers.map((header, index) => {
    const label = row === undefined ? header : header + ':'
    const value = row?.[index] ?? ''
    return {
      html: '• ' + boldInlineHtml(label) + (value ? ' ' + inlineHtml(value) : ''),
      text: '• ' + inlinePlain(label) + (value ? ' ' + inlinePlain(value) : ''),
    }
  })
  for (let at = 0; at < lines.length; at += 1) {
    const line = lines[at]
    if (at >= formatBefore) {
      rendered.push(renderLine(line))
      continue
    }
    const next = tableLine(at + 1)
    if (next.includes('-')) {
      const delimiters = tableCells(next)?.cells
      if (delimiters?.length > 0 && delimiters.every(cell => TABLE_DELIMITER.test(cell))) {
        const header = tableRow(line)
        if (header?.cells.length === delimiters.length) {
          const start = at
          const rows = []
          at += 1
          let row = tableRow(tableLine(at + 1), header)
          if (row === undefined) rows.push(renderTableRow(header.cells))
          while (row !== undefined) {
            at += 1
            rows.push(renderTableRow(header.cells, row.cells))
            row = tableRow(tableLine(at + 1), header)
          }
          const original = lines.slice(start, at + 1).map(renderLine)
          const converted = {
            html: rows.map(cells => cells.map(cell => cell.html).join('\n')).join('\n\n'),
            text: rows.map(cells => cells.map(cell => cell.text).join('\n')).join('\n\n'),
          }
          if (fits(converted) && original.every(fits)) rendered.push(converted)
          else for (const raw of original) rendered.push(raw)
          continue
        }
      }
    }
    const original = renderLine(line)
    const heading = ATX_HEADING.exec(line)
    if (heading !== null && !/^#+$/.test(heading[1]) && fits(original)) {
      const content = heading[1].replace(/[ \t]+#+$/, '')
      const converted = { html: boldInlineHtml(content), text: inlinePlain(content) }
      if (fits(converted)) {
        rendered.push(converted)
        continue
      }
    }
    rendered.push(original)
  }
  return rendered
}

export function toPlain(markdown) {
  return blocks(markdown).map(renderPlain).join('\n')
}

export const points = text => Array.from(text).length

const HTML_ENTITIES = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"' }
export const unescapeTelegramHtml = text => text.replace(/&(?:amp|lt|gt|quot);/g, entity => HTML_ENTITIES[entity])
export const telegramHtmlText = html => unescapeTelegramHtml(html.replace(/<[^>]*>/g, ''))

const telegramSegmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
export const telegramGraphemes = text => telegramSegmenter.segment(text)
export const telegramGraphemeEnds = text =>
  new Set(Array.from(telegramGraphemes(text), ({ index, segment }) => index + segment.length))

export function telegramPrefixEnd(text, limit) {
  let used = 0
  let end = 0
  for (const { index, segment } of telegramGraphemes(text)) {
    used += points(segment)
    if (used > limit) break
    end = index + segment.length
  }
  return end
}

const PREPENDED_MARK = /[\u0600-\u0605\u06DD\u070F\u0890-\u0891\u08E2\u{110BD}\u{110CD}]/u
export const hasVisibleTelegramText = text =>
  /[^\p{White_Space}\p{Cc}\p{Cf}\u030A\u0333\u033F\u2800\uFFFC\u{E0000}-\u{E007F}]/u.test(text) || PREPENDED_MARK.test(text)

function cutInlineHtml(html, text, limit) {
  if (html === text && !/[^\x20-\x7E]/u.test(text) && Number.isInteger(limit) && limit > 0) {
    const chunks = []
    for (let start = 0; start < text.length; start += limit) {
      const part = text.slice(start, start + limit)
      chunks.push({ html: part, text: part })
    }
    return chunks
  }
  const tokens = []
  const tags = []
  let pending = ''
  let matched = 0
  let link
  const append = (markup, content, visible = content) => {
    if (!text.startsWith(content, matched)) return false
    const open = tags.map(name => `<${name}>`).join('')
    const close = tags.slice().reverse().map(name => `</${name}>`).join('')
    tokens.push({ pending, markup, content, visible, open, close })
    matched += content.length
    pending = ''
    return true
  }

  for (const match of html.matchAll(/<a href="([^"]*)">|<\/(a)>|<(\/?)(b|i|s|code)>|&(?:amp|lt|gt|quot);|./gsu)) {
    const [token, href, endLink, closing, tag] = match
    if (href !== undefined) {
      if (link !== undefined) return undefined
      link = { start: match.index, url: unescapeTelegramHtml(href), depth: tags.length, label: '', formatted: false }
    } else if (endLink !== undefined) {
      if (link === undefined || tags.length !== link.depth) return undefined
      const content = !link.formatted && link.label === link.url ? link.url : `${link.label} (${link.url})`
      const markup = html.slice(link.start, match.index + token.length)
      const wrapperWidth = tags.reduce((width, name) => width + name.length * 2 + 5, 0)
      if (!hasVisibleTelegramText(link.label) || points(markup) + wrapperWidth > limit || points(content) > limit) {
        for (const char of content) if (!append(escapeHtml(char), char)) return undefined
      } else if (!append(markup, content, link.label)) return undefined
      link = undefined
    } else if (tag !== undefined) {
      if (closing) {
        if (tags.length === link?.depth || tags.pop() !== tag) return undefined
      } else tags.push(tag)
      if (link === undefined) pending += token
      else link.formatted = true
    } else {
      if (token === '<' || token === '&') return undefined
      const content = HTML_ENTITIES[token] ?? token
      if (link !== undefined) link.label += content
      else if (!append(token, content)) return undefined
    }
  }
  if (link !== undefined || tags.length !== 0 || matched !== text.length) return undefined

  const visibleEnds = telegramGraphemeEnds(tokens.map(token => token.visible).join(''))
  const plainEnds = telegramGraphemeEnds(text)
  const chunks = []
  let body = ''
  let plain = ''
  let used = 0
  let plainUsed = 0
  let close = ''
  let visibleAt = 0
  let plainAt = 0
  let first = 0
  let markup = ''
  let content = ''
  for (const [index, token] of tokens.entries()) {
    markup += (index === first ? '' : token.pending) + token.markup
    content += token.content
    visibleAt += token.visible.length
    plainAt += token.content.length
    if (!visibleEnds.has(visibleAt) || !plainEnds.has(plainAt)) continue
    const start = tokens[first]
    const width = points(markup)
    const plainWidth = points(content)
    let prefix = start.pending
    if (used + prefix.length + width + token.close.length > limit || plainUsed + plainWidth > limit) {
      if (plain !== '') chunks.push({ html: body + close, text: plain })
      body = ''
      plain = ''
      used = 0
      plainUsed = 0
      prefix = start.open
      if (prefix.length + width + token.close.length > limit || plainWidth > limit) return undefined
    }
    body += prefix + markup
    plain += content
    used += prefix.length + width
    plainUsed += plainWidth
    close = token.close
    first = index + 1
    markup = ''
    content = ''
  }
  if (plain !== '') chunks.push({ html: body + close, text: plain })
  return chunks
}

function cutEscapedText(text, limit) {
  const chunks = []
  let part = { html: '', text: '' }
  let used = 0
  const append = (segment) => {
    const escaped = escapeHtml(segment)
    const width = points(escaped)
    if (used > 0 && used + width > limit) {
      chunks.push(part)
      part = { html: '', text: '' }
      used = 0
    }
    part.html += escaped
    part.text += segment
    used += width
  }
  for (const { segment } of telegramGraphemes(text)) {
    if (points(segment) > limit) {
      for (const char of segment) append(char)
    } else {
      append(segment)
    }
  }
  if (part.text !== '') chunks.push(part)
  return chunks
}

function withoutBlankTelegramChunks(chunks, limit) {
  const visible = []
  let whitespace = { html: '', text: '' }
  const room = content => Math.max(0, Math.floor(limit) - points(content))
  const add = ({ html, text }) => {
    const body = telegramHtmlText(html)
    if (!hasVisibleTelegramText(body)) {
      if (hasVisibleTelegramText(text)) {
        for (const part of cutEscapedText(text, limit)) add(part)
        return
      }
      const previous = visible.at(-1)
      const sharedRoom = previous === undefined ? 0 : Math.min(room(previous.html), room(previous.text))
      for (const field of ['html', 'text']) {
        const blank = field === 'html' ? body : text
        const cut = telegramPrefixEnd(blank, sharedRoom)
        if (cut > 0) previous[field] += blank.slice(0, cut)
        whitespace[field] += blank.slice(cut)
      }
      return
    }
    if (!hasVisibleTelegramText(text)) text = body
    visible.push({
      html: whitespace.html.slice(0, telegramPrefixEnd(whitespace.html, room(html))) + html,
      text: whitespace.text.slice(0, telegramPrefixEnd(whitespace.text, room(text))) + text,
    })
    whitespace = { html: '', text: '' }
  }
  for (const chunk of chunks) add(chunk)
  return visible
}

function forceCut(block, limit, lines) {
  if (block.kind !== 'code') {
    const chunks = []
    let html = ''
    let text = ''
    const flush = () => {
      if (html === '') return
      chunks.push({ html, text })
      html = ''
      text = ''
    }
    for (const { html: lineHtml, text: lineText } of lines) {
      const candidate = html === '' ? lineHtml : `${html}\n${lineHtml}`
      if (points(candidate) <= limit) {
        html = candidate
        text = text === '' ? lineText : `${text}\n${lineText}`
        continue
      }
      flush()
      if (points(lineHtml) <= limit) {
        html = lineHtml
        text = lineText
        continue
      }
      const parts = cutInlineHtml(lineHtml, lineText, limit) ?? cutEscapedText(lineText, limit)
      const last = parts.pop()
      for (const part of parts) chunks.push(part)
      if (last !== undefined) ({ html, text } = last)
    }
    flush()
    return chunks
  }
  const chunks = []
  const open = codeHtmlOpen(block.lang)
  const close = '</code></pre>'
  const segments = Array.from(telegramGraphemes(block.lines.join('\n')), ({ segment }) => segment)
  const room = limit - points(open) - points(close)
  for (let start = 0; start < segments.length;) {
    let at = start
    let used = 0
    while (at < segments.length) {
      const width = points(escapeHtml(segments[at]))
      if (used + width > room) break
      used += width
      at += 1
    }
    if (at === start) {
      chunks.push(...cutEscapedText(segments[start], limit))
      start += 1
      continue
    }
    let cut = at
    for (let index = at - 1; index > start; index -= 1) {
      if (segments[index] === '\n' || segments[index] === '\r\n') {
        if (index - start > (at - start) / 2) cut = index
        break
      }
    }
    const part = segments.slice(start, cut).join('')
    chunks.push({ html: `${open}${escapeHtml(part)}${close}`, text: part })
    start = cut
    if (segments[start] === '\n' || segments[start] === '\r\n') start += 1
  }
  return chunks
}

const BLANK_EDGE_LINE = /^[ \t\u3000\r]*$/
function withoutBlankEdges(text) {
  const lines = text.split('\n')
  let start = 0
  let end = lines.length
  while (start < end && BLANK_EDGE_LINE.test(lines[start])) start += 1
  while (end > start && BLANK_EDGE_LINE.test(lines[end - 1])) end -= 1
  if (start === end) return ''
  if (start === 0 && end === lines.length) return text
  const body = lines.slice(start, end).join('\n')
  return end < lines.length && body.endsWith('\r') ? body.slice(0, -1) : body
}

function trimBlankLines(text, edge) {
  if (edge === 'start') {
    let at = 0
    while (at < text.length) {
      const newline = text.indexOf('\n', at)
      if (newline === -1 || !BLANK_EDGE_LINE.test(text.slice(at, newline))) break
      at = newline + 1
    }
    return at === 0 ? text : text.slice(at)
  }
  let end = text.length
  while (end > 0) {
    const newline = text.lastIndexOf('\n', end - 1)
    if (!BLANK_EDGE_LINE.test(text.slice(newline + 1, end))) break
    if (newline === -1) return ''
    end = text[newline - 1] === '\r' ? newline - 1 : newline
  }
  return end === text.length ? text : text.slice(0, end)
}

function codeUnitIndex(text, count) {
  let at = 0
  for (let seen = 0; seen < count && at < text.length; seen += 1) {
    at += text.codePointAt(at) > 0xffff ? 2 : 1
  }
  return at
}

function unitsWithin(text, limit) {
  let at = 0
  let used = 0
  while (at < text.length) {
    const width = text.codePointAt(at) > 0xffff ? 2 : 1
    if (used + width > limit) break
    used += width
    at += width
  }
  return at
}

export function chunkMarkdown(markdown, limit, { unit = 'code-point' } = {}) {
  const chunks = []
  let rest = withoutBlankEdges(String(markdown ?? ''))
  if (rest.trim() === '') return chunks
  const fits = text => points(text) <= limit && (unit !== 'utf16' || text.length <= limit)
  while (rest !== '') {
    if (rest.trim() === '') break
    if (fits(rest)) { chunks.push(rest); break }
    let at = unit === 'utf16' ? unitsWithin(rest, limit) : codeUnitIndex(rest, limit)
    const half = unit === 'utf16' ? Math.floor(limit / 2) : codeUnitIndex(rest, Math.floor(limit / 2))
    const newline = rest.lastIndexOf('\n', at)
    if (newline > half) at = newline
    else {
      const space = rest.lastIndexOf(' ', at)
      if (space > half) at = space
    }
    let head = rest.slice(0, at)
    if (rest[at] === '\n' && head.endsWith('\r')) head = head.slice(0, -1)
    head = trimBlankLines(head, 'end')
    if (head.trim() !== '') chunks.push(head)
    const next = rest.slice(at)
    rest = trimBlankLines(next, 'start')
    if (rest === next && next.startsWith(' ')) rest = next.replace(/^[ \t]+/, '')
  }
  return chunks
}

export function chunkTelegram(markdown, limit = 4096) {
  const chunks = []
  let formatProse = true
  let html = ''
  let text = ''
  const flush = () => {
    if (html === '' && text === '') return
    chunks.push({ html, text })
    html = ''
    text = ''
  }
  for (const block of blocks(markdown)) {
    let lines = []
    if (block.kind === 'text') {
      const fence = formatProse ? block.lines.findIndex(line => FENCE_LIKE.test(line)) : 0
      formatProse = fence === -1
      lines = telegramLines(block.lines, formatProse ? block.lines.length : fence, limit)
    }
    const blockHtml = block.kind === 'code' ? renderCodeHtml(block) : lines.map(line => line.html).join('\n')
    const blockText = block.kind === 'code' ? renderPlain(block) : lines.map(line => line.text).join('\n')
    const candidate = html === '' ? blockHtml : `${html}\n${blockHtml}`
    if (points(candidate) <= limit) {
      html = candidate
      text = text === '' ? blockText : `${text}\n${blockText}`
      continue
    }
    flush()
    if (points(blockHtml) <= limit) {
      html = blockHtml
      text = blockText
      continue
    }
    chunks.push(...forceCut(block, limit, lines))
  }
  flush()
  return withoutBlankTelegramChunks(chunks, limit)
}
