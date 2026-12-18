import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  approveWorkerMemory,
  workerKnowledge,
  WORKER_KNOWLEDGE_MAX_CHARS,
} from '../src/host/worker-knowledge.js'

function projectIdOf(path) {
  return createHash('sha256').update(realpathSync(path)).digest('hex')
}

function fakeAccessor() {
  const buckets = new Map()
  const calls = []
  const bucket = (botId, projectId, create = false) => {
    const key = `${botId}\0${projectId}`
    if (!buckets.has(key) && create) buckets.set(key, new Map())
    return buckets.get(key)
  }
  return {
    buckets,
    calls,
    async listProject(botId, projectId) {
      calls.push({ method: 'list', botId, projectId })
      const entries = bucket(botId, projectId)
      return { memories: entries ? [...entries.values()] : [] }
    },
    readProject(botId, projectId, file) {
      calls.push({ method: 'read', botId, projectId, file })
      return bucket(botId, projectId)?.get(file) ?? null
    },
    async writeProject(botId, projectId, input) {
      calls.push({ method: 'write', botId, projectId, input })
      const entries = bucket(botId, projectId, true)
      const memory = {
        file: input.file,
        name: input.name,
        description: input.description,
        type: input.type,
        content: input.content,
        pinned: input.pinned,
      }
      entries.set(input.file, memory)
      return memory
    },
  }
}

function fixture(t, { accessor = fakeAccessor() } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dk-worker-knowledge-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const repo = join(root, 'repo')
  const sub = join(repo, 'sub')
  const worktree = join(repo, '.dsh-worktrees', 'wt-one')
  const worktreeSub = join(worktree, 'src')
  const link = join(root, 'repo-link')
  const plain = join(root, 'plain')
  const plainSub = join(plain, 'nested')
  const other = join(root, 'other')
  for (const dir of [join(repo, '.git'), sub, worktreeSub, plainSub, join(other, '.dsh-worktrees', 'not-a-repo')]) {
    mkdirSync(dir, { recursive: true })
  }
  writeFileSync(join(worktree, '.git'), `gitdir: ${join(repo, '.git', 'worktrees', 'wt-one')}\n`)
  symlinkSync(repo, link)

  const bots = new Map([
    ['bot-a', { id: 'bot-a', workDir: repo }],
    ['bot-b', { id: 'bot-b', workDir: repo }],
  ])
  const rt = {
    botOf: id => bots.get(id) ?? null,
    workerProjectMemory: accessor,
  }
  const worker = (cwd, { botId = 'bot-a', id = 'worker-1' } = {}) => ({ id, botId, cwd })
  const run = (forWorker, result, overrides = {}) => ({
    id: 'run-1',
    workerId: forWorker.id,
    botId: forWorker.botId,
    status: 'completed',
    result,
    ...overrides,
  })
  return {
    root, repo, sub, worktree, worktreeSub, link, plain, plainSub, other,
    bots, rt, accessor, worker, run,
  }
}

function writes(accessor) {
  return accessor.calls.filter(call => call.method === 'write')
}

test('maps git root, subdirectory, managed worktree and symlink to one project; non-git folders stand alone', async (t) => {
  const { root, rt, accessor, worker, run, repo, sub, worktree, worktreeSub, link, plain, plainSub } = fixture(t)
  const expected = projectIdOf(repo)
  const result = 'Approved finding for project identity testing.'
  const cases = [
    ['root', repo],
    ['subdir', sub],
    ['worktree', worktree],
    ['worktree subdir', worktreeSub],
    ['symlinked alias', link],
  ]
  for (const [index, [, cwd]] of cases.entries()) {
    const w = worker(cwd, { id: `worker-${index}` })
    const saved = await approveWorkerMemory(rt, w, run(w, result, { id: `run-${index}` }), result)
    assert.equal(saved.projectId, expected, `${index} uses the canonical project id`)
  }
  for (const call of writes(accessor)) {
    assert.equal(call.botId, 'bot-a')
    assert.match(call.projectId, /^[a-f0-9]{64}$/u)
  }

  const plainWorker = worker(plain, { id: 'worker-plain' })
  const plainSaved = await approveWorkerMemory(rt, plainWorker, run(plainWorker, result, { id: 'run-plain' }), result)
  assert.equal(plainSaved.projectId, projectIdOf(plain))
  const nestedWorker = worker(plainSub, { id: 'worker-plain-nested' })
  const nestedSaved = await approveWorkerMemory(rt, nestedWorker, run(nestedWorker, result, { id: 'run-nested' }), result)
  assert.equal(nestedSaved.projectId, projectIdOf(plainSub))
  assert.notEqual(nestedSaved.projectId, plainSaved.projectId)

  assert.match(await workerKnowledge(rt, worker(link, { id: 'reader' })), /Approved finding/u)
  assert.match(await workerKnowledge(rt, plainWorker), /Approved finding/u)
  const unapprovedDir = join(root, 'unapproved')
  mkdirSync(unapprovedDir, { recursive: true })
  assert.equal(await workerKnowledge(rt, worker(unapprovedDir, { id: 'unapproved' })), '')
})

test('returns an empty string when memory is disabled, unavailable, unauthorized, or has no records', async (t) => {
  const { rt, accessor, worker, repo, sub, plain } = fixture(t)
  const valid = worker(sub)
  assert.equal(await workerKnowledge(rt, valid), '')

  assert.equal(await workerKnowledge({ ...rt, workerProjectMemory: undefined }, valid), '')
  assert.equal(await workerKnowledge({ workerProjectMemory: accessor }, valid), '')
  assert.equal(await workerKnowledge(rt, worker(repo, { botId: 'ghost' })), '')
  assert.equal(await workerKnowledge(rt, worker(join(repo, 'missing'))), '')
  assert.equal(await workerKnowledge(rt, { ...valid, id: '' }), '')
  assert.equal(await workerKnowledge(rt, null), '')

  const failing = { ...accessor, listProject: async () => { throw new Error('engine offline') } }
  assert.equal(await workerKnowledge({ ...rt, workerProjectMemory: failing }, valid), '')

  const metadataOnly = { listProject: async () => ({ memories: [{ file: 'a.md', name: 'A' }] }) }
  assert.equal(await workerKnowledge({ ...rt, workerProjectMemory: metadataOnly }, valid), '')

  assert.equal(await workerKnowledge(rt, worker(plain)), '')
})

test('approval stores only the verbatim excerpt in the owning Bot project scope, and readers see approved records', async (t) => {
  const { rt, accessor, worker, run, repo, sub, worktree, plain } = fixture(t)
  const ownerWorker = worker(sub)
  const otherBotWorker = worker(sub, { botId: 'bot-b' })
  const result = [
    'Investigation notes:',
    'The cache key must include the tenant id to avoid cross-tenant reads.',
    'Also verify the retry budget.',
    'x'.repeat(400),
  ].join('\n')
  const excerpt = 'The cache key must include the tenant id to avoid cross-tenant reads.'
  assert.match(await workerKnowledge(rt, ownerWorker), /^$/u)

  const saved = await approveWorkerMemory(rt, ownerWorker, run(ownerWorker, result), excerpt)
  assert.equal(saved.botId, 'bot-a')
  assert.equal(saved.projectId, projectIdOf(repo))
  assert.match(saved.file, /^worker-memory-[a-f0-9]{32}\.md$/u)
  assert.equal(saved.memory.content, excerpt)
  assert.equal(saved.memory.type, 'project')

  const calls = writes(accessor)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].input.content, excerpt)
  assert.equal(calls[0].input.type, 'project')
  assert.equal(calls[0].input.pinned, false)
  assert.match(calls[0].input.name, /cache key must include/u)
  assert.match(calls[0].input.description, /worker-1/u)
  assert.match(calls[0].input.description, /run-1/u)

  const fromRoot = await workerKnowledge(rt, worker(repo, { id: 'reader-root' }))
  const fromWorktree = await workerKnowledge(rt, worker(worktree, { id: 'reader-worktree' }))
  assert.match(fromRoot, /Project memory \(locally approved\)/u)
  assert.match(fromRoot, /cache key must include the tenant id/u)
  assert.equal(fromRoot, fromWorktree)
  assert.ok(!fromRoot.includes('Investigation notes'))
  assert.ok(!fromRoot.includes('retry budget'))

  assert.equal(await workerKnowledge(rt, otherBotWorker), '')
  assert.equal(await workerKnowledge(rt, worker(plain, { id: 'other-project' })), '')
  assert.equal(writes(accessor).length, 1, 'reading never writes')

  const otherResult = 'Second fact for the same project.'
  await approveWorkerMemory(rt, worker(repo, { id: 'worker-2' }), run(worker(repo, { id: 'worker-2' }), otherResult, { id: 'run-2' }), otherResult)
  const both = await workerKnowledge(rt, ownerWorker)
  assert.match(both, /cache key must include the tenant id/u)
  assert.match(both, /Second fact for the same project/u)
  assert.equal(await workerKnowledge(rt, otherBotWorker), '')
})

test('reads full content through readProject when the listing carries metadata only', async (t) => {
  const { rt, worker, sub, repo } = fixture(t)
  const projectId = projectIdOf(repo)
  const calls = []
  const accessor = {
    async listProject(botId, requested) {
      assert.equal(botId, 'bot-a')
      assert.equal(requested, projectId)
      return {
        memories: [
          { file: 'a.md', name: 'First' },
          { file: null, name: 'Direct content', content: 'Directly listed fact.' },
          { file: 'missing.md', name: 'Gone' },
          { file: 'empty.md', name: 'Empty', content: 'stale' },
        ],
      }
    },
    readProject(botId, requested, file) {
      calls.push(file)
      assert.equal(requested, projectId)
      if (file === 'a.md') return { file, name: 'First', content: 'Loaded through readProject.' }
      if (file === 'missing.md') return null
      if (file === 'empty.md') return { file, name: 'Empty', content: '   ' }
      return null
    },
  }
  const text = await workerKnowledge({ ...rt, workerProjectMemory: accessor }, worker(sub))
  assert.match(text, /Loaded through readProject/u)
  assert.match(text, /Directly listed fact/u)
  assert.ok(!text.includes('Gone'))
  assert.ok(!text.includes('stale'))
  assert.deepEqual(calls, ['a.md', 'missing.md', 'empty.md'])

  const listingWithoutReader = {
    listProject: async () => [{ file: 'b.md', name: 'Listed', content: 'Listed content works.' }],
  }
  assert.match(await workerKnowledge({ ...rt, workerProjectMemory: listingWithoutReader }, worker(sub)), /Listed content works/u)

  const arrayListing = {
    listProject: async () => [{ name: 'Array listing', content: 'Array listing content.' }],
  }
  assert.match(await workerKnowledge({ ...rt, workerProjectMemory: arrayListing }, worker(sub)), /Array listing content/u)
})

test('bounds workerKnowledge output and truncates oversized records safely', async (t) => {
  const { rt, worker, sub } = fixture(t)
  const records = Array.from({ length: 20 }, (_, index) => ({
    file: `note-${index}.md`,
    name: `${'Long title '.repeat(30)}${index}`,
    content: `note-${index}: ${'z'.repeat(1000)}`,
  }))
  const accessor = { listProject: async () => ({ memories: records }) }
  const text = await workerKnowledge({ ...rt, workerProjectMemory: accessor }, worker(sub))
  assert.ok(text.length <= WORKER_KNOWLEDGE_MAX_CHARS)
  assert.ok(text.length > 1000)
  assert.match(text, /note-0:/u)
  assert.ok(!text.includes('note-19:'))

  const huge = { listProject: async () => [{ name: 'Huge', content: 'h'.repeat(30000) }] }
  const hugeText = await workerKnowledge({ ...rt, workerProjectMemory: huge }, worker(sub))
  assert.ok(hugeText.length <= WORKER_KNOWLEDGE_MAX_CHARS)
  assert.match(hugeText, /Huge/u)
  assert.ok(hugeText.includes('h'.repeat(100)))
})

test('approval refuses non-completed, missing, foreign, or project-mismatched runs without writing', async (t) => {
  const { rt, accessor, worker, run, sub, repo, plain } = fixture(t)
  const w = worker(sub)
  const result = 'A genuine completed result.'
  const valid = run(w, result)
  const cases = [
    [null, /A completed Worker run is required/u],
    [{ ...valid, id: '' }, /run id is required/u],
    [{ ...valid, workerId: 'other-worker' }, /does not belong to this Worker/u],
    [{ ...valid, botId: 'bot-b' }, /does not belong to this Worker's Bot/u],
    [{ ...valid, status: 'running' }, /Only a completed Worker run/u],
    [{ ...valid, status: 'failed' }, /Only a completed Worker run/u],
    [{ ...valid, status: 'cancelled' }, /Only a completed Worker run/u],
    [{ ...valid, result: '' }, /no result text/u],
    [{ ...valid, result: { text: result } }, /no result text/u],
    [{ ...valid, projectId: '0'.repeat(64) }, /does not belong to this Worker's project/u],
    [{ ...valid, cwd: plain }, /does not belong to this Worker's project/u],
    [{ ...valid, cwd: repo }, null],
  ]
  for (const [candidate, pattern] of cases) {
    if (pattern === null) {
      // A run carrying the same canonical project is consistent.
      await approveWorkerMemory(rt, w, { ...candidate, id: 'run-same-project', result }, result)
    } else {
      await assert.rejects(approveWorkerMemory(rt, w, candidate, result), pattern)
    }
  }
  assert.equal(writes(accessor).length, 1)

  await assert.rejects(approveWorkerMemory({ ...rt, workerProjectMemory: undefined }, w, valid, result), /Project memory is unavailable/u)
  await assert.rejects(approveWorkerMemory(rt, worker(sub, { botId: 'ghost' }), valid, result), /existing Bot/u)
  await assert.rejects(approveWorkerMemory(rt, { ...w, cwd: join(repo, 'missing') }, valid, result), /readable project directory/u)
  assert.equal(writes(accessor).length, 1)
})

test('approval accepts only non-empty verbatim contiguous excerpts of at most 1000 characters', async (t) => {
  const { rt, accessor, worker, run, sub } = fixture(t)
  const w = worker(sub)
  const hundred = '甲'.repeat(1000)
  const over = '乙'.repeat(1001)
  const result = `Alpha beta.\nMiddle line.\nGamma delta.\n${hundred}\n${over}\nEnd.\n`
  const validRun = run(w, result)

  const rejected = [
    ['', /empty/u],
    ['  \n\t ', /empty/u],
    [null, /must be text/u],
    [42, /must be text/u],
    ['Alpha beta.\nGamma delta.', /verbatim contiguous/u],
    ['alpha beta.', /verbatim contiguous/u],
    ['Alpha  beta.', /verbatim contiguous/u],
    ['Alpha beta.…', /verbatim contiguous/u],
    [over, /at most 1000 characters/u],
  ]
  for (const [excerpt, pattern] of rejected) {
    await assert.rejects(approveWorkerMemory(rt, w, validRun, excerpt), pattern)
  }
  assert.equal(writes(accessor).length, 0)

  const saved = await approveWorkerMemory(rt, w, validRun, hundred)
  assert.equal(saved.memory.content, hundred)
  assert.equal(writes(accessor).length, 1)

  const multiline = 'Alpha beta.\nMiddle line.'
  const second = await approveWorkerMemory(rt, w, validRun, multiline)
  assert.equal(second.memory.content, multiline)
  assert.equal(writes(accessor).length, 2)
})

test('approval uses a deterministic per-run/per-excerpt file and propagates write failures', async (t) => {
  const { rt, accessor, worker, run, sub } = fixture(t)
  const w = worker(sub, { id: 'worker-repeat' })
  const r = run(w, 'Fact one.\nFact two.\nFact three.', { id: 'run-repeat' })
  const first = await approveWorkerMemory(rt, w, r, 'Fact one.')
  const second = await approveWorkerMemory(rt, w, r, 'Fact one.')
  assert.equal(second.file, first.file)
  assert.equal(accessor.buckets.get(`bot-a\0${first.projectId}`).size, 1)

  const different = await approveWorkerMemory(rt, w, r, 'Fact two.')
  assert.notEqual(different.file, first.file)
  const otherRun = await approveWorkerMemory(rt, w, { ...r, id: 'run-other' }, 'Fact one.')
  assert.notEqual(otherRun.file, first.file)
  assert.equal(accessor.buckets.get(`bot-a\0${first.projectId}`).size, 3)

  const failing = { writeProject: async () => { throw new Error('disk is read-only') } }
  await assert.rejects(
    approveWorkerMemory({ ...rt, workerProjectMemory: failing }, w, r, 'Fact three.'),
    /disk is read-only/u,
  )
})
