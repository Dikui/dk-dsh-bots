// Stateless Remote MCP 2025-11-25 Streamable HTTP JSON handler (v2.3 §5).
// Single JSON-RPC request only; no SSE, no GET/DELETE sessions; 9 first-class tools.
export const LATEST_PROTOCOL_VERSION = '2025-11-25'
export const SUPPORTED_PROTOCOL_VERSIONS = Object.freeze([
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
])
const SUPPORTED_VERSION_SET = new Set(SUPPORTED_PROTOCOL_VERSIONS)
const MAX_BODY_BYTES = 5 * 1024 * 1024
const SERVER_INFO = Object.freeze({ name: 'dk-dsh-edge-gateway', version: '0.3.0' })

export const MCP_SERVER_INSTRUCTIONS = [
  'DK Bots Remote MCP Gateway. Use these 9 tools to collaborate with authorized Bots and exchange multimodal attachments:',
  '1. Call list_bots first when starting or unsure which Bots are available; never guess Bot names or IDs.',
  '2. To upload images, PDFs, Office docs, audio, video, or large files (up to 64 MB) without consuming tokens: call prepare_upload(name, mime?, size?) to obtain an upload_url/upload_path, attachment_id, and a 5-minute scoped ticket, PUT the raw file bytes to upload_url with "Authorization: Bearer <ticket>" (or chunked via chunk_url + complete_url for >4 MB chunks), then pass attachment_ids to send_message. For tiny inline payloads (<=3 MB total), send_message also accepts inline attachments.',
  '3. Call send_message(bot, text?, attachment_ids?, attachments?, thread_key?, wait_ms?, idempotency_key?) to send a message (text and/or attachments). Reuse the same thread_key for one continuous task and pick a fresh thread_key for parallel independent tasks (concurrent calls on the same busy thread return 409).',
  '4. send_message short-waits up to 25s. If status is queued, running, or delegating, poll get_run(run_id) every 3-5 seconds until terminal (completed, failed, or stopped).',
  '5. If status is needs_input, ask the user the returned question and submit their answer via answer_input(run_id, wait_id, version, answer) (not blocked by send quotas).',
  '6. If status is waiting_approval, tell the user an admin approval is pending in DSH, then re-check with get_run.',
  '7. Use read_messages(bot, thread_key?, after_cursor?, limit?) for incremental history by cursor, and cancel_run(run_id) to cancel an active run.',
  '8. To download Bot deliverables or thread attachments: call list_files(bot, thread_key?) (or read files returned on terminal get_run / read_messages), then call get_file(file_id, offset?, max_bytes?) for inline UTF-8/base64 chunks (<=256 KB) and a 5-minute scoped download_ticket for streaming "curl -H \'Authorization: Bearer <download_ticket>\' <download_url>".',
].join('\n')

const BASE_HEADERS = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
}

export const MCP_TOOLS = Object.freeze([
  {
    name: 'list_bots',
    description: 'List ordinary Bots currently granted to the authenticated user with externalAccess enabled.',
    inputSchema: {
      type: 'object',
      properties: { view: { type: 'string', enum: ['share'], description: 'Include per-entry options for the share picker.' } },
      additionalProperties: false,
    },
  },
  {
    name: 'send_message',
    description: 'Send a message (text and/or uploaded or small inline attachments) to an authorized external Bot thread and short-wait for a reply or interactive state.',
    inputSchema: {
      type: 'object',
      properties: {
        bot: { type: 'string', description: 'Bot ID or exact Bot name.' },
        text: { type: 'string', description: 'Optional user message text (required unless attachment_ids or attachments is provided).' },
        share_action: { type: 'string', description: 'Selected action ID from list_bots(view="share"). Never infer a selection from shared content.' },
        attachment_ids: {
          type: 'array',
          items: { type: 'string' },
          maxItems: 10,
          description: 'Uploaded attachment_id values returned by POST /v1/uploads or prepare_upload.',
        },
        attachments: {
          type: 'array',
          maxItems: 10,
          description: 'Optional small inline attachments (<= 3 MB total) for clients without HTTP upload capability.',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              mime: { type: 'string' },
              content_text: { type: 'string' },
              content_base64: { type: 'string' },
            },
            required: ['name'],
            additionalProperties: false,
          },
        },
        thread_key: { type: 'string', description: 'Optional logical thread key (defaults to "default").' },
        wait_ms: { type: 'integer', minimum: 0, maximum: 25000, description: 'Short-wait timeout in milliseconds (default 12000).' },
        idempotency_key: { type: 'string', description: 'Optional idempotency key for safe retries.' },
      },
      required: ['bot'],
      additionalProperties: false,
    },
  },
  {
    name: 'prepare_upload',
    description: 'Create a staged upload (up to 64 MB) and mint a 5-minute scoped upload ticket so OAuth or headless clients can PUT raw binary bytes via HTTP without sharing the main Bearer token.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Display filename (e.g. report.pdf or screenshot.png).' },
        mime: { type: 'string', description: 'Optional declared MIME type.' },
        size: { type: 'integer', minimum: 0, maximum: 67108864, description: 'Optional exact file byte size.' },
      },
      required: ['name'],
      additionalProperties: false,
    },
  },
  {
    name: 'list_files',
    description: 'List Bot deliverables and attachments belonging to a caller-owned external Bot thread.',
    inputSchema: {
      type: 'object',
      properties: {
        bot: { type: 'string', description: 'Bot ID or exact Bot name.' },
        thread_key: { type: 'string', description: 'Optional logical thread key (defaults to "default").' },
      },
      required: ['bot'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_file',
    description: 'Read a caller-owned thread file chunk (UTF-8 text or base64, up to 256 KB) and/or mint a 5-minute scoped download ticket for GET /v1/files/:file_id.',
    inputSchema: {
      type: 'object',
      properties: {
        file_id: { type: 'string', description: 'Opaque file_id returned by list_files, get_run, or read_messages.' },
        offset: { type: 'integer', minimum: 0, description: 'Byte offset to read from (default 0).' },
        max_bytes: { type: 'integer', minimum: 0, maximum: 262144, description: 'Max bytes to read inline (0 = return download ticket only, default 65536).' },
      },
      required: ['file_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'answer_input',
    description: 'Answer a pending needs_input question for a caller-owned run (never blocked by send quotas).',
    inputSchema: {
      type: 'object',
      properties: {
        run_id: { type: 'string' },
        wait_id: { type: 'string' },
        version: { type: 'integer', minimum: 0 },
        answer: { type: 'string' },
        idempotency_key: { type: 'string' },
      },
      required: ['run_id', 'wait_id', 'version', 'answer'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_run',
    description: 'Get the current derived state, approval summary, needs_input question, or final reply for a caller-owned run.',
    inputSchema: {
      type: 'object',
      properties: {
        run_id: { type: 'string' },
      },
      required: ['run_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'read_messages',
    description: 'Incrementally read messages from a caller-owned external Bot thread using a forward cursor.',
    inputSchema: {
      type: 'object',
      properties: {
        bot: { type: 'string', description: 'Bot ID or exact Bot name.' },
        thread_key: { type: 'string' },
        after_cursor: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
      required: ['bot'],
      additionalProperties: false,
    },
  },
  {
    name: 'cancel_run',
    description: 'Cancel a caller-owned active run and its delegated sub-work tree.',
    inputSchema: {
      type: 'object',
      properties: {
        run_id: { type: 'string' },
      },
      required: ['run_id'],
      additionalProperties: false,
    },
  },
])

function sendJson(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    ...BASE_HEADERS,
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
  })
  res.end(payload)
  return status
}

function sendEmpty(res, status) {
  res.writeHead(status, {
    ...BASE_HEADERS,
    'content-length': 0,
  })
  res.end()
  return status
}

function jsonRpcResult(id, result) {
  return { jsonrpc: '2.0', id, result }
}

function jsonRpcError(id, code, message, data) {
  return {
    jsonrpc: '2.0',
    id: id ?? null,
    error: { code, message, ...(data !== undefined ? { data } : {}) },
  }
}

function toolOk(payload) {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    structuredContent: payload,
  }
}

function toolError(payload) {
  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    structuredContent: payload,
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isAcceptableAcceptHeader(rawAccept) {
  if (rawAccept === undefined || rawAccept === null || rawAccept === '') return true
  if (typeof rawAccept !== 'string') return false
  const tokens = rawAccept.split(',').map(part => part.split(';')[0].trim().toLowerCase())
  return tokens.some(t => t === 'application/json' || t === 'application/*' || t === '*/*')
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    let done = false
    const fail = (status, code, message) => {
      if (done) return
      done = true
      reject(Object.assign(new Error(message), { status, code }))
    }
    req.on('data', (chunk) => {
      if (done) return
      total += chunk.length
      if (total > MAX_BODY_BYTES) {
        fail(413, 'edge/payload-too-large', 'Request body exceeds 5 MB limit.')
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (done) return
      done = true
      const raw = Buffer.concat(chunks).toString('utf8')
      if (raw.trim() === '') {
        resolve({ empty: true })
        return
      }
      try {
        resolve({ value: JSON.parse(raw) })
      } catch {
        reject(Object.assign(new Error('Invalid JSON payload.'), { status: 400, jsonRpcCode: -32700 }))
      }
    })
    req.on('error', (err) => {
      fail(400, 'edge/read-error', err?.message ?? 'Failed to read request body.')
    })
  })
}

export function createMcpHandler({ store, backend, runs, auth, attachments = null }) {
  const listAccessibleBots = async (userId) => {
    const grantedIds = new Set(store.listGrantedBotIds(userId))
    if (grantedIds.size === 0) return []
    const allBots = await backend.listBots()
    if (!Array.isArray(allBots)) return []
    return allBots.filter(b => b && grantedIds.has(b.id) && b.externalAccess === true && b.isMain !== true)
  }

  const resolveAccessibleBot = async (userId, botRef) => {
    if (typeof botRef !== 'string' || botRef.trim() === '') return null
    const needle = botRef.trim()
    const accessible = await listAccessibleBots(userId)
    return accessible.find(b => b.id === needle) ?? accessible.find(b => b.name === needle) ?? null
  }

  const callTool = async (name, args, { user, token }) => {
    if (name === 'list_bots') {
      const bots = await listAccessibleBots(user.id)
      const check = await auth.recheckAccess({ userId: user.id, tokenId: token.id, backend })
      if (!check.ok) throw Object.assign(new Error(check.message), { status: check.status, code: check.code })
      return toolOk({
        bots: bots.map(b => ({
          id: b.id,
          name: b.name ?? b.id,
          role: b.role ?? '',
        })),
        ...(args.view === 'share' ? {
          share_actions: Object.fromEntries(bots.map(b => [b.id, (b.shareOptions ?? []).map(o => o.label)])),
          share_ids: Object.fromEntries(bots.map(b => [b.id, Object.fromEntries((b.shareOptions ?? []).map(o => [o.label, o.id]))])),
          share_defaults: Object.fromEntries(bots.map(b => [b.id, b.shareOptions?.[0]?.id ?? 'none'])),
        } : {}),
      })
    }

    if (name === 'send_message') {
      if (args.asset_action !== undefined) return toolError({ code: 409, error: 'edge/stale-picker', message: '请重新下载分享快捷指令。' })
      const bot = await resolveAccessibleBot(user.id, args.bot)
      if (!bot) {
        return toolError({ code: 404, error: 'edge/bot-not-found', message: 'Bot not found or not accessible.' })
      }
      const res = await runs.sendMessage({
        user,
        token,
        bot,
        text: args.text,
        shareAction: args.share_action,
        attachmentIds: args.attachment_ids,
        inlineAttachments: args.attachments,
        threadKey: args.thread_key,
        waitMs: args.wait_ms,
        idempotencyKey: args.idempotency_key,
      })
      return res.isBusinessError ? toolError(res.body) : toolOk(res.body)
    }

    if (name === 'prepare_upload') {
      if (!attachments) {
        return toolError({ code: 503, error: 'edge/attachments-unavailable', message: 'Attachment service is unavailable.' })
      }
      const check = await auth.recheckAccess({ userId: user.id, tokenId: token.id, backend })
      if (!check.ok) throw Object.assign(new Error(check.message), { status: check.status, code: check.code })
      const prepared = attachments.prepareUpload({
        user,
        token,
        name: args.name,
        mime: args.mime,
        size: args.size,
      })
      return toolOk(prepared)
    }

    if (name === 'list_files') {
      const bot = await resolveAccessibleBot(user.id, args.bot)
      if (!bot) {
        return toolError({ code: 404, error: 'edge/bot-not-found', message: 'Bot not found or not accessible.' })
      }
      const res = await runs.listFiles({
        user,
        token,
        bot,
        threadKey: args.thread_key,
      })
      return res.isBusinessError ? toolError(res.body) : toolOk(res.body)
    }

    if (name === 'get_file') {
      if (!attachments) {
        return toolError({ code: 503, error: 'edge/attachments-unavailable', message: 'Attachment service is unavailable.' })
      }
      const res = await attachments.readFileForMcp({
        user,
        token,
        fileId: args.file_id,
        offset: args.offset,
        maxBytes: args.max_bytes,
      })
      return toolOk(res)
    }

    if (name === 'answer_input') {
      const res = await runs.answerInput({
        user,
        token,
        runId: args.run_id,
        waitId: args.wait_id,
        version: args.version,
        answer: args.answer,
        idempotencyKey: args.idempotency_key,
      })
      return res.isBusinessError ? toolError(res.body) : toolOk(res.body)
    }

    if (name === 'get_run') {
      const res = await runs.getRun({ user, token, runId: args.run_id })
      return res.isBusinessError ? toolError(res.body) : toolOk(res.body)
    }

    if (name === 'read_messages') {
      const bot = await resolveAccessibleBot(user.id, args.bot)
      if (!bot) {
        return toolError({ code: 404, error: 'edge/bot-not-found', message: 'Bot not found or not accessible.' })
      }
      const res = await runs.readMessages({
        user,
        token,
        bot,
        threadKey: args.thread_key,
        afterCursor: args.after_cursor,
        limit: args.limit,
      })
      return res.isBusinessError ? toolError(res.body) : toolOk(res.body)
    }

    if (name === 'cancel_run') {
      const res = await runs.cancelRun({ user, token, runId: args.run_id })
      return res.isBusinessError ? toolError(res.body) : toolOk(res.body)
    }

    return null
  }

  return async function handleMcp(req, res, { auth: authCtx }) {
    if (!isAcceptableAcceptHeader(req.headers.accept)) {
      return sendJson(res, 406, jsonRpcError(null, -32600, 'Accept header must allow application/json or text/event-stream.'))
    }
    const contentType = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase()
    if (contentType !== 'application/json') {
      return sendJson(res, 415, jsonRpcError(null, -32600, 'Content-Type must be application/json.'))
    }

    let parsed
    try {
      parsed = await readJsonBody(req)
    } catch (err) {
      const status = Number.isInteger(err?.status) ? err.status : 400
      return sendJson(res, status, jsonRpcError(null, err?.jsonRpcCode ?? -32600, err?.message ?? 'Invalid request body.'))
    }

    if (parsed.empty) {
      return sendJson(res, 400, jsonRpcError(null, -32700, 'Empty JSON-RPC body.'))
    }

    const msg = parsed.value
    // Stateless HTTP JSON accepts strictly a SINGLE JSON-RPC 2.0 message (no batches).
    if (Array.isArray(msg) || !isPlainObject(msg) || msg.jsonrpc !== '2.0') {
      return sendJson(res, 400, jsonRpcError(null, -32600, 'Expected a single JSON-RPC 2.0 object.'))
    }

    // Notifications and JSON-RPC responses return empty 202.
    const hasMethod = typeof msg.method === 'string' && msg.method !== ''
    const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined
    if (!hasMethod) {
      if (Object.prototype.hasOwnProperty.call(msg, 'result') || Object.prototype.hasOwnProperty.call(msg, 'error')) {
        return sendEmpty(res, 202)
      }
      return sendJson(res, 400, jsonRpcError(hasId ? msg.id : null, -32600, 'Missing method.'))
    }
    if (!hasId) {
      // Check MCP-Protocol-Version header even on notifications when provided.
      const hdrVer = req.headers['mcp-protocol-version']
      if (typeof hdrVer === 'string' && hdrVer.trim() !== '' && !SUPPORTED_VERSION_SET.has(hdrVer.trim())) {
        return sendJson(res, 400, jsonRpcError(null, -32600, `Unsupported MCP-Protocol-Version: ${hdrVer.trim()}`))
      }
      return sendEmpty(res, 202)
    }

    const id = msg.id
    const method = msg.method
    const params = msg.params === undefined ? {} : msg.params
    if (!isPlainObject(params)) {
      return sendJson(res, 400, jsonRpcError(id, -32602, 'params must be an object.'))
    }

    if (method === 'initialize') {
      const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion.trim() : ''
      const protocolVersion = SUPPORTED_VERSION_SET.has(requested) ? requested : LATEST_PROTOCOL_VERSION
      return sendJson(res, 200, jsonRpcResult(id, {
        protocolVersion,
        capabilities: {
          tools: { listChanged: false },
        },
        serverInfo: SERVER_INFO,
        instructions: MCP_SERVER_INSTRUCTIONS,
      }))
    }

    // Pre-negotiation discovery probe (e.g. Claude Code MCP 2026-07-28 `server/discover`):
    // return JSON-RPC -32601 (HTTP 200) before header-version check so clients fall back
    // cleanly to `initialize` without recording spurious HTTP 400 errors.
    if (method === 'server/discover') {
      return sendJson(res, 200, jsonRpcError(id, -32601, 'Method not found: server/discover'))
    }

    // Validate MCP-Protocol-Version header on subsequent requests; missing header falls back compatibly.
    const rawHeaderVersion = req.headers['mcp-protocol-version']
    if (rawHeaderVersion !== undefined) {
      const headerVersion = String(rawHeaderVersion).trim()
      if (headerVersion !== '' && !SUPPORTED_VERSION_SET.has(headerVersion)) {
        return sendJson(res, 400, jsonRpcError(id, -32600, `Unsupported MCP-Protocol-Version: ${headerVersion}`))
      }
    }

    if (method === 'ping') {
      return sendJson(res, 200, jsonRpcResult(id, {}))
    }

    if (method === 'tools/list') {
      return sendJson(res, 200, jsonRpcResult(id, { tools: MCP_TOOLS }))
    }

    if (method === 'tools/call') {
      const toolName = params.name
      const toolArgs = params.arguments === undefined ? {} : params.arguments
      if (typeof toolName !== 'string' || !isPlainObject(toolArgs)) {
        return sendJson(res, 200, jsonRpcError(id, -32602, 'tools/call requires string name and object arguments.'))
      }
      try {
        const result = await callTool(toolName, toolArgs, authCtx)
        if (!result) {
          return sendJson(res, 200, jsonRpcError(id, -32601, `Unknown tool: ${toolName}`))
        }
        return sendJson(res, 200, jsonRpcResult(id, result))
      } catch (err) {
        if (err?.code === 'ELOCKLOST' || err?.code === 'bot/read-only' || err?.status === 503) {
          return sendJson(res, 503, jsonRpcError(id, -32000, err?.message ?? 'Gateway write lease unavailable.'))
        }
        if (err?.status === 401 || err?.status === 403) {
          return sendJson(res, err.status, jsonRpcError(id, -32001, err?.message ?? 'Unauthorized.'))
        }
        if (err?.status === 400 || err?.status === 404 || err?.status === 409 || err?.status === 410 || err?.status === 413 || err?.status === 429 || err?.status === 507) {
          return sendJson(res, 200, jsonRpcResult(id, toolError({
            code: err.status,
            error: err.code ?? 'edge/tool-error',
            message: err.message ?? 'Tool call failed.',
          })))
        }
        return sendJson(res, 200, jsonRpcResult(id, toolError({
          code: 500,
          error: err?.code ?? 'edge/internal-error',
          message: 'Internal tool execution error.',
        })))
      }
    }

    return sendJson(res, 200, jsonRpcError(id, -32601, `Method not found: ${method}`))
  }
}
