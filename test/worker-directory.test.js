import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'
import { test } from 'node:test'
import { overlaps, resolveWorkerDirectory, validateWorkerDirectory } from '../src/host/worker-directory.js'

function cleanEnv() {
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (key.startsWith('GIT_')) delete env[key]
  }
  return env
}

function git(cwd, args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', env: cleanEnv() })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr || result.stdout}`)
  return result.stdout.trim()
}

function initRepo(dir, { commit = true } = {}) {
  mkdirSync(dir, { recursive: true })
  git(dir, ['init', '-q'])
  git(dir, ['config', 'user.name', 'Worker Test'])
  git(dir, ['config', 'user.email', 'worker@example.invalid'])
  if (!commit) return
  writeFileSync(join(dir, 'README.md'), 'original\n')
  mkdirSync(join(dir, 'sub'), { recursive: true })
  writeFileSync(join(dir, 'sub', 'nested.txt'), 'nested\n')
  git(dir, ['add', '.'])
  git(dir, ['commit', '-qm', 'initial'])
}

function worktreeList(repo) {
  return git(repo, ['worktree', 'list', '--porcelain'])
    .split(/\r?\n\r?\n/u)
    .map(block => block.split(/\r?\n/u).find(line => line.startsWith('worktree '))?.slice('worktree '.length))
    .filter(Boolean)
    .map(path => realpathSync(path))
}

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dk-worker-directory-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dsh = join(root, 'dsh')
  const home = join(root, 'bots-data')
  const team = join(root, 'team')
  const botDir = join(root, 'bot')
  const extra = join(root, 'extra')
  const outside = join(root, 'outside')
  for (const dir of [dsh, home, team, botDir, extra, outside]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(dsh, 'secret.json'), '{"token":"do-not-read"}')
  writeFileSync(join(home, 'state.json'), '{}')
  const rt = { dshHome: dsh, home, teamFolder: () => team }
  const bot = { id: 'bot-a', workDir: botDir, extraDirs: [extra] }
  const active = (cwd, mode = 'write', id = 'worker-active') => ({ id, botId: bot.id, cwd, mode })
  return { root, dsh, home, team, botDir, extra, outside, rt, bot, active, dshHome: dsh, botsHome: home }
}

test('uses bot.workDir, falls back to the team workspace, and allows explicit extra folders', async (t) => {
  const { rt, botDir, extra, team, outside, active } = fixture(t)
  const bot = { id: 'bot-a', workDir: botDir, extraDirs: [extra] }
  mkdirSync(join(botDir, 'sub'), { recursive: true })

  assert.equal(await resolveWorkerDirectory(rt, bot, { mode: 'read' }, []), botDir)
  assert.equal(await resolveWorkerDirectory(rt, bot, { mode: 'write' }, []), botDir)
  assert.equal(await resolveWorkerDirectory(rt, bot, { cwd: 'sub', mode: 'read' }, []), join(botDir, 'sub'))
  assert.equal(await resolveWorkerDirectory(rt, bot, { cwd: extra, mode: 'write' }, []), extra)

  const noFolder = { id: 'bot-b', extraDirs: [extra] }
  assert.equal(await resolveWorkerDirectory(rt, noFolder, { mode: 'read' }, []), team)
  assert.equal(await resolveWorkerDirectory(rt, noFolder, { cwd: extra, mode: 'read' }, []), extra)

  const helperOnly = { id: 'bot-c' }
  rt.extraDirsOf = ({ botId }) => botId === 'bot-c' ? [extra] : []
  assert.equal(await resolveWorkerDirectory(rt, helperOnly, { cwd: extra, mode: 'read' }, []), extra)

  await assert.rejects(resolveWorkerDirectory(rt, bot, { cwd: outside, mode: 'read' }, []), /outside this Bot's allowed folders/u)
  await assert.rejects(resolveWorkerDirectory(rt, bot, { cwd: '../outside', mode: 'write' }, []), /outside this Bot's allowed folders/u)
  await assert.rejects(resolveWorkerDirectory(rt, bot, { cwd: join(botDir, 'missing'), mode: 'read' }, []), /does not exist/u)

  const stale = { id: 'bot-d', workDir: botDir, extraDirs: [join(botDir, 'not-there')] }
  assert.equal(await resolveWorkerDirectory(rt, stale, { mode: 'read' }, []), botDir)

  assert.equal(await resolveWorkerDirectory(rt, bot, { cwd: 'sub', mode: 'write' }, [active(botDir, 'read')]), join(botDir, 'sub'))
})

test('refuses symlink escapes and symlinks into another folder unless it is authorized', async (t) => {
  const { rt, botDir, extra, dsh, active } = fixture(t)
  const bot = { id: 'bot-a', workDir: botDir, extraDirs: [extra] }
  mkdirSync(join(botDir, 'sub'), { recursive: true })

  symlinkSync(join(botDir, 'sub'), join(botDir, 'inside-link'))
  assert.equal(await resolveWorkerDirectory(rt, bot, { cwd: join(botDir, 'inside-link'), mode: 'read' }, []), join(botDir, 'sub'))

  symlinkSync(extra, join(botDir, 'extra-link'))
  assert.equal(await resolveWorkerDirectory(rt, bot, { cwd: join(botDir, 'extra-link'), mode: 'read' }, []), extra)
  const noExtras = { id: 'bot-a', workDir: botDir }
  await assert.rejects(resolveWorkerDirectory(rt, noExtras, { cwd: join(botDir, 'extra-link'), mode: 'read' }, []), /outside this Bot's allowed folders/u)

  symlinkSync(join(extra, '..', 'outside'), join(botDir, 'escape'))
  await assert.rejects(resolveWorkerDirectory(rt, bot, { cwd: join(botDir, 'escape'), mode: 'read' }, []), /outside this Bot's allowed folders/u)
  await assert.rejects(resolveWorkerDirectory(rt, bot, { cwd: 'escape', mode: 'write' }, []), /outside this Bot's allowed folders/u)

  mkdirSync(join(dsh, 'nested'), { recursive: true })
  symlinkSync(join(dsh, 'nested'), join(botDir, 'data-link'))
  await assert.rejects(resolveWorkerDirectory(rt, bot, { cwd: join(botDir, 'data-link'), mode: 'read' }, []), /outside this Bot's allowed folders|sensitive/u)

  const file = join(botDir, 'file.txt')
  writeFileSync(file, 'not a folder')
  await assert.rejects(resolveWorkerDirectory(rt, bot, { cwd: file, mode: 'read' }, []), /does not exist or is not a folder/u)

  assert.equal(await resolveWorkerDirectory(rt, bot, { mode: 'write' }, [active(botDir, 'read')]), botDir)
})

test('refuses DSH/Bots data roots, their ancestors, and guarded or inData paths even when configured as extras', async (t) => {
  const { rt, dsh, home, botDir, team } = fixture(t)
  mkdirSync(join(dsh, 'nested'), { recursive: true })

  await assert.rejects(resolveWorkerDirectory(rt, { id: 'x', workDir: dsh }, { mode: 'read' }, []), /sensitive|outside/u)
  await assert.rejects(resolveWorkerDirectory(rt, { id: 'x', workDir: home }, { mode: 'read' }, []), /sensitive|outside/u)
  await assert.rejects(resolveWorkerDirectory(rt, { id: 'x', workDir: botDir, extraDirs: [dsh] }, { cwd: join(dsh, 'nested'), mode: 'read' }, []), /sensitive|outside/u)
  await assert.rejects(resolveWorkerDirectory(rt, { id: 'x', workDir: team, extraDirs: [home] }, { cwd: home, mode: 'read' }, []), /sensitive|outside/u)

  const guarded = { ...rt, guarded: async path => path === join(botDir, 'private') }
  mkdirSync(join(botDir, 'private'), { recursive: true })
  await assert.rejects(resolveWorkerDirectory(guarded, { id: 'x', workDir: botDir }, { cwd: join(botDir, 'private'), mode: 'read' }, []), /sensitive/u)

  const inData = { ...rt, inData: async path => path === join(botDir, 'in-data') }
  mkdirSync(join(botDir, 'in-data'), { recursive: true })
  await assert.rejects(resolveWorkerDirectory(inData, { id: 'x', workDir: botDir }, { cwd: join(botDir, 'in-data'), mode: 'read' }, []), /sensitive/u)

  // The plugin default workspace lives inside DSH data and remains usable, like folders.guarded().
  const pluginHome = join(dsh, 'dk-dsh-bots')
  const pluginTeam = join(pluginHome, 'workspace')
  mkdirSync(join(pluginTeam, 'project'), { recursive: true })
  const pluginRt = { dshHome: dsh, home: pluginHome, teamFolder: () => pluginTeam }
  assert.equal(await resolveWorkerDirectory(pluginRt, { id: 'p' }, { cwd: join(pluginTeam, 'project'), mode: 'read' }, []), join(pluginTeam, 'project'))
  await assert.rejects(resolveWorkerDirectory(pluginRt, { id: 'p' }, { cwd: pluginHome, mode: 'read' }, []), /outside this Bot's allowed folders/u)
})

test('a write conflict with another write worker creates a detached worktree inside the authorized root', async (t) => {
  const { rt, root, botDir, active } = fixture(t)
  const repo = join(botDir, 'repo')
  const other = join(botDir, 'other')
  initRepo(repo)
  mkdirSync(other, { recursive: true })
  const bot = { id: 'bot-a', workDir: botDir }

  assert.equal(await resolveWorkerDirectory(rt, bot, { cwd: repo, mode: 'write' }, []), repo)
  assert.equal(existsSync(join(botDir, '.dsh-worktrees')), false)

  // Reads, and writes to another folder, do not conflict.
  assert.equal(await resolveWorkerDirectory(rt, bot, { cwd: repo, mode: 'write' }, [active(repo, 'read')]), repo)
  assert.equal(await resolveWorkerDirectory(rt, bot, { cwd: repo, mode: 'write' }, [active(other, 'write')]), repo)
  assert.equal(await resolveWorkerDirectory(rt, bot, { cwd: repo, mode: 'read' }, [active(repo, 'write')]), repo)
  assert.equal(existsSync(join(botDir, '.dsh-worktrees')), false)

  const worktree = await resolveWorkerDirectory(rt, bot, { cwd: repo, mode: 'write' }, [active(repo, 'write', 'w-busy')])
  assert.notEqual(worktree, repo)
  assert.equal(worktree, realpathSync(worktree))
  assert.ok(lstatSync(worktree).isDirectory())
  assert.ok(worktree.startsWith(join(botDir, '.dsh-worktrees') + sep))
  assert.ok(worktree.startsWith(botDir + sep))
  assert.equal(readFileSync(join(worktree, 'README.md'), 'utf8'), 'original\n')
  assert.equal(readFileSync(join(worktree, 'sub', 'nested.txt'), 'utf8'), 'nested\n')
  assert.ok(lstatSync(join(worktree, '.git')).isFile())
  assert.ok(worktreeList(repo).includes(worktree))
  assert.equal(readFileSync(join(repo, 'README.md'), 'utf8'), 'original\n')
  assert.equal(git(repo, ['status', '--porcelain']), '')

  // A subfolder of the repository maps to the matching folder in the worktree.
  const subWorktree = await resolveWorkerDirectory(rt, bot, { cwd: join(repo, 'sub'), mode: 'write' }, [active(join(repo, 'sub'), 'write', 'w-sub')])
  assert.equal(subWorktree, join(worktreeList(repo).find(path => path !== repo && path !== worktree), 'sub'))

  // A conflict with a worker in a descendant folder also isolates the repository root.
  const rootWorktree = await resolveWorkerDirectory(rt, bot, { cwd: repo, mode: 'write' }, [active(join(repo, 'sub'), 'write', 'w-child')])
  assert.notEqual(rootWorktree, repo)
  assert.ok(rootWorktree.startsWith(join(botDir, '.dsh-worktrees') + sep))
  assert.ok(relative(root, rootWorktree).startsWith(join('bot', '.dsh-worktrees')))

  // An active worker in a managed worktree is a separate checkout, not a root conflict.
  assert.equal(await resolveWorkerDirectory(rt, bot, { cwd: repo, mode: 'write' }, [active(worktree, 'write', 'w-other')]), repo)
})

test('explicit Git isolation creates worktrees for writes and is refused for read-only requests', async (t) => {
  const { rt, botDir, active } = fixture(t)
  const repo = join(botDir, 'repo')
  initRepo(repo)
  const bot = { id: 'bot-a', workDir: botDir }

  // A read request must never trigger Git metadata writes or a checkout.
  await assert.rejects(resolveWorkerDirectory(rt, bot, { cwd: repo, mode: 'read', isolate: true }, []), /requires a write worker/u)
  await assert.rejects(resolveWorkerDirectory(rt, bot, { cwd: repo, mode: 'read', isolate: true }, [active(repo, 'read')]), /requires a write worker/u)
  assert.equal(existsSync(join(botDir, '.dsh-worktrees')), false)
  assert.deepEqual(worktreeList(repo), [repo])

  const first = await resolveWorkerDirectory(rt, bot, { cwd: repo, mode: 'write', isolate: true }, [])
  const second = await resolveWorkerDirectory(rt, bot, { cwd: repo, mode: 'write', isolate: true }, [active(repo, 'read')])
  assert.notEqual(first, repo)
  assert.notEqual(second, repo)
  assert.notEqual(first, second)
  assert.ok(first.startsWith(join(botDir, '.dsh-worktrees') + sep))
  assert.ok(second.startsWith(join(botDir, '.dsh-worktrees') + sep))
  assert.equal(readFileSync(join(first, 'README.md'), 'utf8'), 'original\n')
  assert.equal(readFileSync(join(second, 'README.md'), 'utf8'), 'original\n')
})

test('managed worktrees cannot be requested directly, but validation accepts a previously bound worker', async (t) => {
  const { rt, botDir, extra, active } = fixture(t)
  const repo = join(botDir, 'repo')
  initRepo(repo)
  const bot = { id: 'bot-a', workDir: botDir, extraDirs: [extra] }
  const worktree = await resolveWorkerDirectory(rt, bot, { cwd: repo, mode: 'write', isolate: true }, [])
  const nested = join(worktree, 'sub')

  symlinkSync(worktree, join(botDir, 'worktree-link'))
  for (const cwd of [worktree, nested, join(botDir, '.dsh-worktrees'), join(botDir, 'worktree-link')]) {
    await assert.rejects(resolveWorkerDirectory(rt, bot, { cwd, mode: 'read' }, []), /cannot be requested directly/u)
    await assert.rejects(
      resolveWorkerDirectory(rt, bot, { cwd, mode: 'write' }, [active(repo, 'write')]),
      /cannot be requested directly/u,
    )
    await assert.rejects(
      resolveWorkerDirectory(rt, bot, { cwd, mode: 'write', isolate: true }, []),
      /cannot be requested directly/u,
    )
  }
  assert.equal(await validateWorkerDirectory(rt, bot, { id: 'w-bound', botId: bot.id, cwd: worktree, mode: 'write' }), worktree)
  assert.equal(await validateWorkerDirectory(rt, bot, { id: 'w-nested', botId: bot.id, cwd: nested, mode: 'read' }), nested)

  // The same control-folder exclusion applies under an explicitly allowed extra folder.
  const extraRepo = join(extra, 'repo')
  initRepo(extraRepo)
  const extraWorktree = await resolveWorkerDirectory(rt, bot, { cwd: extraRepo, mode: 'write', isolate: true }, [])
  await assert.rejects(
    resolveWorkerDirectory(rt, bot, { cwd: extraWorktree, mode: 'read' }, []),
    /cannot be requested directly/u,
  )
  assert.equal(await validateWorkerDirectory(rt, bot, { id: 'w-extra', botId: bot.id, cwd: extraWorktree, mode: 'write' }), extraWorktree)
})

test('write conflict and explicit isolation are refused when no safe Git worktree can be made', async (t) => {
  const { rt, root, botDir, active } = fixture(t)
  const plain = join(botDir, 'plain')
  mkdirSync(plain, { recursive: true })
  const bot = { id: 'bot-a', workDir: botDir }

  await assert.rejects(
    resolveWorkerDirectory(rt, bot, { cwd: plain, mode: 'write' }, [active(plain, 'write', 'hidden-conflict-worker')]),
    error => {
      assert.match(error.message, /already using/u)
      assert.doesNotMatch(error.message, /hidden-conflict-worker/u)
      return true
    },
  )
  await assert.rejects(
    resolveWorkerDirectory(rt, bot, { cwd: plain, mode: 'read', isolate: true }, []),
    /requires a write worker/u,
  )
  await assert.rejects(
    resolveWorkerDirectory(rt, bot, { cwd: plain, mode: 'write', isolate: true }, []),
    /not inside a Git work tree/u,
  )
  assert.equal(existsSync(join(botDir, '.dsh-worktrees')), false)

  // A repository whose top level is outside the Bot's allowed folders cannot be isolated.
  const outerRepo = join(root, 'outer-repo')
  initRepo(outerRepo)
  const inner = join(outerRepo, 'allowed-sub')
  mkdirSync(inner, { recursive: true })
  const innerBot = { id: 'bot-a', workDir: inner }
  await assert.rejects(
    resolveWorkerDirectory(rt, innerBot, { cwd: inner, mode: 'write', isolate: true }, []),
    /Git repository root is outside this Bot's allowed folders/u,
  )
  assert.equal(existsSync(join(inner, '.dsh-worktrees')), false)
  assert.equal(existsSync(join(outerRepo, '.dsh-worktrees')), false)

  // Git metadata (common dir) outside authorization is refused too.
  const metadata = join(root, 'separate-git-metadata')
  const separated = join(botDir, 'separated')
  mkdirSync(separated, { recursive: true })
  git(separated, ['init', '-q', `--separate-git-dir=${metadata}`])
  git(separated, ['config', 'user.name', 'Worker Test'])
  git(separated, ['config', 'user.email', 'worker@example.invalid'])
  writeFileSync(join(separated, 'a.txt'), 'a\n')
  git(separated, ['add', '.'])
  git(separated, ['commit', '-qm', 'initial'])
  await assert.rejects(
    resolveWorkerDirectory(rt, bot, { cwd: separated, mode: 'write', isolate: true }, []),
    /Git metadata folder is outside this Bot's allowed folders/u,
  )

  // A repository without a commit cannot yield a worktree; refusal leaves no directories behind.
  const empty = join(botDir, 'unborn')
  initRepo(empty, { commit: false })
  await assert.rejects(resolveWorkerDirectory(rt, bot, { cwd: empty, mode: 'write', isolate: true }, []), error => {
    assert.match(error.message, /could not be created/u)
    assert.doesNotMatch(error.message, /hidden-conflict-worker/u)
    return true
  })
  await assert.rejects(
    resolveWorkerDirectory(rt, bot, { cwd: empty, mode: 'write' }, [active(empty, 'write', 'hidden-conflict-worker')]),
    error => {
      assert.match(error.message, /could not be created/u)
      assert.doesNotMatch(error.message, /hidden-conflict-worker/u)
      return true
    },
  )
  assert.equal(existsSync(join(botDir, '.dsh-worktrees')), false)

  // A failed attempt removes only its own newly created worktree, never pre-existing content.
  const keep = join(botDir, '.dsh-worktrees', 'keep')
  mkdirSync(keep, { recursive: true })
  writeFileSync(join(keep, 'note.txt'), 'keep\n')
  await assert.rejects(resolveWorkerDirectory(rt, bot, { cwd: empty, mode: 'write', isolate: true }, []), /could not be created/u)
  assert.deepEqual(readdirSync(join(botDir, '.dsh-worktrees')), ['keep'])
  assert.equal(readFileSync(join(keep, 'note.txt'), 'utf8'), 'keep\n')
  rmSync(join(botDir, '.dsh-worktrees'), { recursive: true, force: true })
  assert.equal(existsSync(join(botDir, '.dsh-worktrees')), false)

  // A symlinked worktrees control directory is never followed or overwritten.
  const linkedRepo = join(botDir, 'linked-control-repo')
  initRepo(linkedRepo)
  const target = join(root, 'not-a-worktrees-dir')
  mkdirSync(target, { recursive: true })
  symlinkSync(target, join(botDir, '.dsh-worktrees'))
  await assert.rejects(resolveWorkerDirectory(rt, bot, { cwd: linkedRepo, mode: 'write', isolate: true }, []), /not a real directory/u)
  assert.deepEqual(readdirSync(target), [])
})

test('repository hooks are never executed while creating an isolated worktree', { skip: process.platform === 'win32' }, async (t) => {
  const { rt, root, botDir } = fixture(t)
  const repo = join(botDir, 'repo')
  initRepo(repo)
  const bot = { id: 'bot-a', workDir: botDir }
  const marker = join(root, 'hook-ran')
  const configuredMarker = join(root, 'configured-hook-ran')
  const hook = (file, markerPath) => {
    mkdirSync(join(file, '..'), { recursive: true })
    writeFileSync(file, `#!/bin/sh\nprintf ran > "${markerPath}"\n`)
    chmodSync(file, 0o755)
  }
  hook(join(repo, '.git', 'hooks', 'post-checkout'), marker)
  hook(join(repo, '.git', 'hooks', 'post-merge'), marker)
  const customHooks = join(root, 'custom-hooks')
  hook(join(customHooks, 'post-checkout'), configuredMarker)
  git(repo, ['config', 'core.hooksPath', customHooks])

  const worktree = await resolveWorkerDirectory(rt, bot, { cwd: repo, mode: 'write', isolate: true }, [])
  assert.ok(existsSync(worktree))
  assert.equal(existsSync(marker), false)
  assert.equal(existsSync(configuredMarker), false)
})

test('repository smudge, process and clean filters are never executed while creating an isolated worktree', { skip: process.platform === 'win32' }, async (t) => {
  const { rt, root, botDir } = fixture(t)
  const repo = join(botDir, 'repo')
  mkdirSync(repo, { recursive: true })
  git(repo, ['init', '-q'])
  git(repo, ['config', 'user.name', 'Worker Test'])
  git(repo, ['config', 'user.email', 'worker@example.invalid'])
  writeFileSync(join(repo, '.gitattributes'), [
    '* filter=all',
    '*.smudge filter=smudge-only',
    '*.process filter=process-only',
    '*.clean filter=clean-only',
    '*.inc filter=included',
    '',
  ].join('\n'))
  for (const [name, content] of [
    ['a.txt', 'all\n'],
    ['b.smudge', 'smudge\n'],
    ['c.process', 'process\n'],
    ['d.clean', 'clean\n'],
    ['e.inc', 'included\n'],
  ]) writeFileSync(join(repo, name), content)
  git(repo, ['add', '.'])
  git(repo, ['commit', '-qm', 'initial'])

  const markers = []
  const script = (name, marker) => {
    const file = join(root, `${name}.sh`)
    writeFileSync(file, `#!/bin/sh\nprintf ran > "${marker}"\ncat\n`)
    chmodSync(file, 0o755)
    markers.push(marker)
    return file
  }
  const command = (label) => {
    const marker = join(root, `filter-${label}-ran`)
    return [script(label, marker), marker]
  }
  const set = (driver, variable, file) => git(repo, ['config', `filter.${driver}.${variable}`, file])

  const [allSmudge, allSmudgeMarker] = command('all-smudge')
  const [allProcess, allProcessMarker] = command('all-process')
  set('all', 'smudge', allSmudge)
  set('all', 'process', allProcess)
  set('all', 'required', 'true')
  const [smudgeOnly, smudgeMarker] = command('smudge-only')
  set('smudge-only', 'smudge', smudgeOnly)
  set('smudge-only', 'required', 'true')
  const [processOnly, processMarker] = command('process-only')
  set('process-only', 'process', processOnly)
  set('process-only', 'required', 'true')
  const [cleanOnly, cleanMarker] = command('clean-only')
  set('clean-only', 'clean', cleanOnly)
  set('clean-only', 'required', 'true')

  const [includedSmudge, includedMarker] = command('included-smudge')
  const includeFile = join(root, 'included.gitconfig')
  writeFileSync(includeFile, `[filter "included"]\n\tsmudge = ${includedSmudge}\n\tprocess = ${includedSmudge}\n\trequired = true\n`)
  git(repo, ['config', '--local', 'include.path', includeFile])

  const bot = { id: 'bot-a', workDir: botDir }
  const worktree = await resolveWorkerDirectory(rt, bot, { cwd: repo, mode: 'write', isolate: true }, [])
  assert.ok(existsSync(worktree))
  for (const marker of [allSmudgeMarker, allProcessMarker, smudgeMarker, processMarker, cleanMarker, includedMarker]) {
    assert.equal(existsSync(marker), false, `${marker} must not be created by checkout filters`)
  }
  assert.equal(readFileSync(join(worktree, 'a.txt'), 'utf8'), 'all\n')
  assert.equal(readFileSync(join(worktree, 'b.smudge'), 'utf8'), 'smudge\n')
  assert.equal(readFileSync(join(worktree, 'c.process'), 'utf8'), 'process\n')
  assert.equal(readFileSync(join(worktree, 'd.clean'), 'utf8'), 'clean\n')
  assert.equal(readFileSync(join(worktree, 'e.inc'), 'utf8'), 'included\n')
  assert.equal(markers.length, 6)
})

test('overlaps compares folders and treats managed worktrees as separate trees', async (t) => {
  const { root, botDir } = fixture(t)
  const base = join(botDir, '.dsh-worktrees')
  const first = join(base, 'one')
  const second = join(base, 'two')
  assert.equal(overlaps(botDir, botDir), true)
  assert.equal(overlaps(botDir, join(botDir, 'sub')), true)
  assert.equal(overlaps(join(botDir, 'sub'), botDir), true)
  assert.equal(overlaps(join(botDir, 'a'), join(botDir, 'b')), false)
  assert.equal(overlaps(botDir, first), false)
  assert.equal(overlaps(first, botDir), false)
  assert.equal(overlaps(first, join(first, 'sub')), true)
  assert.equal(overlaps(first, second), false)
  assert.equal(overlaps(first, join(botDir, 'sub')), false)
  assert.equal(overlaps(root, first), true, 'an ancestor outside the worktree host still overlaps it')
  assert.equal(overlaps(botDir, base), true)
})

test('validateWorkerDirectory rechecks authorization without creating worktrees or folders', async (t) => {
  const { rt, root, dsh, botDir, outside, active } = fixture(t)
  const repo = join(botDir, 'repo')
  initRepo(repo)
  const bot = { id: 'bot-a', workDir: botDir }
  const plain = join(botDir, 'plain')
  mkdirSync(plain, { recursive: true })
  writeFileSync(join(botDir, 'file.txt'), 'x')

  assert.equal(await validateWorkerDirectory(rt, bot, { id: 'w', botId: bot.id, cwd: repo, mode: 'write' }), repo)
  assert.equal(existsSync(join(botDir, '.dsh-worktrees')), false, 'validate must not create a worktree directory')
  assert.deepEqual(worktreeList(repo), [repo])

  // Even with a queued/active writer, validation only checks the directory itself.
  assert.equal(await validateWorkerDirectory(rt, bot, { id: 'w2', botId: bot.id, cwd: repo, mode: 'write' }), repo)
  assert.equal(existsSync(join(botDir, '.dsh-worktrees')), false)

  const worktree = await resolveWorkerDirectory(rt, bot, { cwd: repo, mode: 'write', isolate: true }, [])
  assert.equal(await validateWorkerDirectory(rt, bot, { id: 'w3', botId: bot.id, cwd: worktree, mode: 'write' }), worktree)

  await assert.rejects(validateWorkerDirectory(rt, bot, { cwd: '../outside', mode: 'write' }), /absolute path/u)
  await assert.rejects(validateWorkerDirectory(rt, bot, { cwd: outside, mode: 'read' }), /outside this Bot's allowed folders/u)
  await assert.rejects(validateWorkerDirectory(rt, bot, { cwd: dsh, mode: 'read' }), /sensitive|outside/u)
  await assert.rejects(validateWorkerDirectory(rt, bot, { cwd: join(botDir, 'file.txt'), mode: 'read' }), /not a folder/u)
  await assert.rejects(validateWorkerDirectory(rt, bot, { cwd: join(botDir, 'missing'), mode: 'read' }), /does not exist/u)
  await assert.rejects(validateWorkerDirectory(rt, bot, { botId: 'someone-else', cwd: repo, mode: 'read' }), /different Bot/u)

  symlinkSync(outside, join(botDir, 'escape'))
  await assert.rejects(validateWorkerDirectory(rt, bot, { cwd: join(botDir, 'escape'), mode: 'read' }), /outside this Bot's allowed folders/u)

  const guarded = { ...rt, guarded: async path => path === plain }
  await assert.rejects(validateWorkerDirectory(guarded, bot, { cwd: plain, mode: 'write' }), /sensitive/u)

  // A removed worktree is refused and is not recreated by validation.
  git(repo, ['worktree', 'remove', '--force', worktree])
  await assert.rejects(validateWorkerDirectory(rt, bot, { id: 'w3', botId: bot.id, cwd: worktree, mode: 'write' }), /does not exist/u)
  assert.equal(existsSync(worktree), false)

  // Validation accepts a canonical path reached through an in-root symlink, returning the real folder.
  mkdirSync(join(botDir, 'target'), { recursive: true })
  symlinkSync(join(botDir, 'target'), join(botDir, 'alias'))
  assert.equal(await validateWorkerDirectory(rt, bot, { cwd: join(botDir, 'alias'), mode: 'read' }), join(botDir, 'target'))

  // Sanity: an active conflict alone would have produced a worktree, confirming validate did not.
  const conflict = await resolveWorkerDirectory(rt, bot, { cwd: repo, mode: 'write' }, [active(repo, 'write')])
  assert.notEqual(conflict, repo)
  assert.ok(existsSync(conflict))
  assert.ok(relative(root, conflict).startsWith(join('bot', '.dsh-worktrees')))
})

test('serialized concurrent isolation calls each get a distinct authorized worktree', async (t) => {
  const { rt, botDir } = fixture(t)
  const repo = join(botDir, 'repo')
  initRepo(repo)
  const bot = { id: 'bot-a', workDir: botDir }
  const busy = { id: 'busy', botId: bot.id, cwd: repo, mode: 'write' }

  const results = await Promise.all(Array.from({ length: 4 }, () =>
    resolveWorkerDirectory(rt, bot, { cwd: repo, mode: 'write' }, [busy])))
  assert.equal(new Set(results).size, 4)
  for (const result of results) {
    assert.notEqual(result, repo)
    assert.ok(result.startsWith(join(botDir, '.dsh-worktrees') + sep))
    assert.equal(readFileSync(join(result, 'README.md'), 'utf8'), 'original\n')
    assert.ok(worktreeList(repo).includes(result))
  }
  assert.equal(worktreeList(repo).length, 5)
})

test('rejects malformed inputs and a Bot without an authorized working folder', async (t) => {
  const { rt, botDir, bot } = fixture(t)
  await assert.rejects(resolveWorkerDirectory(rt, bot, { mode: 'admin' }, []), /must be "read" or "write"/u)
  await assert.rejects(resolveWorkerDirectory(rt, bot, {}, []), /must be "read" or "write"/u)
  await assert.rejects(resolveWorkerDirectory(rt, bot, { mode: 'read', isolate: 'yes' }, []), /must be a boolean/u)
  await assert.rejects(resolveWorkerDirectory(rt, bot, { mode: 'read', cwd: 42 }, []), /must be a string/u)
  await assert.rejects(resolveWorkerDirectory(rt, bot, { mode: 'read' }, 'not-an-array'), /must be an array/u)
  await assert.rejects(resolveWorkerDirectory(rt, bot, null, []), /options are required/u)

  const noTeam = { dshHome: rt.dshHome, home: rt.home }
  await assert.rejects(resolveWorkerDirectory(noTeam, { id: 'nobody' }, { mode: 'read' }, []), /no authorized working folder/u)
  writeFileSync(join(botDir, 'not-dir'), 'x')
  await assert.rejects(resolveWorkerDirectory(rt, { id: 'x', workDir: join(botDir, 'not-dir') }, { mode: 'read' }, []), /does not exist or is not a folder/u)

  await assert.rejects(validateWorkerDirectory(rt, bot, null), /worker is required/u)
  await assert.rejects(validateWorkerDirectory(rt, bot, { cwd: '' }), /absolute path/u)
  await assert.rejects(validateWorkerDirectory(rt, bot, { cwd: botDir, mode: 'admin' }), /must be "read" or "write"/u)
})
