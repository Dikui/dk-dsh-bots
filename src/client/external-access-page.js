// Settings -> External Access: manages members, one-time access tokens, per-Bot grants,
// Remote MCP connection templates, and active external threads via local edge-admin RPC.
import { createElement as h, Fragment, useCallback, useEffect, useRef, useState } from 'react'
import { isMainOf } from './sources.js'
import { CheckIcon, RefreshIcon } from './icons.js'
import { accessErrorText, gatewayReason, gatewayResult, gatewayWritable as canWriteGateway, unavailableReasonText } from './gateway-feedback.js'
import { language, t } from './i18n.js'
import {
  buildAgentSkillMarkdown,
  buildAiOnboardingPrompt,
  buildConnectInfo,
  normalizeConnectLang,
} from '../shared/external-connect.js'
import { Dialog } from './ui/dialog.js'
import { EmptyState, SelectMenu, SettingRow as SetRow, SettingSection as SetSection, StatusAlert, Switch } from './ui/controls.js'
import { ExternalThreadDialog } from './external-threads-viewer.js'

const CANCELLABLE_STATUSES = new Set([
  'queued',
  'running',
  'delegating',
  'waiting_approval',
  'needs_input',
  'paused_verification',
  'stopping',
])

const STATUS_LABELS = {
  queued: 'Queued',
  running: 'Running',
  delegating: 'Delegating',
  waiting_approval: 'Waiting approval',
  needs_input: 'Needs input',
  paused_verification: 'Paused for verification',
  stopping: 'Stopping',
  completed: 'Completed',
  failed: 'Failed',
  stopped: 'Stopped',
}

const unwrapList = (res, key) => (Array.isArray(res) ? res : (Array.isArray(res?.[key]) ? res[key] : []))

const extractPlaintextToken = (res) => {
  if (typeof res === 'string' && res.trim() !== '') return res.trim()
  const raw = res?.token ?? res?.plaintext ?? res?.plaintextToken ?? res?.secret ?? ''
  return typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : ''
}

const isUserEnabled = user => user?.enabled !== false && user?.enabled !== 0

const defaultUserIdForRequest = (entry, users) => {
  const needle = String(entry?.applicantName ?? '').trim().toLowerCase()
  if (!needle) return ''
  const enabled = (users ?? []).filter(isUserEnabled)
  const byId = enabled.find(u => String(u.id ?? '').trim().toLowerCase() === needle)
  if (byId) return byId.id
  const byName = enabled.find(u => String(u.name ?? '').trim().toLowerCase() === needle)
  return byName?.id ?? ''
}

/**
 * Validates the configured public HTTPS base URL for Remote MCP access.
 * Empty string clears the configured URL. Non-HTTPS, malformed URLs, credentials,
 * queries, and fragments are rejected.
 */
export function validatePublicBaseUrl(raw) {
  const text = String(raw ?? '').trim()
  if (text === '') return { ok: true, value: '' }
  let parsed
  try {
    parsed = new URL(text)
  } catch {
    return { ok: false, error: t('Enter a valid HTTPS URL (for example, https://bot.example.com).') }
  }
  if (parsed.protocol !== 'https:' || !parsed.hostname) {
    return { ok: false, error: t('Public base URL must use HTTPS.') }
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: t('Public base URL must not include credentials.') }
  }
  if (parsed.search || parsed.hash) {
    return { ok: false, error: t('Public base URL must not include query parameters or fragments.') }
  }
  const cleanPath = parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, '')
  return { ok: true, value: `${parsed.origin}${cleanPath}` }
}

const PASSCODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'

export function validateAccessPasscodeInput(raw) {
  const text = String(raw ?? '').trim()
  if (text === '') return { ok: true, value: '' }
  if (text.length < 4 || text.length > 32 || /[\u0000-\u001F\u007F]/.test(text)) {
    return { ok: false, error: t('Passcode must be 4 to 32 printable characters.') }
  }
  return { ok: true, value: text }
}

export function generateReadablePasscode(length = 6) {
  const bytes = new Uint8Array(length)
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes)
  } else {
    for (let i = 0; i < length; i += 1) bytes[i] = Math.floor(Math.random() * 256)
  }
  let out = ''
  for (let i = 0; i < length; i += 1) out += PASSCODE_ALPHABET[bytes[i] % PASSCODE_ALPHABET.length]
  return out
}

/**
 * Returns only non-Main Bots that explicitly enabled `externalAccess`.
 */
export function eligibleExternalBots(roster) {
  return (roster?.bots ?? []).filter(bot => bot && bot.externalAccess === true && !isMainOf(roster, bot.id))
}

export { unavailableReasonText }

/**
 * Normalizes Remote MCP client config templates from `edge-admin-connect-info` using
 * placeholder tokens only (never echoing a stored plaintext token).
 */
export function formatConnectTemplates(info, { lang } = {}) {
  if (!info || typeof info !== 'object') return []
  const templates = info.templates && typeof info.templates === 'object' ? info.templates : info
  const resolvedLang = normalizeConnectLang(lang ?? info.lang ?? language())
  const baseUrl = String(info.publicBaseUrl ?? info.url ?? '')
  const fallback = buildConnectInfo({ publicBaseUrl: baseUrl, userId: info.userId ?? null, lang: resolvedLang })
  const aiPrompt = templates.aiPrompt ?? templates.ai_prompt ?? fallback.templates.aiPrompt
  const aiSkill = templates.aiSkill ?? templates.ai_skill ?? fallback.templates.aiSkill
  const claudeCode = templates.claudeCode ?? templates.claude_code ?? fallback.templates.claudeCode
  const codex = templates.codex ?? fallback.templates.codex
  const dsh = templates.dsh ?? fallback.templates.dsh
  const mcpRemote = templates.mcpRemote ?? templates.mcp_remote ?? fallback.templates.mcpRemote
  return [
    {
      id: 'ai-prompt',
      label: t('AI onboarding prompt (recommended)'),
      hint: t('Send directly to any AI client for zero-token OAuth or /oauth/device onboarding (same-user clients with a personal PIN auto-approve).'),
      text: String(aiPrompt),
      tall: true,
    },
    {
      id: 'ai-skill',
      label: t('Agent Skill (SKILL.md)'),
      hint: t('Contains no credentials. Save to ~/.claude/skills/dk-bots/SKILL.md or ~/.codex/skills/dk-bots/SKILL.md for reuse across sessions.'),
      text: String(aiSkill),
      tall: true,
      downloadFilename: 'SKILL.md',
    },
    { id: 'claude-code', label: 'Claude Code', text: String(claudeCode) },
    { id: 'codex', label: 'OpenAI Codex', text: String(codex) },
    { id: 'dsh', label: 'DeepSeek Harness (dsh)', text: String(dsh) },
    { id: 'mcp-remote', label: 'npx mcp-remote', text: String(mcpRemote) },
  ]
}

async function copyText(text) {
  if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function') {
    await navigator.clipboard.writeText(text)
    return true
  }
  return false
}

function downloadBinaryBase64(filename, base64) {
  if (typeof document === 'undefined' || typeof Blob === 'undefined' || typeof URL?.createObjectURL !== 'function' || typeof atob !== 'function') {
    return false
  }
  const binary = atob(String(base64 ?? ''))
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
  const blob = new Blob([bytes], { type: 'application/octet-stream' })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  document.body?.appendChild?.(anchor)
  anchor.click?.()
  anchor.remove?.()
  URL.revokeObjectURL(url)
  return true
}

function downloadTextFile(filename, text) {
  if (typeof document === 'undefined' || typeof Blob === 'undefined' || typeof URL?.createObjectURL !== 'function') {
    return false
  }
  const blob = new Blob([text], { type: 'text/markdown;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  document.body?.appendChild?.(anchor)
  anchor.click?.()
  anchor.remove?.()
  URL.revokeObjectURL(url)
  return true
}

function CopyButton({ text, label = 'Copy', className = 'bt-soft bt-soft-sm' }) {
  const [copied, setCopied] = useState(false)
  const onCopy = () => {
    void copyText(text).then((ok) => {
      if (!ok) return
      setCopied(true)
      setTimeout(() => setCopied(false), 1800)
    }).catch(() => {})
  }
  return h('button', { type: 'button', className, onClick: onCopy },
    copied ? h(CheckIcon) : null,
    copied ? t('Copied') : t(label))
}

function DownloadButton({ filename, text, label = 'Download SKILL.md', className = 'bt-soft bt-soft-sm' }) {
  const [saved, setSaved] = useState(false)
  const onDownload = () => {
    try {
      if (!downloadTextFile(filename, text)) return
      setSaved(true)
      setTimeout(() => setSaved(false), 1800)
    } catch { /* ignore download errors */ }
  }
  return h('button', { type: 'button', className, onClick: onDownload },
    saved ? h(CheckIcon) : null,
    saved ? t('Downloaded') : t(label))
}

function OneTimeTokenModal({ tokenInfo, publicBaseUrl, lang, onClose }) {
  if (!tokenInfo || !tokenInfo.plaintext) return null
  const hasConfiguredUrl = Boolean(String(publicBaseUrl ?? '').trim())
  const effectiveBaseUrl = hasConfiguredUrl ? publicBaseUrl : 'https://bot.example.com'
  const onboardingPrompt = buildAiOnboardingPrompt({
    publicBaseUrl: effectiveBaseUrl,
    bearer: tokenInfo.plaintext,
    lang,
  })
  const skillMarkdown = buildAgentSkillMarkdown({
    publicBaseUrl: effectiveBaseUrl,
    lang,
  })
  return h(Dialog, {
    variant: 'modal',
    ariaModal: true,
    closeOnBackdrop: false,
    label: t('New access token'),
    className: 'bt-ea-modal',
    onClose,
  },
  h('div', { className: 'bt-ea-modal-body', 'data-token-modal': '' },
    h('h3', { className: 'bt-ea-modal-title' }, t('Access token created')),
    h('p', { className: 'bt-ea-modal-warn', role: 'alert' },
      t('This token is shown only once and will never be displayed again. Copy and save it now.')),
    tokenInfo.label
      ? h('p', { className: 'bt-set-hint' }, `${tokenInfo.userId} · ${tokenInfo.label}`)
      : h('p', { className: 'bt-set-hint' }, tokenInfo.userId),
    h('div', { className: 'bt-ea-token-box' },
      h('code', { className: 'bt-ea-token-val', 'data-token-plaintext': '' }, tokenInfo.plaintext),
      h(CopyButton, { text: tokenInfo.plaintext, label: 'Copy token' })),
    h('div', { className: 'bt-ea-handoff-box', 'data-token-handoff': '' },
      h('span', { className: 'bt-bs-label' }, t('Ready to hand off to an AI client')),
      h('span', { className: 'bt-set-hint' },
        t('The copied prompt includes this one-time token. Send it over a private channel; SKILL.md contains no credentials.')),
      !hasConfiguredUrl
        ? h('span', { className: 'bt-set-hint bt-danger' },
            t('Public HTTPS URL is not set yet; using https://bot.example.com as a placeholder.'))
        : null,
      h('div', { className: 'bt-ea-handoff-actions' },
        h(CopyButton, { text: onboardingPrompt, label: 'Copy AI setup prompt', className: 'bt-send bt-soft-sm' }),
        h(DownloadButton, { filename: 'SKILL.md', text: skillMarkdown, label: 'Download SKILL.md' }))),
    h('div', { className: 'bt-ea-modal-foot' },
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: onClose }, t('Done')))))
}

export function ExternalAccessPage({ roster, actions, run }) {
  const hostReadOnly = Boolean(roster?.readOnly)
  const [status, setStatus] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  const [publicBaseUrl, setPublicBaseUrl] = useState('')
  const [urlError, setUrlError] = useState('')
  const [savingUrl, setSavingUrl] = useState(false)

  const [accessPasscode, setAccessPasscode] = useState('')
  const [passcodeError, setPasscodeError] = useState('')
  const [savingPasscode, setSavingPasscode] = useState(false)

  const [accessRequests, setAccessRequests] = useState([])
  const [requestBots, setRequestBots] = useState({})
  const [requestUsers, setRequestUsers] = useState({})
  const [requestBusy, setRequestBusy] = useState('')

  const [users, setUsers] = useState([])
  const [selectedUserId, setSelectedUserId] = useState('')
  const [userForm, setUserForm] = useState({ id: '', name: '', rateLimitPerMin: '30', dailyQuota: '200', maxConcurrentRuns: '4', editing: false })
  const [savingUser, setSavingUser] = useState(false)

  const [tokens, setTokens] = useState([])
  const [tokenLabel, setTokenLabel] = useState('')
  const [creatingToken, setCreatingToken] = useState(false)
  const [createdToken, setCreatedToken] = useState(null)

  const [grants, setGrants] = useState([])
  const [grantBusy, setGrantBusy] = useState('')

  const [connectInfo, setConnectInfo] = useState(null)
  const [loadingConnect, setLoadingConnect] = useState(false)
  const [buildingShortcut, setBuildingShortcut] = useState(false)

  const [threads, setThreads] = useState([])
  const [cancellingRun, setCancellingRun] = useState('')
  const [viewingThread, setViewingThread] = useState(null)

  const uiLang = normalizeConnectLang(language())
  const eligibleBots = eligibleExternalBots(roster)
  const effectiveUrlCheck = validatePublicBaseUrl(publicBaseUrl)
  const effectivePublicUrl = effectiveUrlCheck.ok ? effectiveUrlCheck.value : ''
  const available = status?.available === true
  const leaseAccess = status?.writeLease?.access ?? status?.lease?.access ?? (status?.writable === false ? 'read-only' : (available ? 'locked' : 'unavailable'))
  const gatewayWritable = canWriteGateway(status)
  const writeDisabled = hostReadOnly || loading || !gatewayWritable
  const generation = useRef(0)

  const reportFailure = useCallback((failure) => {
    setNotice('')
    const reason = gatewayReason(failure)
    if (!reason) {
      setError(accessErrorText(failure))
      return
    }
    setError('')
    // Invalidate any older refresh that already observed a writable gateway.
    const current = ++generation.current
    setLoading(false)
    setStatus({ available: false, writable: false, reason })
    // Refresh only status. A failed write must not reset drafts or clear lists.
    // Re-enable writes only after a full refresh reloads authoritative data.
    if (reason === 'HTTP_401' || reason === 'HTTP_403') return
    void Promise.resolve().then(() => actions.edgeAdminStatus()).then(next => {
      if (current !== generation.current || !next || canWriteGateway(next)) return
      setStatus(prev => prev?.reason === reason ? { ...next, writable: false, reason: next.reason || reason } : prev)
    }).catch(() => {})
  }, [actions])

  const loadData = useCallback(async () => {
    const current = ++generation.current
    if (typeof actions?.edgeAdminStatus !== 'function') {
      setStatus({ available: false, reason: 'no-controller' })
      setLoading(false)
      return
    }
    setLoading(true)
    setNotice('')
    setError('')
    try {
      const nextStatus = await actions.edgeAdminStatus()
      if (current !== generation.current) return
      if (!nextStatus || nextStatus.available === false) {
        setStatus({ available: false, reason: nextStatus?.reason ?? 'unavailable', writable: false })
        return
      }

      const [usersRes, tokensRes, grantsRes, threadsRes, requestsRes] = await Promise.all([
        gatewayResult(actions.edgeAdminUsersList?.() ?? []),
        gatewayResult(actions.edgeAdminTokensList?.() ?? []),
        gatewayResult(actions.edgeAdminGrantsList?.() ?? []),
        gatewayResult(actions.edgeAdminThreadsList?.() ?? []),
        gatewayResult(actions.edgeAdminAccessRequestsList?.() ?? []),
      ])
      if (current !== generation.current) return
      setPublicBaseUrl(String(nextStatus.publicBaseUrl ?? nextStatus.config?.publicBaseUrl ?? ''))
      setAccessPasscode(String(nextStatus.accessPasscode ?? nextStatus.config?.accessPasscode ?? ''))
      setStatus({ available: true, ...nextStatus })
      const nextUsers = unwrapList(usersRes, 'users')
      setUsers(nextUsers)
      setSelectedUserId(prev => (prev && nextUsers.some(u => u.id === prev) ? prev : (nextUsers[0]?.id ?? '')))
      setTokens(unwrapList(tokensRes, 'tokens'))
      setGrants(unwrapList(grantsRes, 'grants'))
      setThreads(unwrapList(threadsRes, 'threads'))
      setAccessRequests(unwrapList(requestsRes, 'requests'))
    } catch (failure) {
      if (current !== generation.current) return
      setStatus({ available: false, reason: gatewayReason(failure) || accessErrorText(failure), writable: false })
    } finally {
      if (current === generation.current) setLoading(false)
    }
  }, [actions])

  useEffect(() => {
    void loadData()
  }, [loadData])

  useEffect(() => {
    if (loading || !available || typeof actions?.edgeAdminAccessRequestsList !== 'function') return undefined
    const current = generation.current
    const timer = setInterval(() => {
      void gatewayResult(actions.edgeAdminAccessRequestsList())
        .then(res => { if (current === generation.current) setAccessRequests(unwrapList(res, 'requests')) })
        .catch(error => { if (current === generation.current) reportFailure(error) })
    }, 5000)
    return () => clearInterval(timer)
  }, [loading, available, actions, reportFailure])

  const loadConnectInfo = useCallback(async (userId) => {
    if (!available || !userId || typeof actions?.edgeAdminConnectInfo !== 'function') {
      setConnectInfo(null)
      return
    }
    setLoadingConnect(true)
    try {
      const urlCheck = validatePublicBaseUrl(publicBaseUrl)
      const info = await gatewayResult(actions.edgeAdminConnectInfo({
        userId,
        lang: uiLang,
        ...(urlCheck.ok && urlCheck.value ? { publicBaseUrl: urlCheck.value } : {}),
      }))
      setConnectInfo(info ?? null)
    } catch (failure) {
      reportFailure(failure)
      setConnectInfo(null)
    } finally {
      setLoadingConnect(false)
    }
  }, [available, actions, publicBaseUrl, uiLang, reportFailure])

  useEffect(() => {
    if (available && selectedUserId) void loadConnectInfo(selectedUserId)
    else setConnectInfo(null)
  }, [available, selectedUserId, uiLang])

  const savePublicUrl = async () => {
    if (writeDisabled || savingUrl) return
    const check = validatePublicBaseUrl(publicBaseUrl)
    if (!check.ok) {
      setUrlError(check.error)
      return
    }
    setUrlError('')
    setError('')
    setNotice('')
    setSavingUrl(true)
    try {
      await gatewayResult(actions.edgeAdminConfigUpdate({ publicBaseUrl: check.value }))
      setPublicBaseUrl(check.value)
      setNotice(t('Public URL saved.'))
      if (selectedUserId) void loadConnectInfo(selectedUserId)
    } catch (failure) {
      reportFailure(failure)
    } finally {
      setSavingUrl(false)
    }
  }

  const savePasscode = async (nextRaw) => {
    if (writeDisabled || savingPasscode) return
    const check = validateAccessPasscodeInput(nextRaw)
    if (!check.ok) {
      setPasscodeError(check.error)
      return
    }
    setPasscodeError('')
    setError('')
    setNotice('')
    setSavingPasscode(true)
    try {
      await gatewayResult(actions.edgeAdminConfigUpdate({ accessPasscode: check.value || null }))
      setAccessPasscode(check.value)
      setNotice(check.value ? t('Access passcode saved.') : t('Access passcode cleared.'))
    } catch (failure) {
      reportFailure(failure)
    } finally {
      setSavingPasscode(false)
    }
  }

  const requestBotIdsOf = (requestId) => {
    if (Object.prototype.hasOwnProperty.call(requestBots, requestId)) return requestBots[requestId]
    return eligibleBots.map(bot => bot.id)
  }

  const toggleRequestBot = (requestId, botId, checked) => {
    setRequestBots((prev) => {
      const base = Object.prototype.hasOwnProperty.call(prev, requestId)
        ? prev[requestId]
        : eligibleBots.map(bot => bot.id)
      const next = checked
        ? [...new Set([...base, botId])]
        : base.filter(id => id !== botId)
      return { ...prev, [requestId]: next }
    })
  }

  const approveAccessRequest = async (reqEntry) => {
    const requestId = reqEntry?.requestId ?? reqEntry?.request_id ?? ''
    if (writeDisabled || !requestId || requestBusy || typeof actions?.edgeAdminAccessRequestApprove !== 'function') return
    const botIds = requestBotIdsOf(requestId)
    if (botIds.length === 0) {
      setError(t('Select at least one external Bot to grant.'))
      return
    }
    setError('')
    setNotice('')
    setRequestBusy(requestId)
    try {
      const pickedUserId = Object.prototype.hasOwnProperty.call(requestUsers, requestId)
        ? requestUsers[requestId]
        : defaultUserIdForRequest(reqEntry, users)
      await gatewayResult(actions.edgeAdminAccessRequestApprove({
        requestId,
        botIds,
        ...(pickedUserId ? { userId: pickedUserId } : {}),
      }))
      const [requestsRes, usersRes, grantsRes] = await Promise.all([
        gatewayResult(actions.edgeAdminAccessRequestsList?.() ?? []),
        gatewayResult(actions.edgeAdminUsersList?.() ?? []),
        gatewayResult(actions.edgeAdminGrantsList?.() ?? []),
      ])
      setAccessRequests(unwrapList(requestsRes, 'requests'))
      setUsers(unwrapList(usersRes, 'users'))
      setGrants(unwrapList(grantsRes, 'grants'))
      setNotice(t('Access request approved.'))
    } catch (failure) {
      reportFailure(failure)
    } finally {
      setRequestBusy('')
    }
  }

  const downloadShortcut = async () => {
    if (!available || buildingShortcut || typeof actions?.edgeAdminConnectInfo !== 'function') return
    setBuildingShortcut(true)
    setError('')
    try {
      const urlCheck = validatePublicBaseUrl(publicBaseUrl)
      const res = await gatewayResult(actions.edgeAdminConnectInfo({
        ...(selectedUserId ? { userId: selectedUserId } : {}),
        lang: uiLang,
        ...(urlCheck.ok && urlCheck.value ? { publicBaseUrl: urlCheck.value } : {}),
        buildShortcut: true,
      }))
      const shortcut = res?.shortcut
      if (!shortcut?.base64) throw new Error(t('Gateway did not return a shortcut file.'))
      downloadBinaryBase64(shortcut.filename || '导入DKBot.shortcut', shortcut.base64)
    } catch (failure) {
      reportFailure(failure)
    } finally {
      setBuildingShortcut(false)
    }
  }

  const denyAccessRequest = async (reqEntry) => {
    const requestId = reqEntry?.requestId ?? reqEntry?.request_id ?? ''
    if (writeDisabled || !requestId || requestBusy || typeof actions?.edgeAdminAccessRequestDeny !== 'function') return
    setError('')
    setNotice('')
    setRequestBusy(requestId)
    try {
      await gatewayResult(actions.edgeAdminAccessRequestDeny({ requestId }))
      const requestsRes = await gatewayResult(actions.edgeAdminAccessRequestsList?.())
      setAccessRequests(unwrapList(requestsRes, 'requests'))
      setNotice(t('Access request denied.'))
    } catch (failure) {
      reportFailure(failure)
    } finally {
      setRequestBusy('')
    }
  }

  const saveMember = async () => {
    if (writeDisabled || savingUser) return
    const cleanId = userForm.id.trim()
    const cleanName = userForm.name.trim()
    if (!cleanId || !cleanName) {
      setError(t('Enter both member ID and display name.'))
      return
    }
    setError('')
    setNotice('')
    setSavingUser(true)
    const parseQuota = (raw, fallback) => {
      const trimmed = String(raw ?? '').trim()
      if (trimmed === '') return fallback
      const n = Number.parseInt(trimmed, 10)
      return Number.isFinite(n) && n >= 0 ? n : fallback
    }
    try {
      await gatewayResult(actions.edgeAdminUserSave({
        id: cleanId,
        name: cleanName,
        rateLimitPerMin: parseQuota(userForm.rateLimitPerMin, 30),
        dailyQuota: parseQuota(userForm.dailyQuota, 200),
        maxConcurrentRuns: parseQuota(userForm.maxConcurrentRuns, 4),
      }))
      setUserForm({ id: '', name: '', rateLimitPerMin: '30', dailyQuota: '200', maxConcurrentRuns: '4', editing: false })
      setSelectedUserId(cleanId)
      const usersRes = await gatewayResult(actions.edgeAdminUsersList?.())
      setUsers(unwrapList(usersRes, 'users'))
      setNotice(t('Member saved.'))
    } catch (failure) {
      reportFailure(failure)
    } finally {
      setSavingUser(false)
    }
  }

  const toggleMember = async (user, enabled) => {
    if (writeDisabled) return
    setError('')
    try {
      await gatewayResult(actions.edgeAdminUserToggle({ id: user.id, enabled }))
      setUsers(prev => prev.map(entry => (entry.id === user.id ? { ...entry, enabled } : entry)))
    } catch (failure) {
      reportFailure(failure)
    }
  }

  const createToken = async () => {
    if (writeDisabled || !selectedUserId || creatingToken) return
    setError('')
    setCreatingToken(true)
    try {
      const cleanLabel = tokenLabel.trim()
      const res = await gatewayResult(actions.edgeAdminTokenCreate({
        userId: selectedUserId,
        ...(cleanLabel ? { label: cleanLabel } : {}),
      }))
      const plaintext = extractPlaintextToken(res)
      if (!plaintext) throw new Error(t('Gateway did not return a new token.'))
      setCreatedToken({ userId: selectedUserId, label: cleanLabel, plaintext })
      setTokenLabel('')
      const tokensRes = await gatewayResult(actions.edgeAdminTokensList?.())
      setTokens(unwrapList(tokensRes, 'tokens'))
    } catch (failure) {
      reportFailure(failure)
    } finally {
      setCreatingToken(false)
    }
  }

  const revokeToken = async (tokenId) => {
    if (writeDisabled || !tokenId) return
    setError('')
    try {
      await gatewayResult(actions.edgeAdminTokenRevoke({ tokenId }))
      const tokensRes = await gatewayResult(actions.edgeAdminTokensList?.())
      setTokens(unwrapList(tokensRes, 'tokens'))
    } catch (failure) {
      reportFailure(failure)
    }
  }

  const isGranted = (userId, botId) => grants.some(
    entry => (entry?.userId ?? entry?.user_id) === userId && (entry?.botId ?? entry?.bot_id) === botId,
  )

  const toggleGrant = async (userId, botId, nextGranted) => {
    if (writeDisabled || !userId || !botId || grantBusy) return
    const key = `${userId}:${botId}`
    setGrantBusy(key)
    setError('')
    try {
      await gatewayResult(actions.edgeAdminGrantSet({ userId, botId, granted: nextGranted }))
      const grantsRes = await gatewayResult(actions.edgeAdminGrantsList?.())
      setGrants(unwrapList(grantsRes, 'grants'))
    } catch (failure) {
      reportFailure(failure)
    } finally {
      setGrantBusy('')
    }
  }

  const cancelRun = async (runId, rootWorkId) => {
    if (writeDisabled || !runId || cancellingRun) return
    setCancellingRun(runId)
    setError('')
    try {
      await gatewayResult(actions.edgeAdminRunCancel({ runId, rootWorkId }))
      const threadsRes = await gatewayResult(actions.edgeAdminThreadsList?.())
      setThreads(unwrapList(threadsRes, 'threads'))
    } catch (failure) {
      reportFailure(failure)
    } finally {
      setCancellingRun('')
    }
  }

  const visibleTokens = selectedUserId
    ? tokens.filter(token => (token?.userId ?? token?.user_id) === selectedUserId)
    : tokens
  const pendingRequests = accessRequests.filter(entry => entry?.status === 'pending')
  const templates = connectInfo ? formatConnectTemplates(connectInfo, { lang: uiLang }) : []

  const refreshBtn = h('button', {
    type: 'button',
    className: 'bt-soft bt-soft-sm bt-with-icon',
    disabled: loading,
    onClick: () => void loadData(),
  }, h(RefreshIcon), t('Refresh'))

  return h('div', { className: 'bt-ea-page' },
    h(StatusAlert, { error, notice }),
    !loading && (!available || !gatewayWritable)
      ? h('div', { className: 'bt-ea-banner', role: 'status', 'data-external-unavailable': '' },
          h('span', { className: 'bt-ea-banner-title' },
            available ? t('External access gateway is read-only') : t('External access gateway unavailable')),
          h('span', { className: 'bt-set-hint' }, unavailableReasonText(status?.reason ?? leaseAccess)))
      : null,
    h(SetSection, { title: t('Gateway & Public URL'), action: refreshBtn },
      h(SetRow, { label: t('Status') },
        h('span', { className: 'bt-ea-status' },
          h('span', { className: 'bt-tag', 'data-tone': gatewayWritable ? 'ok' : 'warn' },
            loading ? t('Loading…') : gatewayWritable ? t('Ready') : available ? t('Read-only') : t('Unavailable')),
          status?.port ? h('span', { className: 'bt-set-hint' }, `127.0.0.1:${status.port}`) : null,
          h('span', { className: 'bt-set-hint' }, t('Lease: {state}', { state: String(leaseAccess) })))),
      h(SetRow, { label: t('Public HTTPS URL'), hint: t('Used to generate copyable Remote MCP client configs (for example, https://bot.example.com).'), stack: true },
        h('div', { className: 'bt-ea-inline-form' },
          h('input', {
            type: 'url',
            className: 'bt-input',
            value: publicBaseUrl,
            disabled: writeDisabled || savingUrl,
            placeholder: 'https://bot.example.com',
            'aria-label': t('Public HTTPS URL'),
            onChange: (event) => { setPublicBaseUrl(event.target.value); if (urlError) setUrlError('') },
          }),
          h('button', {
            type: 'button',
            className: 'bt-send bt-soft-sm',
            disabled: writeDisabled || savingUrl,
            onClick: () => void savePublicUrl(),
          }, savingUrl ? t('Saving…') : t('Save'))),
        urlError ? h('span', { className: 'bt-set-hint bt-danger', role: 'alert', 'data-url-error': '' }, urlError) : null,
        effectivePublicUrl
          ? h('div', { className: 'bt-ea-mcp-row' },
              h('code', { className: 'bt-ea-mono bt-set-hint' }, `${effectivePublicUrl}/mcp`),
              h(CopyButton, { text: `${effectivePublicUrl}/mcp`, label: 'Copy MCP URL' }))
          : null),
      h(SetRow, {
        label: t('Access passcode (optional)'),
        hint: t('If set, customers enter this short passcode when requesting access via OAuth. Leave blank to accept requests directly for your approval.'),
        stack: true,
      },
      h('div', { className: 'bt-ea-inline-form', 'data-access-passcode': '' },
        h('input', {
          type: 'text',
          className: 'bt-input bt-ea-mono',
          value: accessPasscode,
          maxLength: 32,
          disabled: writeDisabled || savingPasscode,
          placeholder: t('Optional 4–32 chars (leave blank to disable)'),
          'aria-label': t('Access passcode'),
          onChange: (event) => { setAccessPasscode(event.target.value); if (passcodeError) setPasscodeError('') },
        }),
        h('button', {
          type: 'button',
          className: 'bt-soft bt-soft-sm',
          disabled: writeDisabled || savingPasscode,
          onClick: () => { setAccessPasscode(generateReadablePasscode(6)); setPasscodeError('') },
        }, t('Generate')),
        h('button', {
          type: 'button',
          className: 'bt-send bt-soft-sm',
          disabled: writeDisabled || savingPasscode,
          onClick: () => void savePasscode(accessPasscode),
        }, savingPasscode ? t('Saving…') : t('Save')),
        accessPasscode
          ? h('button', {
              type: 'button',
              className: 'bt-soft bt-soft-sm',
              disabled: writeDisabled || savingPasscode,
              onClick: () => void savePasscode(''),
            }, t('Clear'))
          : null),
      passcodeError ? h('span', { className: 'bt-set-hint bt-danger', role: 'alert', 'data-passcode-error': '' }, passcodeError) : null)),

    available
      ? h(Fragment, null,
          h(SetSection, { title: t('Pending access requests · {count}', { count: pendingRequests.length }) },
            h('div', { 'data-access-requests': '' },
              pendingRequests.length === 0
                ? h(EmptyState, null, t('No pending access requests. Share only the MCP URL and approve visitors here.'))
                : pendingRequests.map((entry) => {
                    const reqId = entry.requestId ?? entry.request_id ?? ''
                    const selectedBotIds = requestBotIdsOf(reqId)
                    const pickedUserId = Object.prototype.hasOwnProperty.call(requestUsers, reqId)
                      ? requestUsers[reqId]
                      : defaultUserIdForRequest(entry, users)
                    const busy = requestBusy === reqId
                    const metaParts = [
                      entry.clientName || t('MCP Client'),
                      entry.clientIp || '',
                      entry.hasPendingPin ? t('PIN included') : '',
                    ].filter(Boolean)
                    return h('div', { key: reqId, className: 'bt-set-row bt-bs-row bt-bs-stack bt-ea-req-row', 'data-access-request': reqId },
                      h('div', { className: 'bt-ea-tpl-head' },
                        h('span', { className: 'bt-set-copy' },
                          h('span', { className: 'bt-bs-label' }, entry.applicantName || reqId),
                          h('span', { className: 'bt-set-hint' }, metaParts.join(' · '))),
                        h('span', { className: 'bt-tag', 'data-tone': 'warn' }, t('Pending'))),
                      entry.note ? h('span', { className: 'bt-set-hint' }, entry.note) : null,
                      eligibleBots.length === 0
                        ? h('span', { className: 'bt-set-hint bt-danger' }, t('Enable external access on at least one non-Main Bot before approving.'))
                        : h('div', { className: 'bt-ea-checks' },
                            eligibleBots.map(bot => h('label', { key: bot.id, className: 'bt-ea-check' },
                              h('input', {
                                type: 'checkbox',
                                checked: selectedBotIds.includes(bot.id),
                                disabled: writeDisabled || busy,
                                onChange: event => toggleRequestBot(reqId, bot.id, event.target.checked),
                              }),
                              h('span', null, bot.name)))),
                      h('div', { className: 'bt-ea-req-actions' },
                        h(SelectMenu, {
                          className: 'bt-sel',
                          'aria-label': t('Assign member'),
                          value: pickedUserId,
                          disabled: writeDisabled || busy,
                          options: [
                            { value: '', label: t('Create new member') },
                            ...users.filter(isUserEnabled).map(u => ({ value: u.id, label: `${u.name || u.id} (${u.id})` })),
                          ],
                          onChange: val => setRequestUsers(prev => ({ ...prev, [reqId]: val })),
                        }),
                        h('div', { className: 'bt-ea-row-actions' },
                          h('button', {
                            type: 'button',
                            className: 'bt-send bt-soft-sm',
                            disabled: writeDisabled || busy || eligibleBots.length === 0 || selectedBotIds.length === 0,
                            onClick: () => void approveAccessRequest(entry),
                          }, busy ? t('Approving…') : t('Approve')),
                          h('button', {
                            type: 'button',
                            className: 'bt-soft bt-soft-sm bt-danger',
                            disabled: writeDisabled || busy,
                            onClick: () => void denyAccessRequest(entry),
                          }, t('Deny')))))
                  }))),

          h(SetSection, { title: t('Members · {count}', { count: users.length }) },
            h('div', { className: 'bt-set-row bt-bs-row bt-bs-stack' },
              h('div', { className: 'bt-ea-user-form' },
                h('input', {
                  className: 'bt-input',
                  placeholder: t('Member ID (e.g. alice)'),
                  'aria-label': t('Member ID'),
                  value: userForm.id,
                  disabled: writeDisabled || userForm.editing || savingUser,
                  onChange: event => setUserForm(prev => ({ ...prev, id: event.target.value })),
                }),
                h('input', {
                  className: 'bt-input',
                  placeholder: t('Display name'),
                  'aria-label': t('Display name'),
                  value: userForm.name,
                  disabled: writeDisabled || savingUser,
                  onChange: event => setUserForm(prev => ({ ...prev, name: event.target.value })),
                }),
                h('input', {
                  type: 'number',
                  min: 0,
                  className: 'bt-input bt-ea-num',
                  placeholder: t('Rate/min'),
                  'aria-label': t('Rate limit per minute'),
                  value: userForm.rateLimitPerMin,
                  disabled: writeDisabled || savingUser,
                  onChange: event => setUserForm(prev => ({ ...prev, rateLimitPerMin: event.target.value })),
                }),
                h('input', {
                  type: 'number',
                  min: 0,
                  className: 'bt-input bt-ea-num',
                  placeholder: t('Daily quota'),
                  'aria-label': t('Daily quota'),
                  value: userForm.dailyQuota,
                  disabled: writeDisabled || savingUser,
                  onChange: event => setUserForm(prev => ({ ...prev, dailyQuota: event.target.value })),
                }),
                h('input', {
                  type: 'number',
                  min: 0,
                  className: 'bt-input bt-ea-num',
                  placeholder: t('Concurrent'),
                  'aria-label': t('Max concurrent runs'),
                  value: userForm.maxConcurrentRuns,
                  disabled: writeDisabled || savingUser,
                  onChange: event => setUserForm(prev => ({ ...prev, maxConcurrentRuns: event.target.value })),
                }),
                h('button', {
                  type: 'button',
                  className: 'bt-send bt-soft-sm',
                  disabled: writeDisabled || savingUser,
                  onClick: () => void saveMember(),
                }, userForm.editing ? t('Update member') : t('Add member')),
                userForm.editing
                  ? h('button', {
                      type: 'button',
                      className: 'bt-soft bt-soft-sm',
                      onClick: () => setUserForm({ id: '', name: '', rateLimitPerMin: '30', dailyQuota: '200', maxConcurrentRuns: '4', editing: false }),
                    }, t('Cancel'))
                  : null)),
            users.length === 0
              ? h(EmptyState, null, t('No external members yet.'))
              : users.map((user) => {
                  const enabled = isUserEnabled(user)
                  const selected = user.id === selectedUserId
                  const rate = user.rateLimitPerMin ?? user.rate_limit_per_min ?? 30
                  const daily = user.dailyQuota ?? user.daily_quota ?? 200
                  const conc = user.maxConcurrentRuns ?? user.max_concurrent_runs ?? 4
                  return h('div', {
                    key: user.id,
                    className: 'bt-set-row bt-bs-row bt-ea-member-row',
                    'data-selected': selected || undefined,
                  },
                  h('button', {
                    type: 'button',
                    className: 'bt-ea-member-pick',
                    onClick: () => setSelectedUserId(user.id),
                  },
                  h('span', { className: 'bt-bs-label' }, user.name || user.id),
                  h('span', { className: 'bt-set-hint' }, `${user.id} · ${rate}/min · ${daily}/day · max ${conc}${user.hasPin ? ` · ${t('PIN set')}` : ''}`)),
                  h('div', { className: 'bt-ea-row-actions' },
                    h('button', {
                      type: 'button',
                      className: 'bt-soft bt-soft-sm',
                      disabled: writeDisabled,
                      onClick: () => setUserForm({
                        id: user.id,
                        name: user.name ?? '',
                        rateLimitPerMin: String(rate),
                        dailyQuota: String(daily),
                        maxConcurrentRuns: String(conc),
                        editing: true,
                      }),
                    }, t('Edit')),
                    h(Switch, {
                      on: enabled,
                      label: t('Enable {name}', { name: user.name || user.id }),
                      disabled: writeDisabled,
                      onChange: next => void toggleMember(user, next),
                    })))
                })),

          h(SetSection, { title: t('Access tokens') },
            h(SetRow, { label: t('Member'), hint: t('Tokens are shown only once at creation. Existing plaintext tokens cannot be retrieved.') },
              h(SelectMenu, {
                className: 'bt-sel',
                'aria-label': t('Select member for tokens'),
                value: selectedUserId,
                placeholder: t('No members'),
                disabled: users.length === 0,
                options: users.map(user => ({ value: user.id, label: `${user.name || user.id} (${user.id})` })),
                onChange: nextValue => setSelectedUserId(nextValue),
              })),
            selectedUserId
              ? h('div', { className: 'bt-set-row bt-bs-row' },
                  h('div', { className: 'bt-ea-inline-form' },
                    h('input', {
                      className: 'bt-input',
                      placeholder: t('Token label (e.g. laptop)'),
                      'aria-label': t('Token label'),
                      value: tokenLabel,
                      disabled: writeDisabled || creatingToken,
                      onChange: event => setTokenLabel(event.target.value),
                    }),
                    h('button', {
                      type: 'button',
                      className: 'bt-send bt-soft-sm',
                      disabled: writeDisabled || creatingToken || !selectedUserId,
                      onClick: () => void createToken(),
                    }, creatingToken ? t('Creating…') : t('Create token'))))
              : null,
            visibleTokens.length === 0
              ? h(EmptyState, null, t('No tokens for this member.'))
              : visibleTokens.map((token) => {
                  const prefix = token.tokenPrefix ?? token.token_prefix ?? token.prefix ?? token.id
                  const revokedAt = token.revokedAt ?? token.revoked_at ?? null
                  const lastUsedAt = token.lastUsedAt ?? token.last_used_at ?? null
                  return h('div', { key: token.id, className: 'bt-set-row bt-bs-row' },
                    h('span', { className: 'bt-set-copy' },
                      h('span', { className: 'bt-bs-label bt-ea-mono' }, `${prefix}…`),
                      h('span', { className: 'bt-set-hint' }, [
                        token.label || t('Unnamed token'),
                        lastUsedAt ? t('Last used') : t('Never used'),
                      ].join(' · '))),
                    revokedAt
                      ? h('span', { className: 'bt-tag' }, t('Revoked'))
                      : h('button', {
                          type: 'button',
                          className: 'bt-soft bt-soft-sm bt-danger',
                          disabled: writeDisabled,
                          onClick: () => void revokeToken(token.id),
                        }, t('Revoke')))
                })),

          h(SetSection, { title: t('Bot grants') },
            !selectedUserId
              ? h(EmptyState, null, t('Select or create a member first.'))
              : eligibleBots.length === 0
                ? h('div', { className: 'bt-set-row bt-bs-row' },
                    h('span', { className: 'bt-set-copy' },
                      h('span', { className: 'bt-set-hint' }, t('No non-Main Bots have external access enabled yet.'))),
                    typeof actions?.openSettings === 'function'
                      ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => actions.openSettings('bots') }, t('Open Bots'))
                      : null)
                : eligibleBots.map((bot) => {
                    const granted = isGranted(selectedUserId, bot.id)
                    const busyKey = `${selectedUserId}:${bot.id}`
                    return h('label', { key: bot.id, className: 'bt-set-row bt-bs-row bt-ea-grant-row', 'data-grant-bot': bot.id },
                      h('span', { className: 'bt-set-copy' },
                        h('span', { className: 'bt-bs-label' }, bot.name),
                        bot.role ? h('span', { className: 'bt-set-hint' }, bot.role) : null),
                      h('input', {
                        type: 'checkbox',
                        checked: granted,
                        disabled: writeDisabled || grantBusy === busyKey,
                        'aria-label': t('Grant {bot} to {user}', { bot: bot.name, user: selectedUserId }),
                        onChange: event => void toggleGrant(selectedUserId, bot.id, event.target.checked),
                      }))
                  })),

          h(SetSection, {
            title: t('Connect templates'),
            action: h('div', { className: 'bt-ea-row-actions' },
              h('button', {
                type: 'button',
                className: 'bt-soft bt-soft-sm',
                'data-download-shortcut': '',
                disabled: buildingShortcut || connectInfo?.canSignShortcut === false,
                onClick: () => void downloadShortcut(),
              }, buildingShortcut ? t('Building…') : t('Download iOS Shortcut')),
              h('button', {
                type: 'button',
                className: 'bt-soft bt-soft-sm',
                disabled: !selectedUserId || loadingConnect,
                onClick: () => void loadConnectInfo(selectedUserId),
              }, loadingConnect ? t('Loading…') : t('Reload'))),
          },
          !selectedUserId
            ? h(EmptyState, null, t('Select a member to view Remote MCP config templates.'))
            : templates.length === 0
              ? h(EmptyState, null, loadingConnect ? t('Loading…') : t('No templates available yet.'))
              : templates.map(tpl => h('div', { key: tpl.id, className: 'bt-set-row bt-bs-row bt-bs-stack', 'data-connect-template': tpl.id },
                  h('div', { className: 'bt-ea-tpl-head' },
                    h('span', { className: 'bt-bs-label' }, tpl.label),
                    h('div', { className: 'bt-ea-row-actions' },
                      tpl.downloadFilename
                        ? h(DownloadButton, { filename: tpl.downloadFilename, text: tpl.text, label: 'Download SKILL.md' })
                        : null,
                      h(CopyButton, { text: tpl.text, label: 'Copy' }))),
                  tpl.hint ? h('span', { className: 'bt-set-hint' }, tpl.hint) : null,
                  h('pre', { className: tpl.tall ? 'bt-ea-code bt-ea-code-tall' : 'bt-ea-code' }, h('code', null, tpl.text))))),

          h(SetSection, { title: t('Active external threads · {count}', { count: threads.length }) },
            threads.length === 0
              ? h(EmptyState, null, t('No active external threads.'))
              : threads.map((entry) => {
                  const runInfo = entry?.activeRun && typeof entry.activeRun === 'object' ? entry.activeRun : entry
                  const statusKey = String(runInfo?.status ?? '').trim()
                  const runId = runInfo?.runId ?? runInfo?.run_id ?? ''
                  const rootWorkId = runInfo?.rootWorkId ?? runInfo?.root_work_id ?? ''
                  const threadId = entry.threadId ?? entry.thread_id ?? ''
                  const botId = entry.botId ?? entry.bot_id ?? ''
                  const threadLabel = entry.threadKey ?? entry.thread_key ?? threadId
                  const botName = roster?.byId?.[botId]?.name ?? entry.botName ?? botId
                  const userName = entry.userName ?? entry.userId ?? entry.user_id ?? ''
                  const cancellable = Boolean(runId) && CANCELLABLE_STATUSES.has(statusKey)
                  const canView = Boolean(threadId) && typeof actions?.readExternalThreadMessages === 'function'
                  return h('div', { key: runId || threadId || `${entry.userId}:${botId}:${threadLabel}`, className: 'bt-set-row bt-bs-row' },
                    h('span', { className: 'bt-set-copy' },
                      h('span', { className: 'bt-bs-label' }, [botName, threadLabel].filter(Boolean).join(' · ')),
                      h('span', { className: 'bt-set-hint' }, [userName, runId ? `run: ${runId}` : ''].filter(Boolean).join(' · '))),
                    h('div', { className: 'bt-ea-row-actions' },
                      statusKey
                        ? h('span', {
                            className: 'bt-tag',
                            'data-tone': statusKey === 'waiting_approval' || statusKey === 'needs_input' || statusKey === 'paused_verification' ? 'warn' : undefined,
                          }, t(STATUS_LABELS[statusKey] ?? statusKey))
                        : null,
                      canView
                        ? h('button', {
                            type: 'button',
                            className: 'bt-soft bt-soft-sm',
                            'data-view-thread': threadId,
                            onClick: () => setViewingThread({
                              threadId,
                              botId,
                              botName,
                              callerId: entry.userId ?? entry.user_id ?? '',
                              userName,
                              threadKey: threadLabel,
                              activeRun: runInfo,
                            }),
                          }, t('View chat'))
                        : null,
                      cancellable
                        ? h('button', {
                            type: 'button',
                            className: 'bt-soft bt-soft-sm bt-danger',
                            disabled: writeDisabled || cancellingRun === runId,
                            onClick: () => void cancelRun(runId, rootWorkId),
                          }, cancellingRun === runId ? t('Cancelling…') : t('Cancel'))
                        : null))
                })))
      : null,

    h(OneTimeTokenModal, {
      tokenInfo: createdToken,
      publicBaseUrl: effectivePublicUrl,
      lang: uiLang,
      onClose: () => setCreatedToken(null),
    }),
    viewingThread
      ? h(ExternalThreadDialog, {
          thread: viewingThread,
          botName: viewingThread.botName,
          actions,
          onClose: () => setViewingThread(null),
        })
      : null)
}

export const EXTERNAL_ACCESS_CSS = `
.bt-ea-page{display:flex;flex-direction:column;gap:22px}
.bt-ea-banner{display:flex;flex-direction:column;gap:4px;padding:12px 14px;border-radius:12px;border:.5px solid color-mix(in srgb,var(--bt-star) 40%,transparent);background:color-mix(in srgb,var(--bt-star) 10%,transparent)}
.bt-ea-banner-title{font-size:13px;line-height:18px;font-weight:600;color:var(--bt-warn)}
.bt-ea-status{display:inline-flex;align-items:center;gap:8px;flex-wrap:wrap}
.bt-ea-inline-form{display:flex;align-items:center;gap:8px;width:100%}
.bt-ea-inline-form>.bt-input{flex:1 1 auto;min-width:0}
.bt-ea-user-form{display:flex;flex-wrap:wrap;align-items:center;gap:8px;width:100%}
.bt-ea-user-form>.bt-input{flex:1 1 140px;min-width:0}
.bt-ea-user-form>.bt-ea-num{flex:0 1 92px}
.bt-ea-member-row[data-selected]{background:color-mix(in srgb,var(--bt-accent) 8%,transparent)}
.bt-ea-member-pick{display:flex;flex-direction:column;align-items:flex-start;gap:2px;flex:1 1 auto;min-width:0;padding:0;border:0;background:none;color:inherit;text-align:left;cursor:pointer;font:inherit}
.bt-ea-row-actions{display:inline-flex;align-items:center;gap:8px;flex:none}
.bt-ea-mono{font-family:var(--bt-mono)}
.bt-ea-grant-row{cursor:pointer}
.bt-ea-grant-row input{accent-color:var(--bt-accent)}
.bt-ea-tpl-head{display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%}
.bt-ea-code{margin:0;padding:10px 12px;border-radius:8px;background:var(--bt-hover);border:.5px solid var(--bt-line);font-family:var(--bt-mono);font-size:11.5px;line-height:17px;overflow-x:auto;white-space:pre-wrap;overflow-wrap:anywhere}
.bt-ea-code-tall{max-height:240px;overflow-y:auto}
.bt-ea-handoff-box{display:flex;flex-direction:column;gap:8px;padding:10px 12px;border-radius:8px;background:color-mix(in srgb,var(--bt-accent) 7%,transparent);border:.5px solid var(--bt-line-2)}
.bt-ea-handoff-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.bt-ea-modal-body{display:flex;flex-direction:column;gap:12px;padding:18px 20px}
.bt-ea-modal-title{margin:0;font-size:16px;line-height:22px;font-weight:600}
.bt-ea-modal-warn{margin:0;padding:8px 10px;border-radius:8px;background:color-mix(in srgb,var(--bt-star) 12%,transparent);color:var(--bt-warn);font-size:12.5px;line-height:18px}
.bt-ea-token-box{display:flex;align-items:center;gap:8px;padding:10px 12px;border-radius:8px;background:var(--bt-hover);border:.5px solid var(--bt-line-2)}
.bt-ea-token-val{flex:1 1 auto;min-width:0;font-family:var(--bt-mono);font-size:12px;overflow-wrap:anywhere;user-select:all}
.bt-ea-modal-foot{display:flex;justify-content:flex-end}
.bt-ea-mcp-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:4px}
.bt-ea-req-row{gap:8px}
.bt-ea-req-actions{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;width:100%}
`
