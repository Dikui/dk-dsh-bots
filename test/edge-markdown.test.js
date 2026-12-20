import assert from 'node:assert/strict'
import { test } from 'node:test'
import { renderMarkdown } from '../src/edge/web/markdown.js'

test('renderMarkdown formats headings, emphasis, lists, fenced code, tables, and safe links/images', () => {
  const md = [
    '# Title',
    '',
    'Hello **bold** and *italic* and `inline`.',
    '',
    '- item one',
    '- item two',
    '',
    '1. first',
    '2. second',
    '',
    '> quoted line',
    '',
    '| Col A | Col B |',
    '| :--- | :--- |',
    '| 1 | 2 |',
    '',
    '```js',
    'const x = "<tag>"',
    '```',
    '',
    '[docs](https://example.com/a?x=1&y=2)',
    '![shot](data:image/png;base64,iVBORw0KGgo=)',
  ].join('\n')

  const html = renderMarkdown(md)
  assert.match(html, /<h1>Title<\/h1>/)
  assert.match(html, /<strong>bold<\/strong>/)
  assert.match(html, /<em>italic<\/em>/)
  assert.match(html, /<code>inline<\/code>/)
  assert.match(html, /<ul><li>item one<\/li><li>item two<\/li><\/ul>/)
  assert.match(html, /<ol><li>first<\/li><li>second<\/li><\/ol>/)
  assert.match(html, /<blockquote>quoted line<\/blockquote>/)
  assert.match(html, /<table><thead><tr><th>Col A<\/th><th>Col B<\/th><\/tr><\/thead><tbody><tr><td>1<\/td><td>2<\/td><\/tr><\/tbody><\/table>/)
  assert.match(html, /const x = &quot;&lt;tag&gt;&quot;/)
  assert.match(html, /<a href="https:\/\/example\.com\/a\?x=1&amp;y=2" target="_blank" rel="noopener noreferrer">docs<\/a>/)
  assert.match(html, /<img class="md-image" src="data:image\/png;base64,iVBORw0KGgo=" alt="shot" loading="lazy">/)
})

test('renderMarkdown neutralizes XSS payloads and disallowed URL schemes', () => {
  const payloads = [
    '<script>alert(1)</script>',
    '<img src=x onerror=alert(1)>',
    '[click](javascript:alert(1))',
    '[click](data:text/html,<script>alert(1)</script>)',
    '![bad](javascript:alert(1))',
    '![svg](data:image/svg+xml;base64,PHN2Zz4=)',
    '![http](http://insecure.example/x.png)',
    '```html\n<script>alert(2)</script>\n```',
  ]
  for (const input of payloads) {
    const out = renderMarkdown(input)
    assert.equal(out.includes('<script'), false, `raw script leaked for ${input}: ${out}`)
    assert.equal(out.includes('<img src=x'), false, `raw img leaked for ${input}: ${out}`)
    assert.equal(/href="javascript:/i.test(out), false, `javascript link leaked for ${input}: ${out}`)
    assert.equal(/src="javascript:/i.test(out), false, `javascript img leaked for ${input}: ${out}`)
    assert.equal(/src="data:image\/svg/i.test(out), false, `svg data img leaked for ${input}: ${out}`)
    assert.equal(/src="http:/i.test(out), false, `insecure http img leaked for ${input}: ${out}`)
  }
})
