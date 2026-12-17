// Builds `assets/deep-view-rich.js` from `src/react/rich-bundle.js`.
//
//   node scripts/build-rich.mjs           writes assets/deep-view-rich.js
//   node scripts/build-rich.mjs --check   exits 1 if assets/deep-view-rich.js differs
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const PACKAGE_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const OUTPUT = join(PACKAGE_ROOT, 'assets', 'deep-view-rich.js')

export async function bundleDeepViewRich() {
  const result = await build({
    absWorkingDir: PACKAGE_ROOT,
    preserveSymlinks: true,
    entryPoints: ['src/react/rich-bundle.js'],
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    target: 'es2022',
    external: ['react', 'react-dom'],
    minify: true,
    treeShaking: true,
    charset: 'utf8',
    write: false,
    logLevel: 'silent',
  })
  if (result.warnings.length > 0) {
    throw new Error(`esbuild warnings:\n${result.warnings.map(warning => warning.text).join('\n')}`)
  }
  if (result.outputFiles.length !== 1) {
    throw new Error(`bundleDeepViewRich expected 1 output file, got ${result.outputFiles.length}`)
  }
  return [
    '// Generated from src/react/rich-bundle.js by `npm run build` (scripts/build-rich.mjs). Do not edit by hand.',
    '/* oxlint-disable */',
    'globalThis.__dkDshDeepViewRich__ = (require) => {',
    'const module = { exports: {} }',
    result.outputFiles[0].text.trimEnd(),
    'return module.exports',
    '}',
    '',
  ].join('\n')
}

function writeIfChanged(filePath, content) {
  try {
    if (readFileSync(filePath, 'utf8') === content) return
  } catch { /* missing file will be created */ }
  writeFileSync(filePath, content)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const next = await bundleDeepViewRich()
  if (process.argv.includes('--check')) {
    let current = null
    try { current = readFileSync(OUTPUT, 'utf8').replace(/\r\n/g, '\n') } catch { /* missing counts as stale */ }
    if (current !== next) {
      console.error('assets/deep-view-rich.js is stale: run `npm run build` in dk-dsh-deep-view')
      process.exit(1)
    }
  } else {
    writeIfChanged(OUTPUT, next)
  }
}
