// Safe, zero-dependency Markdown -> HTML renderer for the edge mobile PWA.
// Security model: escape ALL raw HTML first, tokenize code spans/fences with non-colliding
// private sentinels, and strictly allowlist link/image URL schemes.

const SAFE_LINK_RE = /^https?:\/\/[^\s"'<>]+$/i
const SAFE_IMAGE_RE = /^(?:https:\/\/[^\s"'<>]+|data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+)$/i

export function escapeHtml(raw) {
  return String(raw ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function unescapeAttrUrl(escaped) {
  return escaped
    .replaceAll('&amp;', '&')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .trim()
}

function isSafeLink(escapedUrl) {
  return SAFE_LINK_RE.test(unescapeAttrUrl(escapedUrl))
}

function isSafeImage(escapedUrl) {
  return SAFE_IMAGE_RE.test(unescapeAttrUrl(escapedUrl))
}

function renderInline(rawEscaped, tokens) {
  let out = rawEscaped

  // Protect inline code spans first so markers inside backticks stay literal.
  out = out.replace(/`([^`\n]+)`/g, (_m, code) => {
    const idx = tokens.length
    tokens.push(`<code>${code}</code>`)
    return `\uE000T${idx}\uE001`
  })

  // Images: ![alt](url) — allow only https:// or safe raster base64 data URLs.
  out = out.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (full, alt, url) => {
    if (!isSafeImage(url)) return full
    const idx = tokens.length
    tokens.push(`<img class="md-image" src="${url}" alt="${alt}" loading="lazy">`)
    return `\uE000T${idx}\uE001`
  })

  // Links: [label](url) — allow only http:// or https://.
  out = out.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (full, label, url) => {
    if (!isSafeLink(url)) return full
    const idx = tokens.length
    tokens.push(`<a href="${url}" target="_blank" rel="noopener noreferrer">${renderInlineBasic(label)}</a>`)
    return `\uE000T${idx}\uE001`
  })

  out = renderInlineBasic(out)
  return restoreTokens(out, tokens)
}

function renderInlineBasic(text) {
  return text
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/__([^_]+)__/g, '<strong>$1</strong>')
    .replace(/~~([^~]+)~~/g, '<del>$1</del>')
    .replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>')
    .replace(/(^|[^_])_([^_\n]+)_(?!_)/g, '$1<em>$2</em>')
}

function restoreTokens(text, tokens) {
  let result = text
  for (let pass = 0; pass < 3; pass += 1) {
    if (!result.includes('\uE000T')) break
    result = result.replace(/\uE000T(\d+)\uE001/g, (_m, n) => tokens[Number(n)] ?? '')
  }
  return result
}

function splitTableRow(line) {
  let trimmed = line.trim()
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1)
  if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1)
  return trimmed.split('|').map(cell => cell.trim())
}

function isTableSeparator(line) {
  const cells = splitTableRow(line)
  return cells.length > 0 && cells.every(cell => /^:?-{3,}:?$/.test(cell))
}

export function renderMarkdown(source) {
  const normalized = String(source ?? '')
    .replaceAll('\r\n', '\n')
    .replaceAll('\r', '\n')
    .replaceAll('\uE000', '')
    .replaceAll('\uE001', '')

  if (normalized.trim() === '') return ''

  const tokens = []
  const blocks = []

  // Step 1: Extract fenced code blocks before escaping the rest so fences remain intact.
  const fenceStripped = normalized.replace(/```([a-zA-Z0-9_+-]*)\n([\s\S]*?)```/g, (_m, lang, code) => {
    const idx = tokens.length
    const cleanLang = escapeHtml(lang || 'text')
    const cleanCode = escapeHtml(code.replace(/\n$/, ''))
    tokens.push(
      `<div class="md-code-wrap"><div class="md-code-head"><span>${cleanLang}</span><button type="button" class="md-copy-btn">复制</button></div><pre><code>${cleanCode}</code></pre></div>`,
    )
    return `\n\uE000B${idx}\uE001\n`
  })

  const lines = fenceStripped.split('\n')
  let i = 0
  while (i < lines.length) {
    const rawLine = lines[i]
    const trimmed = rawLine.trim()

    if (trimmed === '') {
      i += 1
      continue
    }

    const fenceMatch = /^\uE000B(\d+)\uE001$/.exec(trimmed)
    if (fenceMatch) {
      blocks.push(tokens[Number(fenceMatch[1])] ?? '')
      i += 1
      continue
    }

    // Horizontal rule
    if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      blocks.push('<hr>')
      i += 1
      continue
    }

    // ATX Headings (# .. ####)
    const headingMatch = /^(#{1,4})\s+(.+)$/.exec(trimmed)
    if (headingMatch) {
      const level = headingMatch[1].length
      blocks.push(`<h${level}>${renderInline(escapeHtml(headingMatch[2]), tokens)}</h${level}>`)
      i += 1
      continue
    }

    // Table (header + separator row)
    if (trimmed.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const headers = splitTableRow(rawLine)
      const rows = []
      i += 2
      while (i < lines.length && lines[i].trim() !== '' && lines[i].includes('|')) {
        if (/^\uE000B\d+\uE001$/.test(lines[i].trim())) break
        rows.push(splitTableRow(lines[i]))
        i += 1
      }
      const thead = `<thead><tr>${headers.map(h => `<th>${renderInline(escapeHtml(h), tokens)}</th>`).join('')}</tr></thead>`
      const tbody = rows.length > 0
        ? `<tbody>${rows.map(row => `<tr>${headers.map((_, col) => `<td>${renderInline(escapeHtml(row[col] ?? ''), tokens)}</td>`).join('')}</tr>`).join('')}</tbody>`
        : ''
      blocks.push(`<div class="md-table-wrap"><table>${thead}${tbody}</table></div>`)
      continue
    }

    // Blockquote
    if (trimmed.startsWith('>')) {
      const quoteLines = []
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ''))
        i += 1
      }
      blocks.push(`<blockquote>${quoteLines.map(l => renderInline(escapeHtml(l), tokens)).join('<br>')}</blockquote>`)
      continue
    }

    // Unordered list
    if (/^[-*+]\s+/.test(trimmed)) {
      const items = []
      while (i < lines.length && /^[-*+]\s+/.test(lines[i].trim())) {
        items.push(lines[i].trim().replace(/^[-*+]\s+/, ''))
        i += 1
      }
      blocks.push(`<ul>${items.map(item => `<li>${renderInline(escapeHtml(item), tokens)}</li>`).join('')}</ul>`)
      continue
    }

    // Ordered list
    if (/^\d+\.\s+/.test(trimmed)) {
      const items = []
      while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
        items.push(lines[i].trim().replace(/^\d+\.\s+/, ''))
        i += 1
      }
      blocks.push(`<ol>${items.map(item => `<li>${renderInline(escapeHtml(item), tokens)}</li>`).join('')}</ol>`)
      continue
    }

    // Paragraph: collect contiguous normal lines
    const paraLines = []
    while (i < lines.length) {
      const next = lines[i].trim()
      if (
        next === ''
        || /^\uE000B\d+\uE001$/.test(next)
        || /^#{1,4}\s+/.test(next)
        || /^(?:-{3,}|\*{3,}|_{3,})$/.test(next)
        || next.startsWith('>')
        || /^[-*+]\s+/.test(next)
        || /^\d+\.\s+/.test(next)
        || (next.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]))
      ) {
        break
      }
      paraLines.push(renderInline(escapeHtml(lines[i]), tokens))
      i += 1
    }
    if (paraLines.length > 0) {
      blocks.push(`<p>${paraLines.join('<br>')}</p>`)
    }
  }

  return blocks.join('')
}
