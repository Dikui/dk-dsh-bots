#!/usr/bin/env node
// Local interactive Remote MCP (2025-11-25) demo server.
// Strictly binds 127.0.0.1:17910 (never touches tunnel port 17900 or ~/.dsh).
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generateToken, hashToken } from './auth.js'
import { createEdgeGatewayServer } from './server.js'

const HOST = '127.0.0.1'
const PORT = Number(process.env.DEMO_PORT || 17910)
const DEMO_TOKEN = process.env.DEMO_TOKEN || generateToken().raw
const print = text => process.stdout.write(`${text}\n`)

function createDemoBackend() {
  const listeners = new Set()
  const threads = new Map()
  const runs = new Map()
  const messagesByThread = new Map()
  const lease = Object.freeze({ access: 'locked', epoch: 1, serial: 1 })
  const bots = [
    { id: 'main', name: 'Chief', role: 'Main Bot (hidden from MCP)', isMain: true, externalAccess: false },
    { id: 'researcher', name: 'Researcher', role: 'Deep research assistant', isMain: false, externalAccess: true },
    { id: 'reviewer', name: 'Reviewer', role: 'Code review assistant', isMain: false, externalAccess: true },
  ]

  const emit = (ev) => {
    for (const fn of listeners) fn(ev)
  }

  return {
    apiVersion: 2,
    ensureLoaded: async () => {},
    acquireWriteLease: async () => lease,
    getWriteLease: () => lease,
    assertWriteLease: (given) => {
      if (!given || given.access !== 'locked' || given.epoch !== lease.epoch || given.serial !== lease.serial) {
        throw Object.assign(new Error('lease lost'), { code: 'ELOCKLOST' })
      }
    },
    onWriteLeaseChanged: () => () => {},
    getHostState: () => ({ writable: true, access: 'locked', epoch: lease.epoch, serial: lease.serial }),
    listBots: async () => bots,
    getBot: async botId => bots.find(b => b.id === botId) ?? null,
    ensureExternalThread: async ({ threadId, botId, callerId, threadKey }) => {
      const existing = threads.get(threadId)
      if (existing) return existing
      const created = { threadId, botId, callerId, threadKey, sessionId: `ses_${threadId}`, sessionEpoch: 1 }
      threads.set(threadId, created)
      messagesByThread.set(threadId, [])
      return created
    },
    listExternalThreads: async ({ callerId, botId } = {}) =>
      [...threads.values()].filter(t => (!callerId || t.callerId === callerId) && (!botId || t.botId === botId)),
    archiveExternalThread: async threadId => threads.delete(threadId),
    sendExternalMessage: async ({ runId, rootWorkId, threadId, botId, text }) => {
      const list = messagesByThread.get(threadId) ?? []
      list.push({ seq: list.length + 1, kind: 'user', text, time: Date.now() })
      messagesByThread.set(threadId, list)
      const reply = `[demo:${botId}] Received: ${text}`
      const snap = {
        runId,
        rootWorkId,
        status: 'running',
        stateVersion: 1,
        rootSessionId: `ses_${threadId}`,
        rootSessionEpoch: 1,
      }
      runs.set(runId, snap)
      setTimeout(() => {
        const cur = runs.get(runId)
        if (!cur || cur.status === 'stopped') return
        list.push({ seq: list.length + 1, kind: 'bot', text: reply, time: Date.now() })
        const done = {
          ...cur,
          status: 'completed',
          stateVersion: cur.stateVersion + 1,
          reply,
          cursor: String(list.length),
        }
        runs.set(runId, done)
        emit(done)
      }, 250)
      return snap
    },
    answerExternalQuestion: async ({ runId, rootWorkId }) => {
      const cur = runs.get(runId)
      const next = { runId, rootWorkId, status: 'running', stateVersion: (cur?.stateVersion ?? 0) + 1 }
      runs.set(runId, next)
      emit(next)
      return { ok: true, snapshot: next }
    },
    cancelExternalRun: async ({ runId, rootWorkId }) => {
      const cur = runs.get(runId)
      const next = { runId, rootWorkId, status: 'stopped', stateVersion: (cur?.stateVersion ?? 0) + 1 }
      runs.set(runId, next)
      emit(next)
      return { ok: true, snapshot: next }
    },
    getExternalRunSnapshots: async runIds => runIds.map(id => runs.get(id)).filter(Boolean),
    listExternalRunsUpdatedSince: async () => [...runs.values()],
    listMessagesAfter: async (botId, { threadId, cursor }) => {
      const list = messagesByThread.get(threadId) ?? []
      const after = cursor ? Number(cursor) || 0 : 0
      const items = list.filter(m => m.seq > after)
      return {
        botId,
        sessionId: `ses_${threadId}`,
        sessionChanged: false,
        items,
        cursor: String(list.length),
        hasMore: false,
      }
    },
    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    registerEdgeAdmin: () => () => {},
  }
}

async function main() {
  const dir = mkdtempSync(join(tmpdir(), 'dk-mcp-demo-'))
  const backend = createDemoBackend()
  const gw = createEdgeGatewayServer({
    dbPath: join(dir, 'gateway.sqlite'),
    configPath: join(dir, 'config.json'),
    backend,
    host: HOST,
    port: PORT,
    publicBaseUrl: null,
  })
  const port = await gw.start(backend.getWriteLease())
  gw.store.createUser({ id: 'demo', name: 'Demo User' })
  gw.store.createToken({
    id: 'tok_demo',
    userId: 'demo',
    label: 'demo',
    tokenHash: hashToken(DEMO_TOKEN),
    tokenPrefix: DEMO_TOKEN.slice(0, 17),
  })
  gw.store.grantBot({ userId: 'demo', botId: 'researcher' })
  gw.store.grantBot({ userId: 'demo', botId: 'reviewer' })

  const base = `http://${HOST}:${port}`
  print(`Remote MCP demo listening at ${base}/mcp`)
  print(`Health check: ${base}/v1/health`)
  print(`Demo Bearer Token: ${DEMO_TOKEN}`)
  print(`Try:\n  curl -sS ${base}/mcp -H "Authorization: Bearer ${DEMO_TOKEN}" -H "Content-Type: application/json" -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'`)

  const shutdown = async () => {
    await gw.close()
    rmSync(dir, { recursive: true, force: true })
    process.exit(0)
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
