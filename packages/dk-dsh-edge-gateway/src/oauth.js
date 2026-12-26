// MCP OAuth 2.1 (RFC 9728 Protected Resource Metadata, RFC 8414 Authorization Server
// Metadata, RFC 7591 Dynamic Client Registration, PKCE S256) with optional team access
// passcode and DSH Owner approval queue. Zero external dependencies.
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { clientIpOf, generateToken, hashMemberPin, hashToken, validateMemberPin, verifyMemberPin } from './auth.js'

const PASSCODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
const FORBIDDEN_REDIRECT_SCHEMES = new Set(['javascript:', 'data:', 'vbscript:', 'file:', 'blob:'])
const PKCE_VERIFIER_RE = /^[A-Za-z0-9\-._~]{43,128}$/
const PKCE_CHALLENGE_RE = /^[A-Za-z0-9_-]{43,128}$/
const CUSTOM_SCHEME_RE = /^[a-z][a-z0-9+.-]{1,31}:\/\//i
const MAX_OAUTH_BODY_BYTES = 64 * 1024
const HOUR_MS = 60 * 60_000

const SECURITY_JSON_HEADERS = {
  'cache-control': 'no-store',
  pragma: 'no-cache',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
}

const SECURITY_HTML_HEADERS = {
  'cache-control': 'no-store',
  pragma: 'no-cache',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'",
}

export function generatePasscode(length = 6) {
  const safeLen = Number.isInteger(length) && length >= 4 && length <= 32 ? length : 6
  const bytes = randomBytes(safeLen)
  let out = ''
  for (let i = 0; i < safeLen; i += 1) {
    out += PASSCODE_ALPHABET[bytes[i] % PASSCODE_ALPHABET.length]
  }
  return out
}

export function verifyPkceS256(codeVerifier, codeChallenge) {
  if (typeof codeVerifier !== 'string' || typeof codeChallenge !== 'string') return false
  if (!PKCE_VERIFIER_RE.test(codeVerifier) || !PKCE_CHALLENGE_RE.test(codeChallenge)) return false
  const actual = createHash('sha256').update(codeVerifier, 'ascii').digest('base64url')
  const bufA = Buffer.from(actual, 'utf8')
  const bufB = Buffer.from(codeChallenge, 'utf8')
  if (bufA.length !== bufB.length) return false
  return timingSafeEqual(bufA, bufB)
}

function sha256Equal(a, b) {
  const bufA = createHash('sha256').update(String(a ?? ''), 'utf8').digest()
  const bufB = createHash('sha256').update(String(b ?? ''), 'utf8').digest()
  return timingSafeEqual(bufA, bufB)
}

function escapeHtml(raw) {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function isLoopbackUrl(parsed) {
  return parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())
}

export function isValidRedirectUri(rawUri) {
  if (typeof rawUri !== 'string') return false
  const trimmed = rawUri.trim()
  if (trimmed === '' || trimmed.length > 2048 || /[\u0000-\u001F\u007F]/.test(trimmed)) return false
  let parsed
  try {
    parsed = new URL(trimmed)
  } catch {
    return false
  }
  if (parsed.hash) return false
  const proto = parsed.protocol.toLowerCase()
  if (FORBIDDEN_REDIRECT_SCHEMES.has(proto)) return false
  if (parsed.username || parsed.password) return false
  if (proto === 'https:') return Boolean(parsed.hostname)
  if (proto === 'http:') return isLoopbackUrl(parsed)
  return CUSTOM_SCHEME_RE.test(trimmed)
}

export function matchesRegisteredRedirectUri(requestedUri, registeredUris) {
  if (!isValidRedirectUri(requestedUri) || !Array.isArray(registeredUris)) return false
  let reqUrl
  try {
    reqUrl = new URL(requestedUri)
  } catch {
    return false
  }
  for (const reg of registeredUris) {
    if (typeof reg !== 'string') continue
    if (reg === requestedUri) return true
    try {
      const regUrl = new URL(reg)
      // RFC 8252 §7.3: loopback redirect URIs allow dynamic ephemeral ports.
      if (
        isLoopbackUrl(reqUrl)
        && isLoopbackUrl(regUrl)
        && reqUrl.hostname.toLowerCase() === regUrl.hostname.toLowerCase()
        && reqUrl.pathname === regUrl.pathname
        && reqUrl.search === regUrl.search
      ) {
        return true
      }
    } catch { /* ignore invalid stored entry */ }
  }
  return false
}

function parseCookies(rawHeader) {
  const out = new Map()
  if (typeof rawHeader !== 'string' || rawHeader === '') return out
  for (const pair of rawHeader.split(';')) {
    const idx = pair.indexOf('=')
    if (idx <= 0) continue
    const key = pair.slice(0, idx).trim()
    const val = pair.slice(idx + 1).trim()
    if (key) out.set(key, val)
  }
  return out
}

function readBody(req, maxBytes = MAX_OAUTH_BODY_BYTES) {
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
      if (total > maxBytes) {
        fail(413, 'edge/payload-too-large', 'Request body is too large.')
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (done) return
      done = true
      resolve(Buffer.concat(chunks).toString('utf8'))
    })
    req.on('error', (err) => {
      fail(400, 'edge/read-error', err?.message ?? 'Failed to read request body.')
    })
  })
}

async function parseJsonOrForm(req) {
  const raw = await readBody(req)
  const contentType = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase()
  if (contentType === 'application/x-www-form-urlencoded') {
    const params = new URLSearchParams(raw)
    const obj = {}
    for (const [k, v] of params.entries()) {
      obj[k] = v
    }
    return obj
  }
  if (raw.trim() === '') return {}
  try {
    const parsed = JSON.parse(raw)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

function sendJson(res, status, body, extraHeaders = {}) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    ...SECURITY_JSON_HEADERS,
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    ...extraHeaders,
  })
  res.end(payload)
  return status
}

function sendHtml(res, status, html, extraHeaders = {}) {
  res.writeHead(status, {
    ...SECURITY_HTML_HEADERS,
    'content-type': 'text/html; charset=utf-8',
    'content-length': Buffer.byteLength(html),
    ...extraHeaders,
  })
  res.end(html)
  return status
}

function renderPageShell(title, bodyHtml) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
:root{color-scheme:light dark;--bg:#f5f6f8;--card:#fff;--ink:#14171a;--muted:#5c6670;--line:#e1e5ea;--accent:#2563eb;--danger:#dc2626;--danger-bg:#fef2f2;--ok:#15803d;--ok-bg:#f0fdf4}
@media(prefers-color-scheme:dark){:root{--bg:#0f1115;--card:#181b21;--ink:#f1f5f9;--muted:#94a3b8;--line:#2b303a;--accent:#3b82f6;--danger:#f87171;--danger-bg:#2a1414;--ok:#4ade80;--ok-bg:#102619}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;background:var(--bg);color:var(--ink);font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"PingFang SC","Microsoft YaHei",sans-serif}
.card{width:100%;max-width:420px;background:var(--card);border:1px solid var(--line);border-radius:14px;padding:24px;box-shadow:0 10px 30px rgba(0,0,0,.08)}
h1{margin:0 0 6px;font-size:19px;line-height:1.3}
.sub{margin:0 0 18px;color:var(--muted);font-size:13px}
.alert{margin:0 0 14px;padding:10px 12px;border-radius:8px;font-size:13px;background:var(--danger-bg);color:var(--danger);border:1px solid color-mix(in srgb,var(--danger) 30%,transparent)}
.okbox{margin:14px 0 0;padding:12px;border-radius:8px;font-size:13px;background:var(--ok-bg);color:var(--ok);border:1px solid color-mix(in srgb,var(--ok) 30%,transparent)}
label{display:block;margin:0 0 12px;font-size:13px;font-weight:500}
input,textarea{width:100%;margin-top:5px;padding:9px 11px;border-radius:8px;border:1px solid var(--line);background:transparent;color:var(--ink);font:inherit}
textarea{min-height:68px;resize:vertical}
input:focus,textarea:focus{outline:2px solid color-mix(in srgb,var(--accent) 45%,transparent);border-color:var(--accent)}
button,.btn{width:100%;display:inline-flex;align-items:center;justify-content:center;margin-top:6px;padding:10px 14px;border:0;border-radius:8px;background:var(--accent);color:#fff;font:inherit;font-weight:600;cursor:pointer;text-decoration:none}
button:hover,.btn:hover{filter:brightness(1.06)}
.meta{margin-top:14px;font-size:12px;color:var(--muted);text-align:center}
.spin{width:28px;height:28px;border-radius:999px;border:3px solid var(--line);border-top-color:var(--accent);animation:sp .9s linear infinite;margin:8px auto 14px}
@keyframes sp{to{transform:rotate(360deg)}}
.center{text-align:center}
.hidden{display:none}
</style>
</head>
<body>
<main class="card">${bodyHtml}</main>
</body>
</html>`
}

function renderRequestForm({
  clientName,
  requirePasscode,
  csrfToken,
  hiddenParams,
  applicantName = '',
  note = '',
  errorMsg = '',
}) {
  const hiddenInputs = Object.entries(hiddenParams)
    .filter(([, v]) => typeof v === 'string' && v !== '')
    .map(([k, v]) => `<input type="hidden" name="${escapeHtml(k)}" value="${escapeHtml(v)}">`)
    .join('\n')
  const passcodeField = requirePasscode
    ? `<label>准入短口令
<input name="passcode" type="password" autocomplete="one-time-code" required maxlength="32" placeholder="输入团队准入短口令">
</label>`
    : ''
  const alertHtml = errorMsg ? `<div class="alert" role="alert">${escapeHtml(errorMsg)}</div>` : ''
  return renderPageShell('申请接入 DK Bots', `
<h1>申请接入 DK Bots</h1>
<p class="sub">客户端：<strong>${escapeHtml(clientName || 'MCP Client')}</strong><br>提交后由管理员在 DSH 中审批。</p>
${alertHtml}
<form method="POST" action="/oauth/authorize">
${hiddenInputs}
<input type="hidden" name="csrf_token" value="${escapeHtml(csrfToken)}">
<label>你的名称 / 昵称
<input name="applicant_name" type="text" required maxlength="60" value="${escapeHtml(applicantName)}" placeholder="例如：Alice">
</label>
<label>备注（选填）
<textarea name="note" maxlength="160" placeholder="说明用途或团队，方便管理员识别">${escapeHtml(note)}</textarea>
</label>
<label>个人短口令 / PIN（选填，4–32 位）
<input name="member_pin" type="password" autocomplete="current-password" minlength="4" maxlength="32" placeholder="首次设置后，你的其他 Agent 与快捷指令凭同名+口令免审直通">
</label>
${passcodeField}
<button type="submit">申请接入</button>
</form>
<p class="meta">全程无需手动复制密钥，批准后将自动返回客户端。</p>`)
}

function renderWaitingPage({ requestId, pollSecret, applicantName, clientName, expiresAt, nowMs = Date.now() }) {
  const payloadJson = JSON.stringify({ request_id: requestId, poll_secret: pollSecret }).replace(/</g, '\\u003c')
  const hasExpiry = Number.isFinite(expiresAt) && expiresAt > 0
  const validityText = hasExpiry
    ? `约 ${Math.max(1, Math.ceil((expiresAt - nowMs) / 60_000))} 分钟内有效`
    : '长期有效，直到管理员批准或拒绝'
  return renderPageShell('等待管理员批准', `
<div class="center">
  <div id="spinner" class="spin" aria-hidden="true"></div>
  <h1 id="title">等待管理员批准</h1>
  <p class="sub" id="desc">已为 <strong>${escapeHtml(applicantName)}</strong>（${escapeHtml(clientName || 'MCP Client')}）提交接入申请，请等待管理员在 DSH 中审批（${validityText}）。</p>
  <div id="box" class="hidden"></div>
  <a id="fallback" class="btn hidden" href="#">返回客户端</a>
</div>
<script>
(function(){
  const body = ${payloadJson};
  const spinner = document.getElementById('spinner');
  const title = document.getElementById('title');
  const desc = document.getElementById('desc');
  const box = document.getElementById('box');
  const fallback = document.getElementById('fallback');
  let stopped = false;
  function showEnd(t, msg, isErr) {
    stopped = true;
    spinner.classList.add('hidden');
    title.textContent = t;
    desc.textContent = '';
    box.className = isErr ? 'alert' : 'okbox';
    box.textContent = msg;
  }
  async function poll() {
    if (stopped) return;
    try {
      const r = await fetch('/oauth/status', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'accept': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!r.ok) {
        showEnd('查询失败', '申请状态已失效，请回到客户端重新发起连接。', true);
        return;
      }
      const d = await r.json();
      if (d.status === 'approved' && d.redirect_url) {
        showEnd('已批准', '正在自动返回你的客户端…', false);
        fallback.href = d.redirect_url;
        fallback.classList.remove('hidden');
        window.location.replace(d.redirect_url);
        return;
      }
      if (d.status === 'denied') {
        showEnd('申请已拒绝', d.reason ? ('原因：' + d.reason) : '管理员拒绝了本次接入申请。', true);
        return;
      }
      if (d.status === 'expired' || d.status === 'exchanged' || d.status === 'already_issued') {
        showEnd('申请已结束', '本次申请已过期或已完成，请回到客户端重新发起连接。', true);
        return;
      }
    } catch (_) {}
    setTimeout(poll, 2000);
  }
  setTimeout(poll, 1200);
})();
</script>`)
}

function renderAutoApprovedPage({ redirectUrl, applicantName, clientName }) {
  const targetJson = JSON.stringify(String(redirectUrl)).replace(/</g, '\\u003c')
  return renderPageShell('已批准', `
<div class="center">
  <h1>已批准</h1>
  <p class="sub">已通过 <strong>${escapeHtml(applicantName)}</strong> 的个人短口令验证，正在自动返回 <strong>${escapeHtml(clientName || 'MCP Client')}</strong>…</p>
  <div class="okbox">授权已完成，若浏览器未自动打开客户端，请点击下方按钮。</div>
  <a id="fallback" class="btn" href="${escapeHtml(redirectUrl)}">返回客户端</a>
</div>
<script>
(function(){
  const target = ${targetJson};
  window.location.replace(target);
})();
</script>`)
}

function renderErrorPage(title, message) {
  return renderPageShell(title, `
<h1>${escapeHtml(title)}</h1>
<div class="alert" role="alert">${escapeHtml(message)}</div>
<p class="meta">请回到你的 MCP 客户端重试。</p>`)
}

export function createOAuthHandler({
  store,
  getPublicBaseUrl = () => null,
  getAccessPasscode = () => null,
  trustedProxy = false,
  now = Date.now,
  registerLimitPerHour = 20,
  requestLimitPerHour = 5,
  passcodeFailureLimit = 5,
  passcodeLockoutMs = 10 * 60_000,
  pinFailureLimit = 5,
  pinLockoutMs = 10 * 60_000,
  maxPendingRequests = 100,
  requestTtlMs = null,
  codeTtlMs = 60_000,
} = {}) {
  const hasRequestTtl = Number.isFinite(requestTtlMs) && requestTtlMs > 0
  const nextRequestExpiresAt = ts => (hasRequestTtl ? ts + requestTtlMs : null)
  if (!hasRequestTtl && typeof store.clearPendingOAuthExpiry === 'function') {
    store.clearPendingOAuthExpiry(now())
  }
  const registerBuckets = new Map() // ip -> timestamps[]
  const requestBuckets = new Map() // ip -> timestamps[]
  const passcodeFailures = new Map() // ip -> { timestamps[], lockedUntil }
  const pinFailures = new Map() // key -> { timestamps[], lockedUntil }

  const resolveBaseUrl = (req) => {
    const configured = getPublicBaseUrl()
    if (typeof configured === 'string' && configured.trim() !== '') {
      return configured.trim().replace(/\/+$/, '')
    }
    const hostHeader = typeof req?.headers?.host === 'string' ? req.headers.host.trim() : ''
    if (hostHeader) {
      try {
        const parsed = new URL(`http://${hostHeader}`)
        if (LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
          return parsed.origin
        }
      } catch { /* ignore invalid Host */ }
    }
    return null
  }

  const requireBaseUrl = (req, res) => {
    const base = resolveBaseUrl(req)
    if (!base) {
      sendJson(res, 503, { error: 'server_error', error_description: 'publicBaseUrl is not configured.' })
      return null
    }
    return base
  }

  const checkHourlyLimit = (map, ip, limit, ts) => {
    if (limit <= 0) return true
    let list = map.get(ip) ?? []
    list = list.filter(t => ts - t < HOUR_MS)
    if (list.length >= limit) {
      map.set(ip, list)
      return false
    }
    list.push(ts)
    map.set(ip, list)
    return true
  }

  const checkPasscodeLocked = (ip, ts) => {
    const entry = passcodeFailures.get(ip)
    if (!entry) return 0
    if (entry.lockedUntil > ts) return Math.ceil((entry.lockedUntil - ts) / 1000)
    entry.timestamps = entry.timestamps.filter(t => ts - t < passcodeLockoutMs)
    if (entry.timestamps.length === 0) passcodeFailures.delete(ip)
    return 0
  }

  const recordPasscodeFailure = (ip, ts) => {
    let entry = passcodeFailures.get(ip)
    if (!entry) {
      entry = { timestamps: [], lockedUntil: 0 }
      passcodeFailures.set(ip, entry)
    }
    entry.timestamps = entry.timestamps.filter(t => ts - t < passcodeLockoutMs)
    entry.timestamps.push(ts)
    if (entry.timestamps.length >= passcodeFailureLimit) {
      entry.lockedUntil = ts + passcodeLockoutMs
    }
  }

  const checkKeyLocked = (map, key, lockoutMs, ts) => {
    const entry = map.get(key)
    if (!entry) return 0
    if (entry.lockedUntil > ts) return Math.ceil((entry.lockedUntil - ts) / 1000)
    entry.timestamps = entry.timestamps.filter(t => ts - t < lockoutMs)
    if (entry.timestamps.length === 0) map.delete(key)
    return 0
  }

  const recordKeyFailure = (map, key, limit, lockoutMs, ts) => {
    let entry = map.get(key)
    if (!entry) {
      entry = { timestamps: [], lockedUntil: 0 }
      map.set(key, entry)
    }
    entry.timestamps = entry.timestamps.filter(t => ts - t < lockoutMs)
    entry.timestamps.push(ts)
    if (entry.timestamps.length >= limit) {
      entry.lockedUntil = ts + lockoutMs
    }
  }

  const issueTokenRecord = ({ label }) => {
    const { raw, tokenHash, tokenPrefix } = generateToken()
    return {
      id: `tok_${randomUUID().slice(0, 8)}`,
      label,
      raw,
      tokenHash,
      tokenPrefix,
    }
  }

  const evaluateMemberPin = ({ applicantName, rawPin, ip, ts }) => {
    const rawStr = rawPin === undefined || rawPin === null ? '' : String(rawPin).trim()
    if (!rawStr) return { outcome: 'queue', pendingPin: null }
    let cleanPin
    try {
      cleanPin = validateMemberPin(rawStr)
    } catch {
      return { outcome: 'invalid_format', message: '个人短口令需为 4–32 位非空白可见字符。' }
    }
    const ipKey = `ip:${ip}`
    const found = store.findUserForPinLookup(applicantName)
    if (found && found.user.hasPin) {
      const userKey = `user:${found.user.id}`
      const retryAfter = Math.max(
        checkKeyLocked(pinFailures, ipKey, pinLockoutMs, ts),
        checkKeyLocked(pinFailures, userKey, pinLockoutMs, ts),
      )
      if (retryAfter > 0) return { outcome: 'locked', retryAfter }
      if (!verifyMemberPin(cleanPin, found.pinSalt, found.pinHash)) {
        recordKeyFailure(pinFailures, ipKey, pinFailureLimit, pinLockoutMs, ts)
        recordKeyFailure(pinFailures, userKey, pinFailureLimit, pinLockoutMs, ts)
        return {
          outcome: 'wrong_pin',
          message: '个人短口令（PIN）不正确；若忘记口令请留空该项提交由中台管理员重新审批。',
        }
      }
      pinFailures.delete(ipKey)
      pinFailures.delete(userKey)
      const botIds = store.listGrantedBotIds(found.user.id)
      if (botIds.length > 0) return { outcome: 'auto_approve', user: found.user, botIds }
      return { outcome: 'queue', pendingPin: null }
    }
    const ipRetry = checkKeyLocked(pinFailures, ipKey, pinLockoutMs, ts)
    if (ipRetry > 0) return { outcome: 'locked', retryAfter: ipRetry }
    return { outcome: 'queue', pendingPin: hashMemberPin(cleanPin) }
  }

  const isAllowedResource = (rawResource, base) => {
    if (rawResource === undefined || rawResource === null || rawResource === '') return true
    if (typeof rawResource !== 'string') return false
    const cleaned = rawResource.trim().replace(/\/+$/, '')
    return cleaned === base || cleaned === `${base}/mcp`
  }

  const wwwAuthenticateHeader = (req) => {
    const base = resolveBaseUrl(req)
    if (!base) return 'Bearer realm="dk-bots"'
    return `Bearer realm="dk-bots", resource_metadata="${base}/.well-known/oauth-protected-resource"`
  }

  const protectedResourceMetadata = async (req, res) => {
    const base = requireBaseUrl(req, res)
    if (!base) return 503
    return sendJson(res, 200, {
      resource: `${base}/mcp`,
      authorization_servers: [base],
      bearer_methods_supported: ['header'],
      scopes_supported: ['mcp:tools'],
    })
  }

  const authorizationServerMetadata = async (req, res) => {
    const base = requireBaseUrl(req, res)
    if (!base) return 503
    return sendJson(res, 200, {
      issuer: base,
      authorization_endpoint: `${base}/oauth/authorize`,
      token_endpoint: `${base}/oauth/token`,
      registration_endpoint: `${base}/oauth/register`,
      device_authorization_endpoint: `${base}/oauth/device`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      scopes_supported: ['mcp:tools'],
    })
  }

  const registerClient = async (req, res) => {
    const ts = now()
    const ip = clientIpOf(req, { trustedProxy })
    if (!checkHourlyLimit(registerBuckets, ip, registerLimitPerHour, ts)) {
      return sendJson(res, 429, { error: 'too_many_requests', error_description: 'Client registration rate limit exceeded.' }, { 'retry-after': '3600' })
    }
    let body
    try {
      body = await parseJsonOrForm(req)
    } catch (err) {
      return sendJson(res, err?.status ?? 400, { error: 'invalid_client_metadata', error_description: err?.message ?? 'Invalid request body.' })
    }
    if (!body || !Array.isArray(body.redirect_uris) || body.redirect_uris.length === 0 || body.redirect_uris.length > 10) {
      return sendJson(res, 400, { error: 'invalid_redirect_uri', error_description: 'redirect_uris must be an array of 1 to 10 valid URIs.' })
    }
    const redirectUris = []
    for (const raw of body.redirect_uris) {
      if (!isValidRedirectUri(raw)) {
        return sendJson(res, 400, { error: 'invalid_redirect_uri', error_description: 'One or more redirect_uris are invalid or disallowed.' })
      }
      const trimmed = raw.trim()
      if (!redirectUris.includes(trimmed)) redirectUris.push(trimmed)
    }
    const clientName = typeof body.client_name === 'string' && body.client_name.trim() !== ''
      ? body.client_name.replace(/[\u0000-\u001F\u007F]/g, '').trim().slice(0, 80)
      : 'MCP Client'
    const clientId = `dko_cli_${randomBytes(12).toString('hex')}`
    store.createOAuthClient({ clientId, clientName, redirectUris, clientIp: ip, nowMs: ts })
    return sendJson(res, 201, {
      client_id: clientId,
      client_name: clientName,
      redirect_uris: redirectUris,
      grant_types: ['authorization_code'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      client_id_issued_at: Math.floor(ts / 1000),
    })
  }

  const validateAuthParams = (params, base) => {
    const responseType = typeof params.response_type === 'string' ? params.response_type.trim() : ''
    if (responseType !== 'code') return { ok: false, error: 'Unsupported response_type (expected "code").' }
    const clientId = typeof params.client_id === 'string' ? params.client_id.trim() : ''
    const client = clientId ? store.getOAuthClient(clientId) : null
    if (!client) return { ok: false, error: 'Unknown client_id. Please reconnect from your MCP client.' }
    const redirectUri = typeof params.redirect_uri === 'string' ? params.redirect_uri.trim() : ''
    if (!matchesRegisteredRedirectUri(redirectUri, client.redirectUris)) {
      return { ok: false, error: 'Invalid or unregistered redirect_uri.' }
    }
    const codeChallengeMethod = typeof params.code_challenge_method === 'string' ? params.code_challenge_method.trim() : ''
    if (codeChallengeMethod !== 'S256') {
      return { ok: false, error: 'PKCE code_challenge_method=S256 is required.' }
    }
    const codeChallenge = typeof params.code_challenge === 'string' ? params.code_challenge.trim() : ''
    if (!PKCE_CHALLENGE_RE.test(codeChallenge)) {
      return { ok: false, error: 'Invalid PKCE code_challenge.' }
    }
    const resource = typeof params.resource === 'string' ? params.resource.trim() : ''
    if (!isAllowedResource(resource, base)) {
      return { ok: false, error: 'Invalid resource parameter for this MCP server.' }
    }
    const state = typeof params.state === 'string' ? params.state.slice(0, 512) : ''
    const scope = typeof params.scope === 'string' && params.scope.trim() !== ''
      ? params.scope.trim().slice(0, 128)
      : 'mcp:tools'
    return {
      ok: true,
      client,
      redirectUri,
      state,
      scope,
      resource: resource || null,
      codeChallenge,
      codeChallengeMethod: 'S256',
    }
  }

  const buildCsrfCookie = (csrfToken, base) => {
    const secure = base.startsWith('https://') ? '; Secure' : ''
    return `dko_csrf=${csrfToken}; HttpOnly; SameSite=Lax; Path=/oauth; Max-Age=900${secure}`
  }

  const authorizeGet = async (req, res, url) => {
    const base = resolveBaseUrl(req)
    if (!base) return sendHtml(res, 503, renderErrorPage('服务未配置', '管理员尚未配置公网 HTTPS 地址。'))
    const rawParams = Object.fromEntries(url.searchParams.entries())
    const check = validateAuthParams(rawParams, base)
    if (!check.ok) {
      return sendHtml(res, 400, renderErrorPage('无效的授权请求', check.error))
    }
    const csrfToken = randomBytes(16).toString('hex')
    const requirePasscode = Boolean(getAccessPasscode())
    return sendHtml(
      res,
      200,
      renderRequestForm({
        clientName: check.client.clientName,
        requirePasscode,
        csrfToken,
        hiddenParams: {
          response_type: 'code',
          client_id: check.client.clientId,
          redirect_uri: check.redirectUri,
          state: check.state,
          scope: check.scope,
          resource: check.resource ?? '',
          code_challenge: check.codeChallenge,
          code_challenge_method: 'S256',
        },
      }),
      { 'set-cookie': buildCsrfCookie(csrfToken, base) },
    )
  }

  const authorizePost = async (req, res) => {
    const base = resolveBaseUrl(req)
    if (!base) return sendHtml(res, 503, renderErrorPage('服务未配置', '管理员尚未配置公网 HTTPS 地址。'))
    const ts = now()
    const ip = clientIpOf(req, { trustedProxy })

    let form
    try {
      form = await parseJsonOrForm(req)
    } catch (err) {
      return sendHtml(res, err?.status ?? 400, renderErrorPage('请求无效', err?.message ?? '无法解析请求体。'))
    }
    if (!form) {
      return sendHtml(res, 400, renderErrorPage('请求无效', '无法解析表单数据。'))
    }

    const cookies = parseCookies(req.headers.cookie)
    const cookieCsrf = cookies.get('dko_csrf') ?? ''
    const formCsrf = typeof form.csrf_token === 'string' ? form.csrf_token : ''
    if (!cookieCsrf || !formCsrf || !sha256Equal(cookieCsrf, formCsrf)) {
      return sendHtml(res, 403, renderErrorPage('校验失败', '页面安全校验已过期，请从客户端重新发起连接。'))
    }

    const check = validateAuthParams(form, base)
    if (!check.ok) {
      return sendHtml(res, 400, renderErrorPage('无效的授权请求', check.error))
    }

    const applicantName = typeof form.applicant_name === 'string'
      ? form.applicant_name.replace(/[\u0000-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60)
      : ''
    const note = typeof form.note === 'string'
      ? form.note.replace(/[\u0000-\u001F\u007F]/g, ' ').trim().slice(0, 160)
      : ''
    const hiddenParams = {
      response_type: 'code',
      client_id: check.client.clientId,
      redirect_uri: check.redirectUri,
      state: check.state,
      scope: check.scope,
      resource: check.resource ?? '',
      code_challenge: check.codeChallenge,
      code_challenge_method: 'S256',
    }
    const configuredPasscode = getAccessPasscode()
    const requirePasscode = Boolean(configuredPasscode)

    if (!applicantName) {
      return sendHtml(
        res,
        400,
        renderRequestForm({
          clientName: check.client.clientName,
          requirePasscode,
          csrfToken: cookieCsrf,
          hiddenParams,
          applicantName,
          note,
          errorMsg: '请填写你的名称或昵称。',
        }),
      )
    }

    if (requirePasscode) {
      const retryAfter = checkPasscodeLocked(ip, ts)
      if (retryAfter > 0) {
        return sendHtml(
          res,
          429,
          renderErrorPage('尝试次数过多', '准入短口令错误次数过多，请稍后再试。'),
          { 'retry-after': String(retryAfter) },
        )
      }
      const submittedPasscode = typeof form.passcode === 'string' ? form.passcode.trim() : ''
      if (!submittedPasscode || !sha256Equal(submittedPasscode, configuredPasscode)) {
        recordPasscodeFailure(ip, ts)
        return sendHtml(
          res,
          403,
          renderRequestForm({
            clientName: check.client.clientName,
            requirePasscode,
            csrfToken: cookieCsrf,
            hiddenParams,
            applicantName,
            note,
            errorMsg: '准入短口令不正确，请向管理员核对后重试。',
          }),
        )
      }
      passcodeFailures.delete(ip)
    }

    const pinRes = evaluateMemberPin({ applicantName, rawPin: form.member_pin, ip, ts })
    if (pinRes.outcome === 'invalid_format') {
      return sendHtml(res, 400, renderRequestForm({
        clientName: check.client.clientName,
        requirePasscode,
        csrfToken: cookieCsrf,
        hiddenParams,
        applicantName,
        note,
        errorMsg: pinRes.message,
      }))
    }
    if (pinRes.outcome === 'locked') {
      return sendHtml(
        res,
        429,
        renderErrorPage('尝试次数过多', '个人短口令错误次数过多，请稍后再试。'),
        { 'retry-after': String(pinRes.retryAfter) },
      )
    }
    if (pinRes.outcome === 'wrong_pin') {
      return sendHtml(res, 403, renderRequestForm({
        clientName: check.client.clientName,
        requirePasscode,
        csrfToken: cookieCsrf,
        hiddenParams,
        applicantName,
        note,
        errorMsg: pinRes.message,
      }))
    }
    if (pinRes.outcome === 'auto_approve') {
      const requestId = `req_${randomBytes(12).toString('hex')}`
      const pollSecret = randomBytes(24).toString('hex')
      const rawCode = `dko_code_${randomBytes(24).toString('hex')}`
      store.touchOAuthClient(check.client.clientId, ts)
      store.createOAuthRequest({
        requestId,
        clientId: check.client.clientId,
        clientName: check.client.clientName,
        redirectUri: check.redirectUri,
        state: check.state || null,
        codeChallenge: check.codeChallenge,
        scope: check.scope,
        resource: check.resource,
        applicantName,
        note,
        clientIp: ip,
        pollSecretHash: hashToken(pollSecret),
        nowMs: ts,
        expiresAt: nextRequestExpiresAt(ts),
      })
      store.approveOAuthRequest({ requestId, userId: pinRes.user.id, botIds: pinRes.botIds, nowMs: ts })
      const issued = store.issueOAuthCode({
        requestId,
        pollSecretHash: hashToken(pollSecret),
        codeHash: hashToken(rawCode),
        codeExpiresAt: ts + codeTtlMs,
        nowMs: ts,
      })
      if (!issued.ok || issued.status !== 'approved') {
        return sendHtml(res, 500, renderErrorPage('授权失败', '无法签发授权码，请重试。'))
      }
      const redirectUrl = new URL(issued.redirectUri)
      redirectUrl.searchParams.set('code', rawCode)
      if (issued.state) redirectUrl.searchParams.set('state', issued.state)
      return sendHtml(res, 200, renderAutoApprovedPage({
        redirectUrl: redirectUrl.toString(),
        applicantName,
        clientName: check.client.clientName,
      }))
    }

    store.expireOAuthRequests(ts)
    if (store.countPendingOAuthRequests(ts) >= maxPendingRequests) {
      return sendHtml(
        res,
        429,
        renderErrorPage('待审队列已满', '当前待审批申请较多，请稍后再试。'),
        { 'retry-after': '60' },
      )
    }
    if (!checkHourlyLimit(requestBuckets, ip, requestLimitPerHour, ts)) {
      return sendHtml(
        res,
        429,
        renderErrorPage('申请过于频繁', '同一网络每小时申请次数已达上限，请稍后再试。'),
        { 'retry-after': '3600' },
      )
    }

    const requestId = `req_${randomBytes(12).toString('hex')}`
    const pollSecret = randomBytes(24).toString('hex')
    const expiresAt = nextRequestExpiresAt(ts)
    store.touchOAuthClient(check.client.clientId, ts)
    store.createOAuthRequest({
      requestId,
      clientId: check.client.clientId,
      clientName: check.client.clientName,
      redirectUri: check.redirectUri,
      state: check.state || null,
      codeChallenge: check.codeChallenge,
      pendingPinSalt: pinRes.pendingPin?.pinSalt ?? null,
      pendingPinHash: pinRes.pendingPin?.pinHash ?? null,
      scope: check.scope,
      resource: check.resource,
      applicantName,
      note,
      clientIp: ip,
      pollSecretHash: hashToken(pollSecret),
      nowMs: ts,
      expiresAt,
    })

    return sendHtml(res, 200, renderWaitingPage({
      requestId,
      pollSecret,
      applicantName,
      clientName: check.client.clientName,
      expiresAt,
      nowMs: ts,
    }))
  }

  const pollStatus = async (req, res) => {
    let body
    try {
      body = await parseJsonOrForm(req)
    } catch (err) {
      return sendJson(res, err?.status ?? 400, { error: 'invalid_request', error_description: err?.message ?? 'Invalid body.' })
    }
    const requestId = typeof body?.request_id === 'string' ? body.request_id.trim() : ''
    const pollSecret = typeof body?.poll_secret === 'string' ? body.poll_secret.trim() : ''
    if (!requestId || !pollSecret) {
      return sendJson(res, 400, { error: 'invalid_request', error_description: 'request_id and poll_secret are required.' })
    }
    const ts = now()
    const rawCode = `dko_code_${randomBytes(24).toString('hex')}`
    const result = store.issueOAuthCode({
      requestId,
      pollSecretHash: hashToken(pollSecret),
      codeHash: hashToken(rawCode),
      codeExpiresAt: ts + codeTtlMs,
      nowMs: ts,
    })
    if (!result.ok) {
      return sendJson(res, result.status ?? 401, { error: 'unauthorized', error_description: 'Invalid poll credentials.' })
    }
    if (result.status === 'approved') {
      const redirectUrl = new URL(result.redirectUri)
      redirectUrl.searchParams.set('code', rawCode)
      if (result.state) redirectUrl.searchParams.set('state', result.state)
      return sendJson(res, 200, { status: 'approved', redirect_url: redirectUrl.toString() })
    }
    return sendJson(res, 200, {
      status: result.status,
      ...(result.expiresIn !== undefined ? { expires_in: result.expiresIn } : {}),
      ...(result.reason ? { reason: result.reason } : {}),
    })
  }

  const tokenExchange = async (req, res) => {
    let body
    try {
      body = await parseJsonOrForm(req)
    } catch (err) {
      return sendJson(res, err?.status ?? 400, { error: 'invalid_request', error_description: err?.message ?? 'Invalid body.' })
    }
    if (!body) {
      return sendJson(res, 400, { error: 'invalid_request', error_description: 'Invalid token request body.' })
    }
    if (body.grant_type !== 'authorization_code') {
      return sendJson(res, 400, { error: 'unsupported_grant_type', error_description: 'Only grant_type=authorization_code is supported.' })
    }
    const code = typeof body.code === 'string' ? body.code.trim() : ''
    const clientId = typeof body.client_id === 'string' ? body.client_id.trim() : ''
    const redirectUri = typeof body.redirect_uri === 'string' ? body.redirect_uri.trim() : ''
    const codeVerifier = typeof body.code_verifier === 'string' ? body.code_verifier.trim() : ''
    if (!code || !clientId || !redirectUri || !codeVerifier) {
      return sendJson(res, 400, { error: 'invalid_request', error_description: 'code, client_id, redirect_uri, and code_verifier are required.' })
    }
    const result = store.exchangeOAuthCode({
      codeHash: hashToken(code),
      clientId,
      redirectUri,
      verifyPkceFn: challenge => verifyPkceS256(codeVerifier, challenge),
      nowMs: now(),
      issueTokenFn: issueTokenRecord,
    })
    if (!result.ok) {
      return sendJson(res, 400, { error: result.error ?? 'invalid_grant', error_description: result.message ?? 'Invalid authorization code.' })
    }
    return sendJson(res, 200, {
      access_token: result.accessToken,
      token_type: 'Bearer',
      scope: result.scope,
    })
  }

  const deviceAuthorize = async (req, res) => {
    if (!requireBaseUrl(req, res)) return 503
    const ts = now()
    const ip = clientIpOf(req, { trustedProxy })
    let body
    try {
      body = await parseJsonOrForm(req)
    } catch (err) {
      return sendJson(res, err?.status ?? 400, { status: 'error', error: 'invalid_request', error_description: err?.message ?? 'Invalid request body.' })
    }
    if (!body) {
      return sendJson(res, 400, { status: 'error', error: 'invalid_request', error_description: 'Invalid JSON request body.' })
    }
    const applicantName = typeof body.applicant_name === 'string'
      ? body.applicant_name.replace(/[\u0000-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60)
      : ''
    if (!applicantName) {
      return sendJson(res, 400, { status: 'error', error: 'invalid_request', error_description: 'applicant_name is required.' })
    }
    const clientName = typeof body.client_name === 'string' && body.client_name.trim() !== ''
      ? body.client_name.replace(/[\u0000-\u001F\u007F]/g, '').trim().slice(0, 80)
      : 'iOS Shortcut'
    const note = typeof body.note === 'string'
      ? body.note.replace(/[\u0000-\u001F\u007F]/g, ' ').trim().slice(0, 160)
      : ''
    const configuredPasscode = getAccessPasscode()
    if (configuredPasscode) {
      const retryAfter = checkPasscodeLocked(ip, ts)
      if (retryAfter > 0) {
        return sendJson(res, 429, { status: 'error', error: 'too_many_requests', error_description: '准入短口令错误次数过多，请稍后再试。' }, { 'retry-after': String(retryAfter) })
      }
      const submittedPasscode = typeof body.passcode === 'string' ? body.passcode.trim() : ''
      if (!submittedPasscode || !sha256Equal(submittedPasscode, configuredPasscode)) {
        recordPasscodeFailure(ip, ts)
        return sendJson(res, 403, { status: 'error', error: 'invalid_passcode', error_description: '准入短口令不正确，请向管理员核对后重试。' })
      }
      passcodeFailures.delete(ip)
    }

    const pinRes = evaluateMemberPin({ applicantName, rawPin: body.member_pin, ip, ts })
    if (pinRes.outcome === 'invalid_format') {
      return sendJson(res, 400, { status: 'error', error: 'invalid_pin', error_description: pinRes.message })
    }
    if (pinRes.outcome === 'locked') {
      return sendJson(res, 429, { status: 'error', error: 'too_many_requests', error_description: '个人短口令错误次数过多，请稍后再试。' }, { 'retry-after': String(pinRes.retryAfter) })
    }
    if (pinRes.outcome === 'wrong_pin') {
      return sendJson(res, 403, { status: 'error', error: 'invalid_pin', error_description: pinRes.message })
    }
    if (pinRes.outcome === 'auto_approve') {
      const requestId = `req_${randomBytes(12).toString('hex')}`
      const pollSecret = randomBytes(24).toString('hex')
      store.createOAuthRequest({
        requestId,
        flowType: 'device',
        clientName,
        applicantName,
        note,
        clientIp: ip,
        pollSecretHash: hashToken(pollSecret),
        nowMs: ts,
        expiresAt: nextRequestExpiresAt(ts),
      })
      store.approveOAuthRequest({ requestId, userId: pinRes.user.id, botIds: pinRes.botIds, nowMs: ts })
      const result = store.claimDeviceToken({
        requestId,
        pollSecretHash: hashToken(pollSecret),
        nowMs: ts,
        issueTokenFn: issueTokenRecord,
      })
      if (!result.ok || result.status !== 'approved') {
        return sendJson(res, 500, { status: 'error', error: 'server_error', error_description: 'Failed to issue device token.' })
      }
      return sendJson(res, 200, {
        status: 'approved',
        user_id: pinRes.user.id,
        token_type: 'Bearer',
        scope: result.scope,
        access_token: result.accessToken,
      })
    }

    store.expireOAuthRequests(ts)
    if (store.countPendingOAuthRequests(ts) >= maxPendingRequests) {
      return sendJson(res, 429, { status: 'error', error: 'too_many_requests', error_description: '当前待审批申请较多，请稍后再试。' }, { 'retry-after': '60' })
    }
    if (!checkHourlyLimit(requestBuckets, ip, requestLimitPerHour, ts)) {
      return sendJson(res, 429, { status: 'error', error: 'too_many_requests', error_description: '同一网络每小时申请次数已达上限，请稍后再试。' }, { 'retry-after': '3600' })
    }
    const requestId = `req_${randomBytes(12).toString('hex')}`
    const pollSecret = randomBytes(24).toString('hex')
    store.createOAuthRequest({
      requestId,
      flowType: 'device',
      clientName,
      pendingPinSalt: pinRes.pendingPin?.pinSalt ?? null,
      pendingPinHash: pinRes.pendingPin?.pinHash ?? null,
      applicantName,
      note,
      clientIp: ip,
      pollSecretHash: hashToken(pollSecret),
      nowMs: ts,
      expiresAt: nextRequestExpiresAt(ts),
    })
    return sendJson(res, 200, {
      status: 'pending',
      request_id: requestId,
      poll_secret: pollSecret,
      poll_interval_sec: 2,
      ...(hasRequestTtl ? { expires_in: Math.ceil(requestTtlMs / 1000) } : {}),
    })
  }

  const devicePoll = async (req, res) => {
    let body
    try {
      body = await parseJsonOrForm(req)
    } catch (err) {
      return sendJson(res, err?.status ?? 400, { status: 'error', error: 'invalid_request', error_description: err?.message ?? 'Invalid body.' })
    }
    const requestId = typeof body?.request_id === 'string' ? body.request_id.trim() : ''
    const pollSecret = typeof body?.poll_secret === 'string' ? body.poll_secret.trim() : ''
    if (!requestId || !pollSecret) {
      return sendJson(res, 400, { status: 'error', error: 'invalid_request', error_description: 'request_id and poll_secret are required.' })
    }
    const result = store.claimDeviceToken({
      requestId,
      pollSecretHash: hashToken(pollSecret),
      nowMs: now(),
      issueTokenFn: issueTokenRecord,
    })
    if (!result.ok) {
      return sendJson(res, result.status ?? 401, { status: 'error', error: 'unauthorized', error_description: 'Invalid poll credentials.' })
    }
    if (result.status === 'approved') {
      return sendJson(res, 200, {
        status: 'approved',
        user_id: result.userId,
        token_type: 'Bearer',
        scope: result.scope,
        access_token: result.accessToken,
      })
    }
    return sendJson(res, 200, {
      status: result.status,
      ...(result.expiresIn !== undefined ? { expires_in: result.expiresIn } : {}),
      ...(result.reason ? { reason: result.reason } : {}),
    })
  }

  return {
    wwwAuthenticateHeader,
    protectedResourceMetadata,
    authorizationServerMetadata,
    registerClient,
    authorizeGet,
    authorizePost,
    pollStatus,
    tokenExchange,
    deviceAuthorize,
    devicePoll,
  }
}
