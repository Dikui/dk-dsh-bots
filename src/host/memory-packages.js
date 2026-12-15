// Native memory engines are trusted host code, not sandboxed skills. Inspection
// never imports a module. Only the reviewed bytes can reach the private store.
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, resolve } from 'node:path'

const PROTOCOL = 'dsh-memory-engine/v1'
const MANIFEST = 'bots-memory.json'
const ID = /^[a-z][a-z0-9-]{0,62}$/
const VERSION = /^(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})$/
const SHA = /^[a-f0-9]{64}$/
const LIMIT = 4 * 1024 * 1024
const TYPES = '{"type":"module"}\n'
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const check = (ok, message) => { if (!ok) throw new Error(message) }

function validate(manifest) {
  check(manifest?.protocol === PROTOCOL, 'Expected dsh-memory-engine/v1')
  check(typeof manifest.id === 'string' && ID.test(manifest.id) && typeof manifest.version === 'string' && VERSION.test(manifest.version), 'Invalid engine name or version')
  const { files, entry } = manifest
  check(files && typeof files === 'object' && !Array.isArray(files) && typeof entry === 'string' && Object.hasOwn(files, entry), 'Missing engine entry')
  const names = Object.keys(files).sort()
  check(names.length <= 64, 'Too many engine files')
  for (const name of names) {
    check(name.length <= 180 && /^(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+\.m?js$/.test(name) && !name.toLowerCase().split('/').includes('node_modules'), 'Invalid engine file path')
    check(typeof files[name] === 'string' && SHA.test(files[name]), 'Invalid SHA-256')
  }
  check(new Set(names.map(n => n.toLowerCase())).size === names.length, 'Duplicate engine paths')
  return names
}

function directory(path, create = false) {
  if (create && !existsSync(path)) mkdirSync(path, { mode: 0o700 })
  check(lstatSync(path).isDirectory(), 'Expected a directory, not a symlink')
  return path
}

function local(root, name, limit) {
  const parts = name.split('/')
  const file = parts.pop()
  let dir = directory(root)
  for (const part of parts) dir = directory(join(dir, part))
  const path = join(dir, file)
  const info = lstatSync(path)
  check(info.isFile() && info.size <= limit, 'Invalid or oversized engine file')
  const bytes = readFileSync(path)
  check(bytes.length <= limit, 'Engine package exceeds size limit')
  return bytes
}

async function download(url, limit, signal) {
  const response = await fetch(url, { redirect: 'error', signal, headers: { 'User-Agent': 'dk-dsh-bots' } })
  check(response.ok && response.body, `GitHub returned HTTP ${response.status}`)
  const chunks = []
  for await (const chunk of response.body) {
    limit -= chunk.length
    check(limit >= 0, 'GitHub response exceeds size limit')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

async function inspectSource(source) {
  check(typeof source === 'string' && source.length <= 2048 && !/\p{Cc}/u.test(source), 'Invalid source')
  source = source.trim()
  const repo = /^https:\/\/github\.com\/([a-zA-Z0-9-]{1,39})\/([a-zA-Z0-9_.-]{1,100})\/?$/.exec(source)
  let read, revision = null
  if (repo) {
    const name = repo[2].replace(/\.git$/, '')
    check(/[a-zA-Z0-9_-]/.test(name), 'Invalid GitHub repository')
    const slug = `${repo[1]}/${name}`
    source = `https://github.com/${slug}`
    const signal = AbortSignal.timeout(60_000)
    const metadata = await download(`https://api.github.com/repos/${slug}/commits?per_page=1`, 1024 * 1024, signal)
    revision = JSON.parse(metadata)[0]?.sha
    check(typeof revision === 'string' && /^[a-f0-9]{40}$/.test(revision), 'Cannot resolve GitHub revision')
    read = (file, limit) => download(`https://raw.githubusercontent.com/${slug}/${revision}/${file}`, limit, signal)
  } else {
    check(isAbsolute(source) && !/^[\\/]{2}/.test(source), 'Enter an absolute local directory or https://github.com/owner/repository')
    source = resolve(source)
    read = (file, limit) => local(source, file, limit)
  }
  const raw = await read(MANIFEST, 32 * 1024)
  const manifest = JSON.parse(raw)
  const files = new Map([[MANIFEST, raw]])
  let remaining = LIMIT
  for (const name of validate(manifest)) {
    const bytes = await read(name, remaining)
    check(hash(bytes) === manifest.files[name], `SHA-256 mismatch: ${name}`)
    files.set(name, bytes)
    remaining -= bytes.length
  }
  const { id, version } = manifest
  return { files, info: { id, version, source, revision, digest: hash(raw) } }
}

function load(root, item) {
  const raw = local(root, MANIFEST, 32 * 1024)
  check(hash(raw) === item.digest && local(root, 'package.json', 64).toString() === TYPES, 'Engine registration mismatch')
  const manifest = JSON.parse(raw)
  const names = validate(manifest)
  check(manifest.id === item.id && manifest.version === item.version, 'Engine metadata mismatch')
  let remaining = LIMIT
  for (const name of names) {
    const bytes = local(root, name, remaining)
    check(hash(bytes) === manifest.files[name], `Modified engine file: ${name}`)
    remaining -= bytes.length
  }
  const dirs = new Set(['.'])
  for (const name of names) {
    for (let parent = dirname(name); parent !== '.'; parent = dirname(parent)) dirs.add(parent.replaceAll('\\', '/'))
  }
  const expected = new Set([...names, ...dirs, MANIFEST, 'package.json'])
  for (const dir of dirs) {
    for (const file of readdirSync(join(root, dir))) check(expected.has(join(dir, file).replaceAll('\\', '/')), 'Unexpected file in engine package')
  }
  const pkg = createRequire(import.meta.url)(join(root, manifest.entry))
  const engine = pkg.createMemoryEngine()
  check(engine?.protocol === PROTOCOL && engine.engineId === item.id && engine.version === item.version && typeof engine.createHost === 'function', 'Engine exports do not match manifest')
  return engine
}

export function memoryPackages({ home, mount, readOnly, warn, selected }) {
  const root = join(home, 'plugins')
  const base = join(root, 'memory')
  const registry = join(base, 'registry.json')
  const legacy = join(home, 'capabilities', 'dk-dsh-mem.json')
  const ensure = create => {
    if (create) mkdirSync(home, { recursive: true, mode: 0o700 })
    directory(root, create)
    directory(base, create)
  }
  const pathOf = item => {
    check(typeof item.slot === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(item.slot), 'Invalid package location')
    return join(base, item.slot)
  }
  const remove = item => {
    ensure(false)
    const path = pathOf(item)
    if (existsSync(path)) rmSync(directory(path), { recursive: true })
  }
  let state = { engines: [], active: null }
  let dispose, review, failed = false, corrupt = false, closed = false, inspecting = false
  const save = next => {
    ensure(true)
    const tmp = join(base, `${randomUUID()}.tmp`)
    writeFileSync(tmp, JSON.stringify(next), { mode: 0o600, flag: 'wx' })
    renameSync(tmp, registry)
    state = next
  }
  const current = id => state.engines.find(entry => entry.id === id)
  const view = () => ({
    engines: state.engines.map(({ id, version, source, revision, digest }) => ({ id, version, source, revision, digest })),
    active: dispose ? state.active : null, failed, legacy: !existsSync(registry) && existsSync(legacy),
  })
  const start = item => {
    ensure(false)
    check(!selected || selected === 'auto' || item.id === selected, 'Engine disabled by configuration')
    return mount(load(pathOf(item), item))
  }
  try {
    if (existsSync(registry)) {
      ensure(false)
      const stored = JSON.parse(local(base, 'registry.json', 256 * 1024))
      check(Array.isArray(stored.engines) && stored.engines.length <= 32, 'Invalid engine registry')
      for (const entry of stored.engines) {
        pathOf(entry)
        check(typeof entry.id === 'string' && ID.test(entry.id) && typeof entry.source === 'string' && typeof entry.version === 'string' && VERSION.test(entry.version) && typeof entry.digest === 'string' && SHA.test(entry.digest), 'Invalid registration')
      }
      check(['id', 'slot'].every(key => new Set(stored.engines.map(e => e[key])).size === stored.engines.length), 'Duplicate engine registration')
      state = stored
    }
  } catch (error) {
    failed = corrupt = true
    warn('Invalid memory registry', error)
  }
  if (state.active) {
    try { dispose = start(current(state.active)) } catch (error) {
      failed = true
      warn('Using built-in memory', error)
    }
  }
  async function manage({ action, source, id, reviewId }) {
    check(!corrupt && !closed && !readOnly(), 'Memory packages are read-only')
    const item = current(id)
    if (action === 'inspect') {
      check(!inspecting && (id === undefined || item), 'Invalid source or inspection already in progress')
      inspecting = true
      review = null
      try {
        const snapshot = await inspectSource(item ? item.source : source)
        check(!closed && (!item || snapshot.info.id === id), 'Engine ID changed')
        check(!selected || selected === 'auto' || selected === snapshot.info.id, 'Engine disabled by configuration')
        check(!dispose || snapshot.info.id !== state.active, 'Disable the engine before updating')
        review = { ...snapshot, reviewId: randomUUID(), expires: Date.now() + 300_000 }
        return { ...review.info, reviewId: review.reviewId }
      } finally { inspecting = false }
    }
    if (action === 'install') {
      check(review && review.reviewId === reviewId && Date.now() < review.expires, 'Inspect this package again before installation')
      const { info, files } = review
      review = null
      const old = current(info.id)
      check(!dispose || info.id !== state.active, 'Disable the engine before updating')
      check(old || state.engines.length < 32, 'Too many memory engines')
      const next = { ...info, slot: randomUUID() }
      ensure(true)
      const dest = pathOf(next)
      mkdirSync(dest, { mode: 0o700 })
      try {
        files.set('package.json', TYPES)
        for (const [name, bytes] of files) {
          mkdirSync(dirname(join(dest, name)), { recursive: true, mode: 0o700 })
          writeFileSync(join(dest, name), bytes, { mode: 0o600, flag: 'wx' })
        }
        save({ active: dispose ? state.active : null, engines: [...state.engines.filter(e => e !== old), next] })
      } catch (error) { remove(next); throw error }
      if (old) remove(old)
    } else if (item && action === 'uninstall' && (!dispose || id !== state.active)) {
      save({ active: dispose ? state.active : null, engines: state.engines.filter(e => e !== item) })
      remove(item)
    } else if (item && action === 'disable' && dispose && id === state.active) {
      save({ ...state, active: null })
      dispose()
      dispose = null
    } else if (item && action === 'enable' && (!dispose || id !== state.active)) {
      const previous = dispose && current(state.active)
      dispose?.()
      dispose = null
      try {
        dispose = start(item)
        save({ ...state, active: id })
      } catch (error) {
        dispose?.()
        dispose = null
        if (previous) {
          try { dispose = start(previous) } catch (failure) { failed = true; warn('Cannot restore engine', failure) }
        }
        throw error
      }
    } else throw new Error('Invalid memory package transition')
    failed = false
    return view()
  }
  return { view, manage, close() { closed = true; review = null; dispose?.(); dispose = null } }
}
