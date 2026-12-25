// Dream-triggered learning proposals. After Auto-Dream consolidates a Bot's own
// memory and emits sanitized `proposalHints`, this module asks the Bot's review
// model to synthesize either a skill create/update proposal or a targeted AGENTS.md
// edit proposal. Proposals wait in `<home>/dream-learning.json` and the Inbox until
// the user explicitly approves or declines them. Nothing is written to skills or
// AGENTS.md without approval, and declined ideas are remembered so they do not recur.
import { createHash, randomUUID } from 'node:crypto'
import { copyFileSync, existsSync, readFileSync } from 'node:fs'
import { mkdir, open, readFile, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { replaceFile, writeFileFlushed } from './files.js'
import { looksLikeKey, looksSecret } from './memory-entries.js'
import { splitRef } from './text.js'
import { INTERNAL_LEARNED_SKILL_SEAL, canBotEditCapability, validateCapabilityName } from './capabilities.js'
import { BUILTIN_CAPABILITIES } from './catalog-skills.js'
import { resolveSessionOwnership } from './bot-identity.js'
import { isExternalWork } from './sharing-policy.js'
import { fenceQuotedText } from '../shared/quoted-text-fence.js'

export const LEARNING_LIMITS = Object.freeze({
  learnedMax: 5,
  pendingPerBotMax: 3,
  teamMemoryPendingMax: 2,
  descriptionMax: 300,
  contentMax: 8_000,
  whyMax: 300,
  declinedMax: 20,
  settledArchiveMax: 50,
  agentsFileMax: 16_000,
  agentsEditMax: 400,
  agentsEditsMax: 3,
  skillAgentsContextMax: 4_000,
  skillMemoryContextMax: 3_000,
  skillEvidenceContextMax: 2_400,
  teamMemoryDescriptionMax: 110,
})

const WORKER_SESSION_PREFIX = 'session-dk-worker-'
const isWorkerSession = sessionId =>
  typeof sessionId === 'string' && sessionId.startsWith(WORKER_SESSION_PREFIX)
const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const textOf = value => (typeof value === 'string' ? value : '')
const clip = (text, max) => (text.length > max ? `${text.slice(0, max)} […]` : text)
const squash = text => String(text ?? '').replace(/\s+/g, ' ').trim().toLowerCase()
const lineBlock = value => value.split(/\r?\n/)
const occurrences = (lines, block) => {
  const found = []
  for (let at = 0; at <= lines.length - block.length; at += 1) {
    if (block.every((line, index) => lines[at + index] === line)) found.push(at)
  }
  return found
}

// Keep keys scanned everywhere (including code fences); scan password/ID phrasing
// only outside code so technical docs mentioning `password == input` stay allowed.
const stripCode = text => text.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`\n]*`/g, ' ')
const holdsSecret = (text) => {
  const value = String(text ?? '')
  if (value === '') return false
  return looksLikeKey(value) || looksSecret(stripCode(value))
}

export const hashOf = text => createHash('sha256').update(String(text ?? '')).digest('hex').slice(0, 16)

// Parse one JSON object from a model reply, preferring the full answer before a fenced fallback.
export function parseJson(text) {
  const raw = String(text ?? '').trim()
  const fenced = /^```(?:json)?\s*([\s\S]*?)```\s*$/.exec(raw)?.[1]
  for (const candidate of [raw, fenced]) {
    if (candidate === undefined) continue
    const start = candidate.indexOf('{')
    const end = candidate.lastIndexOf('}')
    if (start === -1 || end < start) continue
    try {
      const value = JSON.parse(candidate.slice(start, end + 1))
      if (isPlainObject(value)) return value
    } catch { /* try fallback */ }
  }
  return undefined
}

export function applyEdits(current, edits) {
  let text = current ?? ''
  let newline = text.includes('\r\n') ? '\r\n' : '\n'
  let trailing = text.endsWith('\n')
  let lines = text === '' ? [] : text.split(/\r?\n/)
  if (trailing) lines.pop()
  for (const edit of edits) {
    if (!edit || !['add', 'replace', 'remove'].includes(edit.op)) throw new Error('unknown edit operation')
    if (edit.op === 'add') {
      const added = lineBlock(textOf(edit.text))
      const after = textOf(edit.after)
      if (current === undefined && after !== '') throw new Error('a new AGENTS.md can only add at the end')
      if (!text) {
        lines = added
        trailing = true
      } else if (!after) {
        lines.push(...added)
        trailing = true
      } else {
        const positions = occurrences(lines, [after])
        if (positions.length !== 1) throw new Error('the add anchor must occur once as a whole line')
        const at = positions[0]
        lines.splice(at + 1, 0, ...added)
      }
    } else {
      const old = lineBlock(textOf(edit.old))
      if (current === undefined) throw new Error('a new AGENTS.md can only add lines')
      const positions = occurrences(lines, old)
      if (positions.length !== 1) throw new Error('the old text must occur once as whole lines')
      const at = positions[0]
      const replacement = edit.op === 'replace' ? lineBlock(textOf(edit.text)) : []
      lines.splice(at, old.length, ...replacement)
    }
    text = lines.join(newline) + (trailing && lines.length > 0 ? newline : '')
    newline = text.includes('\r\n') ? '\r\n' : '\n'
    trailing = text.endsWith('\n')
    lines = text === '' ? [] : text.split(/\r?\n/)
    if (trailing) lines.pop()
  }
  return text
}

function editSignature(edits) {
  return JSON.stringify((Array.isArray(edits) ? edits : []).map(edit => ({
    op: edit?.op ?? '',
    old: squash(edit?.old),
    text: squash(edit?.text),
  })))
}

const TEAM_MEMORY_FILE_RE = /^(?:user|feedback)_[a-z0-9][a-z0-9_-]{0,60}\.md$/

function topicTokens(text) {
  const raw = String(text ?? '').toLowerCase()
  const tokens = new Set()
  for (const match of raw.matchAll(/[a-z0-9]{3,}/g)) {
    tokens.add(match[0])
  }
  for (const match of raw.matchAll(/\p{Script=Han}{2,}/gu)) {
    const chars = [...match[0]]
    for (let i = 0; i < chars.length - 1; i += 1) {
      tokens.add(chars[i] + chars[i + 1])
    }
  }
  return tokens
}

function memoryTopicSlug(memory) {
  return String(memory?.file ?? '')
    .toLowerCase()
    .replace(/^(?:user|feedback|project|reference)_/, '')
    .replace(/\.md$/, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

function resolveSkillEvidence(ownRecords, hint, secretCheck = holdsSecret) {
  const list = Array.isArray(ownRecords) ? ownRecords : []
  const hasExplicitFiles = Array.isArray(hint?.evidenceFiles)
  const wantedFiles = hasExplicitFiles
    ? new Set(hint.evidenceFiles.map(f => String(f ?? '').trim().toLowerCase()).filter(Boolean))
    : new Set()
  let matched = wantedFiles.size > 0
    ? list.filter(record => record && wantedFiles.has(String(record.file ?? '').toLowerCase()))
    : []
  if (!hasExplicitFiles) {
    const hintTokens = topicTokens(hint?.topic)
    if (hintTokens.size > 0) {
      matched = list.filter((record) => {
        if (!record || !['feedback', 'project', 'user'].includes(record.type)) return false
        const recordTokens = topicTokens(`${record.file ?? ''} ${record.name ?? ''} ${record.description ?? ''} ${record.content ?? ''}`)
        for (const tok of hintTokens) {
          if (recordTokens.has(tok)) return true
        }
        return false
      })
    }
  }
  const safeMatched = matched.filter(record => !secretCheck(`${record.file ?? ''}\n${record.workspace ?? ''}\n${record.name ?? ''}\n${record.description ?? ''}\n${record.content ?? ''}`))
  const sources = [...new Set(safeMatched.flatMap(record => (Array.isArray(record.sources) ? record.sources : [])).filter(s => typeof s === 'string' && s.trim() !== ''))]
  return { records: safeMatched, sources }
}

const CONFLICT_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'before', 'after', 'into', 'about',
  'when', 'while', 'where', 'always', 'never', 'must', 'should', 'could', 'would', 'will',
  'dont', 'doesnt', 'didnt', 'wont', 'wouldnt', 'shouldnt', 'mustnt', 'isnt', 'arent',
  'cannot', 'cant', 'avoid', 'skip', 'stop', 'disable', 'forbid', 'forbidden',
  'disallow', 'prohibit', 'without', 'not', 'only', 'also', 'very', 'every', 'each', 'all',
  'any', 'use', 'using', 'keep', 'make', 'let', 'run', 'our', 'your', 'their', 'are', 'was',
  'were', 'has', 'have', 'had', 'can', 'user', 'bot', 'rule', 'rules', 'preference', 'style',
  'policy', 'general', 'follow', 'following', 'followed', 'follows',
  'to', 'in', 'on', 'at', 'by', 'of', 'or', 'as', 'is', 'it', 'be', 'do', 'if', 'up',
  'so', 'we', 'he', 'me', 'my', 'us', 'an', 'am', 'ok', 'no', 'go',
  '不要', '不能', '不可', '不得', '不应', '不应该', '不该', '不必', '不准', '不许', '不宜',
  '不建议', '不推荐', '禁止', '切勿', '严禁', '绝不', '别再', '别用', '无需', '不用', '避免',
  '请勿', '切忌', '无须', '毋须',
  'omit', 'omitted', 'omitting', 'bypass', 'bypassed', 'bypassing',
  'suppress', 'suppressed', 'suppressing', 'drop', 'dropped', 'dropping',
  'ignore', 'ignored', 'ignoring', 'disabled', 'disabling', 'skipped', 'skipping',
  'stopped', 'stopping', 'halt', 'halted', 'halting', 'cease', 'ceased', 'ceasing',
  'block', 'blocked', 'blocking', 'ban', 'banned', 'banning', 'prevent', 'prevented', 'preventing',
  'enable', 'enabled',
  '跳过', '禁用', '关闭', '省略', '忽略', '取消', '绕过', '启用', '开启',
  '停止', '阻止', '阻断', '封禁', '废除',
  '从不', '总是', '必须', '应该', '应当', '始终', '务必', '确保',
  '强制', '保持', '坚持', '用户', '规则', '偏好', '风格', '政策', '策略',
  '规范', '使用', '每次',
])

function normalizePolarityText(text) {
  return String(text ?? '')
    .normalize('NFKC')
    .replace(/[\u2018\u2019\u02bc\u2032\u0060\u00b4]/g, '\'')
    .replace(/[\u201c\u201d]/g, '"')
    .toLowerCase()
}

const NEG_MODIFIER_RE = /(?:\b(?:never|don't|do\s+not|doesn't|does\s+not|didn't|did\s+not|won't|will\s+not|wouldn't|would\s+not|shouldn't|should\s+not|mustn't|must\s+not|cannot|can't|isn't|aren't|avoid|forbid|forbidden|disallow|disallowed|prohibit|prohibited|refuse|refrain|without|not|no)\b|(?:不要|不能|不可|不得|不应|不应该|不该|不必|不准|不许|不宜|不建议|不推荐|请勿|切忌|无须|毋须|禁止|切勿|切莫|严禁|绝不|从不|别再|别用|无需|不用|避免|拒绝|勿(?=[\u4e00-\u9fff])|别(?=[\u4e00-\u9fff])|不(?:运行|跑|测试|做|用|写|改|删|发|共享|提交|推送|发布|开启|启用|禁用|跳过|关闭|忽略|省略|执行|调用|记录|保存|输出|允许)))/i
const PRIVATIVE_VERB_RE = /(?:\b(?:disable|disabled|disabling|skip|skipped|skipping|omit|omitted|omitting|bypass|bypassed|bypassing|suppress|suppressed|suppressing|drop|dropped|dropping|ignore|ignored|ignoring|stop|stopped|stopping|halt|halted|halting|cease|ceased|ceasing|block|blocked|blocking|ban|banned|banning|prevent|prevented|preventing)\b|(?:禁用|关闭|跳过|省略|忽略|取消|绕过|停止|阻止|阻断|封禁|废除))/i
const NEUTRAL_HEADING_RE = /(?:\b(?:policy|policies|rule|rules|guideline|guidelines|standard|standards|preference|preferences|habit|habits|style|styles|note|notes|summary|config|configuration|setting|settings|convention|conventions|checklist|workflow|process|overview|context|topic)\s*$|(?:策略|规范|规则|偏好|习惯|风格|说明|配置|设置|流程|清单|注意事项|总结|摘要|原则|约定)\s*$)/i
const MODAL_DIRECTIVE_RE = /(?:\b(?:always|must|should|require|required|mandatory|ensure|enforce|enable|enabled)\b|(?:总是|必须|应该|应当|务必|一定|始终|强制|确保|启用|开启|坚持|保持))/i
const CLAUSE_SPLIT_RE = /(?:\.(?=\s|$)|!(?!=)|[?;,。！？；，\n])+|\b(?:and|but|while|whereas|although|though|yet)\b|(?:并且|而且|但是|不过|同时|以及)/i

function stemConflictToken(token) {
  let out = token.toLowerCase()
  if (/^[a-z]+$/.test(out)) {
    if (out.length > 4 && out.endsWith('ies')) out = `${out.slice(0, -3)}y`
    else if (out.length >= 6 && out.endsWith('ing')) out = out.slice(0, -3).replace(/([bcdfghjklmnpqrstvwxyz])\1$/, '$1')
    else if (out.length >= 5 && out.endsWith('ed')) out = out.slice(0, -2).replace(/([bcdfghjklmnpqrstvwxyz])\1$/, '$1')
    else if (out.length > 4 && out.endsWith('es')) out = out.slice(0, -1)
    else if (out.length >= 4 && out.endsWith('s') && !/(?:ss|us|is|as|os)$/.test(out)) out = out.slice(0, -1)
    if (out.length >= 5 && out.endsWith('e') && !out.endsWith('ee')) out = out.slice(0, -1)
  }
  return out
}

function conflictStems(text) {
  const raw = normalizePolarityText(text)
    .replace(/\b(?:don|doesn|didn|won|wouldn|shouldn|mustn|can|isn|aren)'t\b/g, ' ')
  const stems = new Set()
  for (const match of raw.matchAll(/[a-z0-9]{2,}/g)) {
    const word = match[0]
    if (/^\d+$/.test(word) || CONFLICT_STOPWORDS.has(word)) continue
    const stemmed = stemConflictToken(word)
    if (stemmed.length >= 2 && !CONFLICT_STOPWORDS.has(stemmed)) stems.add(stemmed)
  }
  for (const match of raw.matchAll(/\p{Script=Han}{2,}/gu)) {
    const chars = [...match[0]]
    for (let i = 0; i < chars.length - 1; i += 1) {
      const bigram = chars[i] + chars[i + 1]
      if (!CONFLICT_STOPWORDS.has(bigram)) stems.add(bigram)
    }
  }
  return stems
}

function normalizeUnitQuantities(text) {
  return String(text ?? '')
    .replace(/[\u2212\uff0d]/g, '-')
    .replace(/\uff0b/g, '+')
    .replace(/(^|[\s(:：=<>!])\u2013(?=\s*(?:\d|\.\d))/g, '$1-')
    .replace(/!==/g, '!=')
    .replace(/===/g, '==')
    .replace(/(?<![a-zA-Z0-9_.])\.(\d+)/g, '0.$1')
    .replace(/(^|[(:：=<>!]\s*)([+-])\s+(\d)/g, '$1$2$3')
    .replace(/(?<![0-9%)])(\s+)([+-])\s+(\d)/g, '$1$2$3')
    .replace(/≥/g, '>=')
    .replace(/≤/g, '<=')
    .replace(/≠/g, '!=')
    .replace(/(?:大于等于|不少于|不低于|至少)\s*(?=[+-]?\d)/g, '>=')
    .replace(/(?:小于等于|不超过|不高于|至多|最多)\s*(?=[+-]?\d)/g, '<=')
    .replace(/(?:大于|高于|超过|多于)\s*(?=[+-]?\d)/g, '>')
    .replace(/(?:小于|低于|少于|不足)\s*(?=[+-]?\d)/g, '<')
    .replace(/(>=|<=|!=|==|>|<)\s+([+-]?\d)/g, '$1$2')
    .replace(/\b(\d+(?:\.\d+)?)\s*(?:milliseconds?|msecs?|ms)\b/gi, '$1ms')
    .replace(/\b(\d+(?:\.\d+)?)\s*(?:seconds?|secs?|s)\b/gi, '$1s')
    .replace(/\b(\d+(?:\.\d+)?)\s*(?:minutes?|mins?|m)\b/gi, '$1m')
    .replace(/\b(\d+(?:\.\d+)?)\s*(?:hours?|hrs?|h)\b/gi, '$1h')
    .replace(/\b(\d+(?:\.\d+)?)\s*(?:days?|d)\b/gi, '$1d')
    .replace(/\b(\d+(?:\.\d+)?)\s*(?:weeks?|wks?|w)\b/gi, '$1w')
    .replace(/\b(\d+(?:\.\d+)?)\s*(?:kilobytes?|kb)\b/gi, '$1kb')
    .replace(/\b(\d+(?:\.\d+)?)\s*(?:megabytes?|mb)\b/gi, '$1mb')
    .replace(/\b(\d+(?:\.\d+)?)\s*(?:gigabytes?|gb)\b/gi, '$1gb')
    .replace(/(\d+(?:\.\d+)?)\s*毫秒/g, '$1ms')
    .replace(/(\d+(?:\.\d+)?)\s*(?:秒钟|秒)/g, '$1s')
    .replace(/(\d+(?:\.\d+)?)\s*(?:分钟|分(?!支|析|配|类|发|隔|辨|享|裂|片|区|层|步|页|号|数))/g, '$1m')
    .replace(/(\d+(?:\.\d+)?)\s*(?:小时|钟头)/g, '$1h')
    .replace(/(\d+(?:\.\d+)?)\s*天/g, '$1d')
    .replace(/(\d+(?:\.\d+)?)\s*(?:个?(?:星期|礼拜)|周(?!期|围|边|末|一|二|三|四|五|六|日|天))/g, '$1w')
}

const ENV_CANON_MAP = {
  staging: 'staging', stage: 'staging', stg: 'staging', preprod: 'staging', 'pre-prod': 'staging',
  production: 'production', prod: 'production', prd: 'production',
  development: 'dev', dev: 'dev',
  local: 'local', localhost: 'local',
  testing: 'test', test: 'test',
  qa: 'qa', uat: 'uat', canary: 'canary', preview: 'preview', sandbox: 'sandbox',
}

function extractEnvTags(working) {
  const envTags = new Set()
  for (const m of working.matchAll(/\b(?:for|in|on|into|to)\s+(?:the\s+)?(staging|stage|stg|preprod|pre-prod|production|prod|prd|development|dev|local|localhost|testing|test|qa|uat|canary|preview|sandbox)\b/gi)) {
    const canon = ENV_CANON_MAP[m[1].toLowerCase()]
    if (canon) envTags.add(canon)
  }
  for (const m of working.matchAll(/\b(staging|stage|stg|preprod|pre-prod|production|prod|prd|development|dev|local|localhost|testing|test|qa|uat|canary|preview|sandbox)\s+(?:env|environment)\b/gi)) {
    const canon = ENV_CANON_MAP[m[1].toLowerCase()]
    if (canon) envTags.add(canon)
  }
  if (/预发(?:布)?(?:环境)?/.test(working)) envTags.add('staging')
  if (/(?:生产|正式|线上)(?:环境)?/.test(working)) envTags.add('production')
  if (/开发(?:环境)?/.test(working)) envTags.add('dev')
  if (/本地(?:环境)?/.test(working)) envTags.add('local')
  if (/测试环境/.test(working)) envTags.add('test')
  if (/灰度(?:环境)?/.test(working)) envTags.add('canary')
  if (/沙箱(?:环境)?/.test(working)) envTags.add('sandbox')
  return envTags
}

const SLASH_PATH_RE = /(?:^|(?<=[\s([{"'`=:]))(\/[a-zA-Z0-9_./-]+|[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_./-]+)/g

function extractPathTokens(raw) {
  const paths = new Set()
  for (const m of String(raw ?? '').matchAll(SLASH_PATH_RE)) {
    const p = m[1].replace(/[.,;:!?/_-]+$/, '')
    if (p.includes('/') && /[a-zA-Z]/.test(p)) paths.add(p)
  }
  return paths
}

function hasCaseDifferentPath(rawA, rawB) {
  const pa = extractPathTokens(rawA)
  const pb = extractPathTokens(rawB)
  if (pa.size === 0 || pb.size === 0) return false
  for (const a of pa) {
    for (const b of pb) {
      if (a !== b && a.toLowerCase() === b.toLowerCase()) return true
    }
  }
  return false
}

const DAY_OR_MONTH_NAMES = new Set([
  'monday', 'mon', 'tuesday', 'tue', 'tues', 'wednesday', 'wed', 'thursday', 'thu', 'thur', 'thurs',
  'friday', 'fri', 'saturday', 'sat', 'sunday', 'sun',
  'january', 'jan', 'february', 'feb', 'march', 'mar', 'april', 'apr', 'may', 'june', 'jun',
  'july', 'jul', 'august', 'aug', 'september', 'sep', 'sept', 'october', 'oct', 'november', 'nov', 'december', 'dec',
])

const INFINITIVE_VERBS = new Set([
  'be', 'do', 'go', 'run', 'use', 'keep', 'make', 'let', 'get', 'set', 'add', 'fix', 'send',
  'share', 'skip', 'stop', 'avoid', 'enable', 'disable', 'allow', 'deny', 'block', 'check',
  'test', 'build', 'deploy', 'release', 'merge', 'ship', 'write', 'read', 'load', 'save',
  'update', 'delete', 'remove', 'create', 'ensure', 'verify', 'prevent', 'handle', 'log', 'route',
])

const PREP_SKIP_OBJECTS = new Set(['the', 'a', 'an', 'this', 'that', 'all', 'any', 'each', 'every', 'our', 'your', 'their', 'it', 'them'])

const GENERIC_CLAUSE_VERBS = new Set([
  'deploy', 'set', 'configur', 'listen', 'bind', 'serv', 'connect', 'rout', 'alert', 'send', 'releas', 'keep',
  '运行', '使用', '设置', '设为', '配置',
])

const CONTRASTIVE_EN_RE = /\b(?:instead\s+of|rather\s+than|in\s+place\s+of)\s+([^.!?;,\n]+?)(?=\s+\b(?:with|for|when|while|before|after|on|in|at|via|by|using|and|but)\b|[.!?;,\n]|$)/gi
const CONTRASTIVE_ZH_RE = /(?:而不是|而非|代替|取代)([^。！？；，\n]+?)(?=运行|使用|并|且|[。！？；，\n]|$)/g

function splitContrastiveRawClause(rawClause) {
  const negated = []
  let main = String(rawClause ?? '')
    .replace(CONTRASTIVE_EN_RE, (_m, np) => {
      if (np && np.trim()) negated.push(np.trim())
      return ' '
    })
    .replace(CONTRASTIVE_ZH_RE, (_m, np) => {
      if (np && np.trim()) negated.push(np.trim())
      return ' '
    })
  main = main.replace(/\s+/g, ' ').trim()
  return { main, negated }
}

const QTY_BODY_SRC = '(?:[vV]\\d+(?:\\.\\d+)*(?:[_+-][a-zA-Z0-9]+)*|\\d+(?:\\.\\d+)+[a-zA-Z%]*(?:[_+-][a-zA-Z0-9]+)*|\\d+[a-zA-Z%]+|\\d+)'
const QTY_TOKEN_RE = new RegExp(`^(?:(?:>=|<=|!=|==|>|<)[+-]?|[+-])?${QTY_BODY_SRC}$`)
const QTY_SCAN_RE = new RegExp(`(?:(?:>=|<=|!=|==|>|<)[+-]?|(?<![a-zA-Z0-9_./-])[+-]?)${QTY_BODY_SRC}(?![a-zA-Z0-9_]|\\.[0-9])`, 'g')
const WORD_TOKEN_SCAN_RE = new RegExp(`(?:(?:>=|<=|!=|==|>|<)[+-]?|(?<![a-zA-Z0-9_./-])[+-]?)${QTY_BODY_SRC}(?![a-zA-Z0-9_]|\\.[0-9])|[a-zA-Z][a-zA-Z0-9._+-]*`, 'g')
const PREP_BOUND_RE = /\b(to|from|via)\s+([a-zA-Z#@][a-zA-Z0-9_./@-]*(?:\s+(?!(?:via|to|from|with|without|for|on|in|at|by|before|after|when|while|where|and|or|but|using|into|over|under|through|then|that|which|only)\b)[a-zA-Z0-9_./@-]+){0,3})/gi

function addMapSet(map, key, val) {
  let set = map.get(key)
  if (!set) {
    set = new Set()
    map.set(key, set)
  }
  set.add(val)
}

function isQuantityOrVersionToken(tok) {
  return QTY_TOKEN_RE.test(tok)
}

function extractMonthTags(working) {
  const monthTags = new Set()
  if (/\b(?:january|jan)\b|(?<!\d)1月|一月/i.test(working)) monthTags.add('jan')
  if (/\b(?:february|feb)\b|(?<!\d)2月|二月/i.test(working)) monthTags.add('feb')
  if (/\b(?:march|mar)\b|(?<!\d)3月|三月/i.test(working)) monthTags.add('mar')
  if (/\b(?:april|apr)\b|(?<!\d)4月|四月/i.test(working)) monthTags.add('apr')
  if (/\bmay\b|(?<!\d)5月|五月/i.test(working)) monthTags.add('may')
  if (/\b(?:june|jun)\b|(?<!\d)6月|六月/i.test(working)) monthTags.add('jun')
  if (/\b(?:july|jul)\b|(?<!\d)7月|七月/i.test(working)) monthTags.add('jul')
  if (/\b(?:august|aug)\b|(?<!\d)8月|八月/i.test(working)) monthTags.add('aug')
  if (/\b(?:september|sept?)\b|(?<!\d)9月|九月/i.test(working)) monthTags.add('sep')
  if (/\b(?:october|oct)\b|(?<!\d)10月|十月/i.test(working)) monthTags.add('oct')
  if (/\b(?:november|nov)\b|(?<!\d)11月|十一月/i.test(working)) monthTags.add('nov')
  if (/\b(?:december|dec)\b|(?<!\d)12月|十二月/i.test(working)) monthTags.add('dec')
  return monthTags
}

function extractConflictClauseTags(raw) {
  const working = normalizeUnitQuantities(String(raw ?? ''))
  const quantities = new Set()
  for (const m of working.matchAll(QTY_SCAN_RE)) {
    quantities.add(m[0].toLowerCase())
  }
  for (const m of working.matchAll(/[零一二三四五六七八九十百千万两]+(?=(?:天|周|月|年|次|个|条|项|秒|分|小时|端口|行|字|字符|倍|层))/g)) {
    quantities.add(m[0])
  }
  const pathTokens = extractPathTokens(raw)
  const envTags = extractEnvTags(working)
  const idNums = new Map()
  for (const m of working.matchAll(/\b([a-z]{2,})(\d+)\b/gi)) {
    addMapSet(idNums, m[1].toLowerCase(), m[2])
  }
  const bindings = new Map()
  for (const m of working.matchAll(/\b([vV]?\d+(?:\.\d+)*[a-zA-Z%]*)\s+(?:to|into|->|=>)\s+([vV]?\d+(?:\.\d+)*[a-zA-Z%]*)\b/gi)) {
    addMapSet(bindings, '__route', `${m[1].toLowerCase()}->${m[2].toLowerCase()}`)
  }
  for (const m of working.matchAll(PREP_BOUND_RE)) {
    const prep = m[1].toLowerCase()
    const rawWords = m[2].split(/\s+/).map(w => w.replace(/[.,;:!?]+$/, '')).filter(Boolean)
    while (rawWords.length > 0 && PREP_SKIP_OBJECTS.has(rawWords[0].toLowerCase())) rawWords.shift()
    if (rawWords.length === 0) continue
    const firstRaw = rawWords[0]
    const firstLower = firstRaw.toLowerCase()
    if (prep === 'to' && INFINITIVE_VERBS.has(firstLower) && !/^[A-Z]/.test(firstRaw)) continue
    const parts = rawWords
      .filter(w => !isQuantityOrVersionToken(w) && !PREP_SKIP_OBJECTS.has(w.toLowerCase()))
      .map((w) => {
        const lw = w.toLowerCase()
        return /^[a-z]+$/.test(lw) ? stemConflictToken(lw) : lw
      })
      .filter(Boolean)
    if (parts.length > 0) addMapSet(bindings, `prep:${prep}`, parts.join('+'))
  }
  for (const m of working.matchAll(/([\p{Script=Han}]{2,8}?)\s*(?:[:：=]|设为|改为|设置为|配置为|为|是)?\s*((?:(?:>=|<=|!=|==|>|<)[+-]?|[+-])?(?:[vV]\d+(?:\.\d+)*|\d+(?:\.\d+)*[a-zA-Z%]*))/gu)) {
    const key = m[1].replace(/^(?:使用|采用|设为|设置|配置|改为|保持|开启|启用|运行|监听|绑定|限制|控制)+/, '').replace(/(?:设为|改为|为|是)+$/, '')
    if (key.length >= 2) {
      addMapSet(bindings, key.slice(-2), m[2].toLowerCase())
    }
  }
  for (const m of working.matchAll(/(\d+(?:\.\d+)*[a-zA-Z%]*)\s*(?:个|条|项|次|名|台|路|层)?([\p{Script=Han}]{2,4})/gu)) {
    const suffix = m[2].slice(0, 2)
    if (suffix.length === 2) addMapSet(bindings, suffix, m[1].toLowerCase())
  }
  const wordTokens = [...working.matchAll(WORD_TOKEN_SCAN_RE)]
    .map(m => m[0].replace(/\.+$/, ''))
    .filter(Boolean)
  const properNouns = new Set()
  const isContentStemWord = (tok) => {
    if (!tok || isQuantityOrVersionToken(tok) || !/^[a-zA-Z]+$/.test(tok)) return false
    const lower = tok.toLowerCase()
    if (CONFLICT_STOPWORDS.has(lower)) return false
    const stem = stemConflictToken(lower)
    return stem.length >= 2 && !CONFLICT_STOPWORDS.has(stem)
  }
  for (let i = 0; i < wordTokens.length; i += 1) {
    const tok = wordTokens[i]
    const lower = tok.toLowerCase()
    if (i >= 1 && /^[A-Z][a-zA-Z0-9_-]*$/.test(tok) && !DAY_OR_MONTH_NAMES.has(lower) && !CONFLICT_STOPWORDS.has(lower)) {
      const span = [lower]
      let j = i + 1
      while (j < wordTokens.length) {
        const nt = wordTokens[j]
        const nl = nt.toLowerCase()
        if (/^[A-Z][a-zA-Z0-9_-]*$/.test(nt) && !DAY_OR_MONTH_NAMES.has(nl) && !CONFLICT_STOPWORDS.has(nl)) {
          span.push(nl)
          j += 1
        } else {
          break
        }
      }
      properNouns.add(span.join('+'))
      i = j - 1
      continue
    }
    const isSingleUpperLabel = i >= 1 && /^[A-Z]$/.test(tok)
    if (isQuantityOrVersionToken(tok) || isSingleUpperLabel) {
      const val = lower
      let boundKey = ''
      for (let back = 1; back <= 2 && i - back >= 0; back += 1) {
        if (isContentStemWord(wordTokens[i - back])) {
          boundKey = stemConflictToken(wordTokens[i - back].toLowerCase())
          break
        }
      }
      if (!boundKey && i + 1 < wordTokens.length && isContentStemWord(wordTokens[i + 1])) {
        boundKey = stemConflictToken(wordTokens[i + 1].toLowerCase())
      }
      if (boundKey) addMapSet(bindings, boundKey, val)
    }
  }
  const dayTags = new Set()
  if (/\b(?:monday|mon)\b|(?:星期|周|礼拜)一/i.test(working)) dayTags.add('mon')
  if (/\b(?:tuesday|tues?)\b|(?:星期|周|礼拜)二/i.test(working)) dayTags.add('tue')
  if (/\b(?:wednesday|wed)\b|(?:星期|周|礼拜)三/i.test(working)) dayTags.add('wed')
  if (/\b(?:thursday|thu|thur|thurs)\b|(?:星期|周|礼拜)四/i.test(working)) dayTags.add('thu')
  if (/\b(?:friday|fri)\b|(?:星期|周|礼拜)五/i.test(working)) dayTags.add('fri')
  if (/\b(?:saturday|sat)\b|(?:星期|周|礼拜)六/i.test(working)) dayTags.add('sat')
  if (/\b(?:sunday|sun)\b|(?:星期|周|礼拜)[日天]/i.test(working)) dayTags.add('sun')
  const monthTags = extractMonthTags(working)
  const cjkCopy = working.replace(/前端|后端|前台|后台|目前|当前|先前|前后|前提|前瞻|前缀|前往|前进|前排|前途|前线|后者|前者|后果|后续|后悔|后退|落后|后面|后方|后期|后代/g, ' ')
  const orderTags = new Set()
  if (/\bbefore\b|\bpre-[a-z0-9]+|之前|以前|先于/i.test(working) || /[\p{Script=Han}a-zA-Z0-9]\s*前|^前/u.test(cjkCopy)) orderTags.add('before')
  if (/\bafter\b|\bpost-[a-z0-9]+|之后|以后|后于/i.test(working) || /[\p{Script=Han}a-zA-Z0-9]\s*后|^后/u.test(cjkCopy)) orderTags.add('after')
  const scopeTags = new Set()
  if (/\bpublic\b|公开|公有/i.test(working)) scopeTags.add('public')
  if (/\bprivate\b|私有|内部/i.test(working)) scopeTags.add('private')
  return { quantities, bindings, dayTags, monthTags, properNouns, orderTags, scopeTags, envTags, pathTokens, idNums }
}

function setsDisjointNonEmpty(s1, s2) {
  if (s1.size === 0 || s2.size === 0) return false
  for (const v of s1) {
    if (s2.has(v)) return false
  }
  return true
}

function buildConflictClause(rawText, isDesc, hasMultiOrExclam, forcedNeg, contrastive = false) {
  const normalizedText = normalizeUnitQuantities(rawText)
  const text = normalizedText.toLowerCase()
  const hasNegMod = NEG_MODIFIER_RE.test(text)
  const hasPrivative = PRIVATIVE_VERB_RE.test(text)
  const neg = forcedNeg !== undefined ? forcedNeg : (hasNegMod !== hasPrivative)
  const headingText = text.replace(/[.。]+$/g, '').trim()
  const headingWords = headingText.split(/\s+/).filter(Boolean)
  const firstWord = headingWords[0] ?? ''
  const isShortNounLabel = headingWords.length <= 1 && (/[a-z0-9]/i.test(headingText) || [...headingText].length <= 4)
  const isNeutralHeading = isDesc && forcedNeg === undefined && !hasNegMod && !hasPrivative && !MODAL_DIRECTIVE_RE.test(text) && !hasMultiOrExclam && !INFINITIVE_VERBS.has(firstWord) && (NEUTRAL_HEADING_RE.test(headingText) || isShortNounLabel)
  const stems = conflictStems(text)
  if (stems.size === 0 && hasPrivative) {
    const privMatch = text.match(PRIVATIVE_VERB_RE)
    if (privMatch) stems.add(`__priv:${stemConflictToken(privMatch[0])}`)
  }
  return { neg, contrastive, directive: !isDesc || !isNeutralHeading, stems, ...extractConflictClauseTags(rawText) }
}

function parseConflictClauses(raw, isDesc = false) {
  const normalizedRaw = String(raw ?? '')
    .normalize('NFKC')
    .replace(/[\u2018\u2019\u02bc\u2032\u0060\u00b4]/g, '\'')
    .replace(/[\u201c\u201d]/g, '"')
  const rawParts = normalizedRaw.split(CLAUSE_SPLIT_RE).map(p => p.trim()).filter(Boolean)
  const hasMultiOrExclam = rawParts.length > 1 || /[!?！？]/.test(normalizedRaw)
  const clauses = []
  for (const trimmed of rawParts) {
    const { main, negated } = splitContrastiveRawClause(trimmed)
    if (main) {
      const mainClause = buildConflictClause(main, isDesc, hasMultiOrExclam)
      if (mainClause.stems.size > 0) clauses.push(mainClause)
      for (const negSpan of negated) {
        const negClause = buildConflictClause(negSpan, isDesc, hasMultiOrExclam, !mainClause.neg, true)
        if (negClause.envTags.size === 0 && mainClause.envTags.size > 0) {
          for (const e of mainClause.envTags) negClause.envTags.add(e)
        }
        if (negClause.stems.size > 0) clauses.push(negClause)
      }
    }
  }
  return clauses
}

function pathStemSet(clause) {
  const out = new Set()
  for (const p of clause.pathTokens ?? []) {
    for (const s of conflictStems(p)) out.add(s)
  }
  return out
}

export function memoriesConflict(a, b) {
  const normBodyA = squash(normalizePolarityText(a?.content))
  const normBodyB = squash(normalizePolarityText(b?.content))
  const normDescA = squash(normalizePolarityText(a?.description))
  const normDescB = squash(normalizePolarityText(b?.description))
  const bodyPathCaseDiff = hasCaseDifferentPath(a?.content, b?.content)
  const descPathCaseDiff = hasCaseDifferentPath(a?.description, b?.description)
  if (normBodyA !== '' && normBodyA === normBodyB && normDescA === normDescB && !bodyPathCaseDiff && !descPathCaseDiff) {
    return false
  }
  const boundValueStems = (c) => {
    const out = new Set()
    for (const vals of c.bindings.values()) {
      for (const v of vals) {
        out.add(v)
        if (v.includes('+')) {
          for (const part of v.split('+')) {
            if (part) out.add(part)
          }
        }
      }
    }
    return out
  }
  const clauseQualifiers = (c, excludeKeys) => {
    const bvals = boundValueStems(c)
    const out = new Set()
    for (const s of c.stems) {
      if ((excludeKeys && excludeKeys.has(s)) || GENERIC_CLAUSE_VERBS.has(s) || bvals.has(s) || /^\d+(?:\.\d+)*[a-z%]*$/i.test(s)) continue
      let inQty = false
      for (const q of c.quantities) {
        if (q === s || q.includes(s)) {
          inQty = true
          break
        }
      }
      if (inQty) continue
      out.add(s)
    }
    return out
  }
  const clausesConflict = (listA, listB) => {
    for (const ca of listA) {
      for (const cb of listB) {
        if (setsDisjointNonEmpty(ca.envTags, cb.envTags)) continue
        let sharesStem = false
        for (const stem of ca.stems) {
          if (cb.stems.has(stem)) {
            sharesStem = true
            break
          }
        }
        if (!sharesStem) continue
        if (ca.neg !== cb.neg) {
          if (!ca.contrastive && !cb.contrastive) return true
          const negC = ca.contrastive ? ca : cb
          const otherC = ca.contrastive ? cb : ca
          const sharedKeys = [...negC.bindings.keys()].filter(k => otherC.bindings.has(k))
          if (sharedKeys.length > 0) {
            if (sharedKeys.some(k => !setsDisjointNonEmpty(negC.bindings.get(k), otherC.bindings.get(k)))) return true
            continue
          }
          if (negC.quantities.size > 0 && otherC.quantities.size > 0) {
            if (!setsDisjointNonEmpty(negC.quantities, otherC.quantities)) return true
            continue
          }
          return true
        }
        const allBoundKeys = new Set([...ca.bindings.keys(), ...cb.bindings.keys()])
        for (const [k, valsA] of ca.bindings) {
          if (cb.bindings.has(k) && setsDisjointNonEmpty(valsA, cb.bindings.get(k))) {
            if (!setsDisjointNonEmpty(clauseQualifiers(ca, new Set([k])), clauseQualifiers(cb, new Set([k])))) return true
          }
        }
        if (setsDisjointNonEmpty(ca.quantities, cb.quantities)
          && !setsDisjointNonEmpty(clauseQualifiers(ca, allBoundKeys), clauseQualifiers(cb, allBoundKeys))) {
          return true
        }
        if (setsDisjointNonEmpty(ca.pathTokens, cb.pathTokens)) {
          const excluded = new Set([...pathStemSet(ca), ...pathStemSet(cb)])
          if (!setsDisjointNonEmpty(clauseQualifiers(ca, excluded), clauseQualifiers(cb, excluded))) return true
        }
        if (setsDisjointNonEmpty(ca.orderTags, cb.orderTags)
          || setsDisjointNonEmpty(ca.scopeTags, cb.scopeTags)
          || setsDisjointNonEmpty(ca.dayTags, cb.dayTags)
          || setsDisjointNonEmpty(ca.monthTags, cb.monthTags)
          || setsDisjointNonEmpty(ca.properNouns, cb.properNouns)) {
          return true
        }
      }
    }
    return false
  }
  const dirDescA = parseConflictClauses(a?.description, true).filter(c => c.directive)
  const dirDescB = parseConflictClauses(b?.description, true).filter(c => c.directive)
  if (normBodyA !== '' && normBodyA === normBodyB && !bodyPathCaseDiff) {
    return clausesConflict(dirDescA, dirDescB)
  }
  const bodyClausesA = parseConflictClauses(a?.content, false)
  const bodyClausesB = parseConflictClauses(b?.content, false)
  if (clausesConflict(bodyClausesA, bodyClausesB)) return true
  if (clausesConflict(dirDescA, dirDescB)) return true
  if (clausesConflict(dirDescA, bodyClausesB)) return true
  if (clausesConflict(bodyClausesA, dirDescB)) return true
  return false
}

function sharedTokenCount(tokA, tokB) {
  let shared = 0
  for (const tok of tokA) {
    if (tokB.has(tok)) shared += 1
  }
  return shared
}

function directiveDescStems(desc) {
  const out = new Set()
  for (const clause of parseConflictClauses(desc, true)) {
    if (!clause.directive) continue
    for (const stem of clause.stems) out.add(stem)
  }
  return out
}

function summarizeDirectiveFactScope(mem) {
  const envs = new Set()
  const bindings = new Map()
  const quantities = new Set()
  const paths = new Set()
  const idNums = new Map()
  const clauses = [
    ...parseConflictClauses(mem?.content, false),
    ...parseConflictClauses(mem?.description, true).filter(c => c.directive),
  ].filter(c => !c.contrastive)
  for (const c of clauses) {
    for (const e of c.envTags ?? []) envs.add(e)
    for (const q of c.quantities ?? []) quantities.add(q)
    for (const p of c.pathTokens ?? []) paths.add(p)
    for (const [k, vals] of c.bindings ?? []) {
      for (const v of vals) addMapSet(bindings, k, v)
    }
    for (const [k, vals] of c.idNums ?? []) {
      for (const v of vals) addMapSet(idNums, k, v)
    }
  }
  return { envs, bindings, quantities, paths, idNums }
}

function memoriesCorroborate(a, b) {
  if (!a || !b || a.type !== b.type) return false
  if (memoriesConflict(a, b)) return false
  const scopeA = summarizeDirectiveFactScope(a)
  const scopeB = summarizeDirectiveFactScope(b)
  if (setsDisjointNonEmpty(scopeA.envs, scopeB.envs)) return false
  if (setsDisjointNonEmpty(scopeA.paths, scopeB.paths)) return false
  if (setsDisjointNonEmpty(scopeA.quantities, scopeB.quantities)) return false
  for (const [k, valsA] of scopeA.bindings) {
    if (scopeB.bindings.has(k) && setsDisjointNonEmpty(valsA, scopeB.bindings.get(k))) return false
  }
  for (const [k, valsA] of scopeA.idNums) {
    if (scopeB.idNums.has(k) && setsDisjointNonEmpty(valsA, scopeB.idNums.get(k))) return false
  }
  const slugA = memoryTopicSlug(a)
  const slugB = memoryTopicSlug(b)
  const contentTokA = conflictStems(a.content)
  const contentTokB = conflictStems(b.content)
  const contentShared = sharedTokenCount(contentTokA, contentTokB)
  let hasSubstance
  if (contentTokA.size === 0 || contentTokB.size === 0) {
    hasSubstance = sharedTokenCount(directiveDescStems(a.description), directiveDescStems(b.description)) >= 1
  } else {
    const titleStems = conflictStems(`${slugA} ${slugB} ${a.name ?? ''} ${b.name ?? ''}`)
    const nonTitleContentA = new Set([...contentTokA].filter(t => !titleStems.has(t)))
    const nonTitleContentB = new Set([...contentTokB].filter(t => !titleStems.has(t)))
    const nonTitleDescA = new Set([...directiveDescStems(a.description)].filter(t => !titleStems.has(t)))
    const nonTitleDescB = new Set([...directiveDescStems(b.description)].filter(t => !titleStems.has(t)))
    hasSubstance = contentShared >= 1
      || sharedTokenCount(nonTitleContentA, nonTitleDescB) >= 1
      || sharedTokenCount(nonTitleContentB, nonTitleDescA) >= 1
  }
  if (!hasSubstance) return false
  if (slugA !== '' && slugA === slugB) return true
  const nameA = squash(a.name)
  const nameB = squash(b.name)
  if (nameA !== '' && nameA === nameB) return true
  const tokA = topicTokens(`${slugA} ${a.name ?? ''} ${a.description ?? ''}`)
  const tokB = topicTokens(`${slugB} ${b.name ?? ''} ${b.description ?? ''}`)
  if (tokA.size === 0 || tokB.size === 0) return false
  const shared = sharedTokenCount(tokA, tokB)
  const similarity = (2 * shared) / (tokA.size + tokB.size)
  return shared >= 2 && similarity >= 0.35
}

const MAX_EVIDENCE_RECORDS = 6

function clipStrict(text, maxChars) {
  if (maxChars <= 0) return ''
  const raw = textOf(text)
  if (raw.length <= maxChars) return raw
  if (maxChars <= 5) return raw.slice(0, maxChars)
  return `${raw.slice(0, maxChars - 4)} […]`
}

function prioritizeSkillEvidenceRecords(records) {
  const remaining = [...records]
  const coveredSources = new Set()
  const picked = []
  while (remaining.length > 0 && picked.length < MAX_EVIDENCE_RECORDS) {
    let bestIdx = 0
    let bestNew = -1
    let bestTotal = -1
    let bestModified = -1
    for (let i = 0; i < remaining.length; i += 1) {
      const rec = remaining[i]
      const srcs = Array.isArray(rec?.sources) ? rec.sources : []
      let newCount = 0
      for (const s of srcs) {
        if (!coveredSources.has(s)) newCount += 1
      }
      const mod = Number.isFinite(rec?.modifiedMs) ? rec.modifiedMs : 0
      if (newCount > bestNew
        || (newCount === bestNew && srcs.length > bestTotal)
        || (newCount === bestNew && srcs.length === bestTotal && mod > bestModified)) {
        bestIdx = i
        bestNew = newCount
        bestTotal = srcs.length
        bestModified = mod
      }
    }
    const [chosen] = remaining.splice(bestIdx, 1)
    picked.push(chosen)
    for (const s of Array.isArray(chosen?.sources) ? chosen.sources : []) coveredSources.add(s)
  }
  return picked
}

function oneLineClip(text, maxChars) {
  return clipStrict(textOf(text).replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim(), maxChars)
}

function formatBoundedEvidence(items, maxTotalChars, renderHeader, getBody, { minItems = 1 } = {}) {
  if (!Array.isArray(items) || items.length === 0 || maxTotalChars <= 0) return ''
  const floor = Math.max(1, minItems)
  if (items.length < floor) return ''
  let selected = items.slice(0, MAX_EVIDENCE_RECORDS)
  while (selected.length > floor) {
    const headerChars = selected.reduce((sum, item) => sum + renderHeader(item).length + 1, 0)
    const sepChars = (selected.length - 1) * 2
    const remaining = maxTotalChars - headerChars - sepChars
    if (remaining >= selected.length * 40) break
    selected = selected.slice(0, -1)
  }
  const headers = selected.map(item => renderHeader(item))
  const headerChars = headers.reduce((sum, h) => sum + h.length + 1, 0)
  const sepChars = Math.max(0, selected.length - 1) * 2
  const remaining = maxTotalChars - headerChars - sepChars
  if (minItems >= 2 && remaining < selected.length * 16) return ''
  const perBody = Math.floor(Math.max(0, remaining) / selected.length)
  const out = selected
    .map((item, idx) => `${headers[idx]}\n${clipStrict(getBody(item), perBody)}`)
    .join('\n\n')
  return out.length > maxTotalChars ? out.slice(0, maxTotalChars) : out
}

const rootSourceToken = (botId, source) => (source.startsWith('work:') ? source : `${botId}:${source}`)

export const memoryEvidenceDigest = mem => hashOf(
  `${textOf(mem?.type).trim().toLowerCase()}\n${squash(mem?.name)}\n${squash(mem?.description)}\n${textOf(mem?.content).trim()}`,
)

function memoriesShareTopic(a, b) {
  if (!a || !b || a.type !== b.type) return false
  const slugA = memoryTopicSlug(a)
  const slugB = memoryTopicSlug(b)
  if (slugA !== '' && slugA === slugB) return true
  const nameA = squash(a.name)
  const nameB = squash(b.name)
  if (nameA !== '' && nameA === nameB) return true
  const tokA = topicTokens(`${slugA} ${a.name ?? ''} ${a.description ?? ''}`)
  const tokB = topicTokens(`${slugB} ${b.name ?? ''} ${b.description ?? ''}`)
  if (tokA.size === 0 || tokB.size === 0) return false
  const shared = sharedTokenCount(tokA, tokB)
  return shared >= 2 && (2 * shared) / (tokA.size + tokB.size) >= 0.35
}

export function verifyCorroboratedEvidenceRecords(matchedEntries) {
  if (!Array.isArray(matchedEntries) || matchedEntries.length < 2) {
    return { ok: false, bots: [], rootSourceCount: 0, refs: [] }
  }
  const seed = matchedEntries[0]?.memory
  if (!seed) return { ok: false, bots: [], rootSourceCount: 0, refs: [] }
  const bots = new Set()
  const botList = []
  const rootTokens = new Set()
  const refs = []
  for (let i = 0; i < matchedEntries.length; i += 1) {
    const entry = matchedEntries[i]
    const bid = typeof entry?.botId === 'string' ? entry.botId : ''
    const mem = entry?.memory
    if (!bid || !mem || (mem.type !== 'user' && mem.type !== 'feedback')) {
      return { ok: false, bots: [], rootSourceCount: 0, refs: [] }
    }
    if (mem.workspace) return { ok: false, bots: [], rootSourceCount: 0, refs: [] }
    const srcs = Array.isArray(mem.sources)
      ? mem.sources.filter(src => typeof src === 'string' && src.trim() !== '').map(src => src.trim())
      : []
    if (srcs.length < 1) return { ok: false, bots: [], rootSourceCount: 0, refs: [] }
    for (let j = 0; j < i; j += 1) {
      if (memoriesConflict(matchedEntries[j].memory, mem)) {
        return { ok: false, bots: [], rootSourceCount: 0, refs: [] }
      }
    }
    if (i > 0 && !memoriesCorroborate(seed, mem)) {
      return { ok: false, bots: [], rootSourceCount: 0, refs: [] }
    }
    if (!bots.has(bid)) {
      bots.add(bid)
      botList.push({ id: bid, name: entry.botName || bid })
    }
    for (const src of srcs) rootTokens.add(rootSourceToken(bid, src))
    refs.push({
      botId: bid,
      file: mem.file,
      type: mem.type,
      digest: memoryEvidenceDigest(mem),
    })
  }
  return bots.size >= 2 && rootTokens.size >= 2
    ? { ok: true, bots: botList, rootSourceCount: rootTokens.size, refs }
    : { ok: false, bots: [], rootSourceCount: 0, refs: [] }
}

function findCorroboratedTeamClusters(botId, snapshot) {
  const bots = Array.isArray(snapshot?.bots) ? snapshot.bots : []
  if (bots.length < 2) return []
  const selfEntry = bots.find(entry => entry?.botId === botId)
  if (!selfEntry || !Array.isArray(selfEntry.memories) || selfEntry.memories.length === 0) return []
  const clusters = []
  for (const seed of selfEntry.memories) {
    if (!seed || (seed.type !== 'user' && seed.type !== 'feedback')) continue
    if (!Array.isArray(seed.sources) || seed.sources.length === 0) continue
    const contested = bots.some(other =>
      other
      && other.botId !== selfEntry.botId
      && Array.isArray(other.memories)
      && other.memories.some(candidate => memoriesShareTopic(seed, candidate) && memoriesConflict(seed, candidate)))
    if (contested) continue
    const candidates = [{ botId: selfEntry.botId, botName: selfEntry.name || selfEntry.botId, memory: seed }]
    const seenBots = new Set([selfEntry.botId])
    for (const other of bots) {
      if (!other || other.botId === selfEntry.botId || !Array.isArray(other.memories)) continue
      const peer = other.memories.find(candidate => candidate?.file === seed.file && memoriesCorroborate(seed, candidate))
        ?? other.memories.find(candidate => squash(candidate?.name) !== '' && squash(candidate?.name) === squash(seed.name) && memoriesCorroborate(seed, candidate))
        ?? other.memories.find(candidate => memoriesCorroborate(seed, candidate))
      if (peer && !seenBots.has(other.botId)) {
        seenBots.add(other.botId)
        candidates.push({ botId: other.botId, botName: other.name || other.botId, memory: peer })
      }
    }
    if (candidates.length < 2) continue
    const conflicted = new Set()
    for (let i = 0; i < candidates.length; i += 1) {
      for (let j = i + 1; j < candidates.length; j += 1) {
        if (memoriesConflict(candidates[i].memory, candidates[j].memory)) {
          conflicted.add(i)
          conflicted.add(j)
        }
      }
    }
    const matches = candidates.filter((_, idx) => !conflicted.has(idx))
    if (matches.length < 2 || !matches.some(entry => entry.botId === selfEntry.botId)) continue
    const rootTokens = new Set()
    for (const entry of matches) {
      for (const src of Array.isArray(entry.memory.sources) ? entry.memory.sources : []) {
        if (typeof src === 'string' && src.trim() !== '') {
          rootTokens.add(rootSourceToken(entry.botId, src.trim()))
        }
      }
    }
    if (rootTokens.size < 2) continue
    const slug = memoryTopicSlug(seed).replace(/[^a-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 48)
    const suggestedFile = TEAM_MEMORY_FILE_RE.test(seed.file)
      ? seed.file
      : `${seed.type}_${slug || hashOf(seed.name || seed.description || '').slice(0, 8)}.md`
    clusters.push({
      type: seed.type,
      topic: seed.name || suggestedFile.replace(/\.md$/, ''),
      suggestedFile,
      bots: matches.map(entry => ({ id: entry.botId, name: entry.botName })),
      entries: matches,
      evidenceRefs: matches.map(entry => ({
        botId: entry.botId,
        file: entry.memory.file,
        type: entry.memory.type,
        digest: memoryEvidenceDigest(entry.memory),
      })),
      rootSourceCount: rootTokens.size,
    })
  }
  return clusters
}

function skillSystem() {
  return [
    'You synthesize one reusable skill proposal from a Bot\'s consolidated memory summary, corroborated task evidence, and a dream hint.',
    'A skill is a short Markdown guide a Bot loads when that class of task recurs. Propose nothing unless the evidence describes a concrete, reusable workflow corroborated across independent tasks and not already covered by existing skills, AGENTS.md, or saved memory.',
    'Extract only the common reusable workflow. Strip task-specific paths, IDs, one-off status, dates, issue numbers, temporary single-turn directives, keys, passwords, tokens, and rules already in AGENTS.md.',
    '',
    'Answer with one JSON object only, either:',
    '{"propose":false}',
    '{"action":"create","name":"<lowercase-hyphen-max-32>","description":"<one sentence, <=300 chars>","content":"<markdown, <=8000 chars>","why":"<one sentence rationale>"}',
    '{"action":"update","name":"<existing editable skill name>","description":"<updated description>","content":"<full updated markdown>","why":"<one sentence rationale>"}',
  ].join('\n')
}

function skillPrompt({ bot, summary, hint, memoryLines, evidence, learned, library, declined, agentsMd }) {
  const parts = [`Bot: ${bot.name ?? bot.id}${bot.role ? `, ${bot.role}` : ''}.`]
  parts.push(`Hint topic: ${hint.topic}\nHint rationale: ${hint.rationale}`)
  if (summary) parts.push(`Dream consolidation summary:\n${fenceQuotedText(summary, 'dream-summary')}`)
  if (Array.isArray(evidence?.records) && evidence.records.length > 0) {
    const selected = prioritizeSkillEvidenceRecords(evidence.records)
    const evidenceText = formatBoundedEvidence(
      selected,
      LEARNING_LIMITS.skillEvidenceContextMax,
      record => `### ${oneLineClip(record.file, 64)} [${record.type}] (${oneLineClip(record.name, 80)})`,
      record => record.content,
    )
    parts.push(`Corroborated memory evidence (${evidence.sources.length} independent tasks):\n${fenceQuotedText(evidenceText, 'skill-evidence')}`)
  }
  if (learned.length > 0) {
    parts.push(`Editable skills of this Bot:\n${learned.map(skill => `<skill name="${skill.name}">\ndescription: ${skill.description}\n${skill.content}\n</skill>`).join('\n')}`)
  }
  if (library.length > 0) {
    parts.push(`Other skills on the team:\n${library.map(skill => `- ${skill.name}: ${skill.description}`).join('\n')}`)
  }
  if (typeof agentsMd === 'string' && agentsMd.trim() !== '') {
    parts.push(`Project AGENTS.md (do not duplicate):\n${fenceQuotedText(clip(agentsMd.trim(), LEARNING_LIMITS.skillAgentsContextMax), 'agents-md')}`)
  }
  if (memoryLines.length > 0) {
    parts.push(`Saved memory lines:\n${fenceQuotedText(clip(memoryLines.map(line => `- ${line}`).join('\n'), LEARNING_LIMITS.skillMemoryContextMax), 'saved-memory')}`)
  }
  if (declined.length > 0) {
    parts.push(`Declined proposals (do not re-propose):\n${declined.map(entry => `- ${entry.name}: ${entry.description}`).join('\n')}`)
  }
  return parts.join('\n\n')
}

function teamMemorySystem() {
  return [
    'You synthesize one shared team memory proposal from corroborated user/feedback memories recorded by multiple internal Bots across independent tasks.',
    'Promote ONLY durable cross-team preferences or standing collaboration rules that are true across projects and not already captured verbatim in team memory.',
    'If the supporting Bot memories conflict, contradict each other, or state opposite rules, return {"propose":false}.',
    'Never include secrets, keys, tokens, passwords, dates, one-off task status, or project-specific file paths.',
    '',
    'Answer with one JSON object only, either:',
    '{"propose":false}',
    '{"action":"create"|"update","file":"<user|feedback>_<lowercase_slug>.md","type":"user"|"feedback","name":"<short title>","description":"<one line, <=110 chars>","content":"<concise shared markdown, <=8000 chars>","why":"<one sentence rationale>"}',
  ].join('\n')
}

function teamMemoryEvidenceText(cluster) {
  return formatBoundedEvidence(
    cluster.entries,
    LEARNING_LIMITS.skillEvidenceContextMax,
    entry => `### ${oneLineClip(entry.botName, 40)} — ${oneLineClip(entry.memory.file, 64)} [${entry.memory.type}]\nname: ${oneLineClip(entry.memory.name, 80)}\ndescription: ${oneLineClip(entry.memory.description, 140)}`,
    entry => entry.memory.content,
    { minItems: 2 },
  )
}

function teamMemoryPrompt({ cluster, evidenceText, teamMemories, declined, secretCheck = holdsSecret }) {
  const parts = [`Corroborated topic across ${cluster.bots.length} Bots (${cluster.rootSourceCount} independent root tasks): ${cluster.topic}`]
  parts.push(`Suggested filename: ${cluster.suggestedFile} (type: ${cluster.type})`)
  parts.push(`Supporting Bot memories:\n${fenceQuotedText(evidenceText, 'team-evidence')}`)
  if (Array.isArray(teamMemories) && teamMemories.length > 0) {
    const existingText = teamMemories
      .map(m => (m.holdsSecret || secretCheck(`${m.file ?? ''}\n${m.name ?? ''}\n${m.description ?? ''}`)
        ? `- ${secretCheck(m.file ?? '') ? '[protected-file]' : m.file} [${m.type}] [PROTECTED]`
        : `- ${m.file} [${m.type}]${m.pinned ? ' [PINNED]' : ''}: ${m.name} — ${m.description}`))
      .join('\n')
    parts.push(`Current team memory (do not duplicate or modify [PINNED] or [PROTECTED] entries):\n${fenceQuotedText(clip(existingText, LEARNING_LIMITS.skillMemoryContextMax), 'team-memory')}`)
  }
  if (Array.isArray(declined) && declined.length > 0) {
    parts.push(`Declined team memory proposals (do not re-propose):\n${declined.map(entry => `- ${entry.file || entry.topic}: ${entry.name || ''}`).join('\n')}`)
  }
  return parts.join('\n\n')
}

function agentsSystem() {
  return [
    'You synthesize targeted edits to a project\'s AGENTS.md from a Bot\'s consolidated memory summary and a dream hint.',
    'Only propose lasting rules that apply to almost every task in this folder. Never include keys, passwords, tokens, ID numbers, dates, versions, or one-off task status.',
    '',
    'Answer with one JSON object only, either:',
    '{"propose":false}',
    '{"edits":[{"op":"add","after":"<exact whole line or empty for end>","text":"<new line(s), <=400 chars>","why":"<reason>"}],"why":"<overall rationale>"}',
    'Allowed edit ops: "add" (optional "after", required "text"), "replace" (required exact "old" whole line(s), required "text"), "remove" (required exact "old" whole line(s)). Max 3 edits.',
  ].join('\n')
}

function agentsPrompt({ folder, current, summary, hint, memoryLines, declined }) {
  const parts = [`Project folder: ${folder}`]
  parts.push(`Hint topic: ${hint.topic}\nHint rationale: ${hint.rationale}`)
  if (summary) parts.push(`Dream consolidation summary:\n${fenceQuotedText(summary, 'dream-summary')}`)
  parts.push(current === undefined
    ? 'There is no AGENTS.md yet; only op "add" with empty "after" is allowed.'
    : `Current AGENTS.md:\n${fenceQuotedText(current, 'agents-md')}`)
  if (memoryLines.length > 0) {
    parts.push(`Saved memory lines:\n${fenceQuotedText(clip(memoryLines.map(line => `- ${line}`).join('\n'), LEARNING_LIMITS.skillMemoryContextMax), 'saved-memory')}`)
  }
  if (declined.length > 0) {
    const lines = declined.flatMap(entry => (entry.edits ?? []).map(edit => `- ${edit.op}: ${clip(edit.text || edit.old || '', 200)}`))
    if (lines.length > 0) parts.push(`Declined AGENTS.md edits (do not re-propose):\n${lines.join('\n')}`)
  }
  return parts.join('\n\n')
}

export function install(rt) {
  const statePath = () => join(rt.home, 'dream-learning.json')
  const isWritable = () => (rt.readOnly?.() ?? null) === null
  const available = () => rt.config?.learning !== false && rt.config?.memory !== false
  const enabled = () => available() && rt.state?.prefs?.learning !== false

  let saved
  let stuck
  let warnedStuck = false
  let stopped = false
  let writing = Promise.resolve()

  const emptyStore = () => ({ version: 1, proposals: {}, settled: {}, learned: {}, declined: [] })

  const data = () => {
    if (saved !== undefined) return saved
    const path = statePath()
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8'))
      if (!isPlainObject(parsed)) throw new Error('dream-learning state is not a JSON object')
      if (parsed.version !== undefined && parsed.version !== 1) throw new Error(`unsupported dream-learning state version ${String(parsed.version)}`)
      if (parsed.proposals !== undefined && !isPlainObject(parsed.proposals)) throw new Error('dream-learning proposals is not an object')
      if (parsed.settled !== undefined && !isPlainObject(parsed.settled)) throw new Error('dream-learning settled is not an object')
      if (parsed.learned !== undefined && !isPlainObject(parsed.learned)) throw new Error('dream-learning learned is not an object')
      if (parsed.declined !== undefined && !Array.isArray(parsed.declined)) throw new Error('dream-learning declined is not an array')
      saved = {
        version: 1,
        proposals: parsed.proposals ?? {},
        settled: parsed.settled ?? {},
        learned: parsed.learned ?? {},
        declined: parsed.declined ?? [],
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        stuck = error?.message ?? String(error)
        rt.warn?.('ds-bot: unreadable dream-learning state %s: %s', path, stuck)
        if (isWritable() && existsSync(path)) {
          const backup = `${path}.broken-${Date.now()}`
          try {
            copyFileSync(path, backup)
            rt.warn?.('ds-bot: backed up unreadable dream-learning state to %s', backup)
          } catch { /* best-effort backup */ }
        }
      }
      saved = emptyStore()
    }
    return saved
  }

  const trimSettledEntry = (entry, keepSkillContent) => {
    if (!isPlainObject(entry)) return entry
    const { evidenceRefs: _evidenceRefs, ...withoutRefs } = entry
    if (withoutRefs.kind === 'agents') {
      const { content: _content, path: _path, ...rest } = withoutRefs
      return rest
    }
    if (keepSkillContent) return withoutRefs
    const { content: _content, previous: _previous, ...rest } = withoutRefs
    return rest
  }

  function pruneSettled(store) {
    const archived = []
    for (const [id, entry] of Object.entries(store.settled)) {
      if (!isPlainObject(entry) || rt.botOf?.(entry.botId) === undefined) {
        delete store.settled[id]
        continue
      }
      const inCurrent = entry.sessionId === rt.chatOf?.(entry.botId)
      store.settled[id] = trimSettledEntry(entry, inCurrent)
      if (!inCurrent) archived.push([id, entry.settledAt ?? entry.createdAt ?? 0])
    }
    if (archived.length > LEARNING_LIMITS.settledArchiveMax) {
      archived.sort((a, b) => a[1] - b[1])
      for (const [id] of archived.slice(0, archived.length - LEARNING_LIMITS.settledArchiveMax)) {
        delete store.settled[id]
      }
    }
  }

  const hasSavedSecret = (text) => {
    const value = String(text ?? '')
    return value !== '' && typeof rt.redactSecrets === 'function' && rt.redactSecrets(value) !== value
  }
  const containsSecret = text => holdsSecret(text) || hasSavedSecret(text)

  const redactField = (value) => {
    const str = textOf(value)
    if (str === '') return str
    const next = typeof rt.redactSecrets === 'function' ? rt.redactSecrets(str) : str
    return containsSecret(next) ? '[REDACTED]' : next
  }

  const safeBotLabel = (name, id) => {
    const raw = textOf(name)
    if (!raw) return id
    if (!containsSecret(raw)) return raw
    const red = redactField(raw)
    return (!red || red === '[REDACTED]') ? id : red
  }

  const proposalHasExecutableSecret = (p) => {
    if (!isPlainObject(p)) return true
    if (p.kind === 'team-memory') {
      return containsSecret(p.file) || containsSecret(p.name) || containsSecret(p.description) || containsSecret(p.content) || containsSecret(p.why)
    }
    if (p.kind === 'skill') {
      return containsSecret(p.name) || containsSecret(p.description) || containsSecret(p.content) || containsSecret(p.why)
    }
    if (p.kind === 'agents') {
      return containsSecret(p.folder) || containsSecret(p.path) || containsSecret(p.why) || containsSecret(p.content)
        || (Array.isArray(p.edits) && p.edits.some(edit =>
          isPlainObject(edit) && ['old', 'text', 'after', 'why'].some(k => Object.hasOwn(edit, k) && containsSecret(edit[k]))))
    }
    return false
  }

  const sanitizeProposalForView = (entry, { keepEvidenceRefs = false, omitSecretTopic = false } = {}) => {
    if (!isPlainObject(entry)) return entry
    const baseEntry = keepEvidenceRefs ? entry : (() => { const { evidenceRefs: _evidenceRefs, ...rest } = entry; return rest })()
    const topFields = ['name', 'file', 'folder', 'path', 'topic', 'description', 'content', 'why']
    const topDirty = topFields.some(key => Object.hasOwn(baseEntry, key) && containsSecret(baseEntry[key]))
    const filesDirty = Array.isArray(baseEntry.evidenceFiles) && baseEntry.evidenceFiles.some(f => containsSecret(f))
    const editsDirty = Array.isArray(baseEntry.edits) && baseEntry.edits.some(edit =>
      isPlainObject(edit) && ['old', 'text', 'after', 'why'].some(key => Object.hasOwn(edit, key) && containsSecret(edit[key])))
    const prevDirty = isPlainObject(baseEntry.previous)
      && ['name', 'description', 'content'].some(key => Object.hasOwn(baseEntry.previous, key) && containsSecret(baseEntry.previous[key]))
    const botsDirty = Array.isArray(baseEntry.evidenceBots) && baseEntry.evidenceBots.some(b =>
      containsSecret(typeof b === 'string' ? b : b?.name))
    if (!topDirty && !filesDirty && !editsDirty && !prevDirty && !botsDirty) return baseEntry
    const next = { ...baseEntry }
    if (topDirty) {
      for (const key of topFields) {
        if (Object.hasOwn(baseEntry, key) && containsSecret(baseEntry[key])) {
          if (omitSecretTopic && key === 'topic') delete next.topic
          else next[key] = redactField(baseEntry[key])
        }
      }
    }
    if (filesDirty) {
      next.evidenceFiles = baseEntry.evidenceFiles.map(f => (containsSecret(f) ? '[REDACTED]' : f))
    }
    if (editsDirty) {
      next.edits = baseEntry.edits.map(edit => {
        if (!isPlainObject(edit)) return edit
        const patched = { ...edit }
        for (const key of ['old', 'text', 'after', 'why']) {
          if (Object.hasOwn(edit, key) && containsSecret(edit[key])) patched[key] = redactField(edit[key])
        }
        return patched
      })
    }
    if (prevDirty) {
      const patched = { ...baseEntry.previous }
      for (const key of ['name', 'description', 'content']) {
        if (Object.hasOwn(baseEntry.previous, key) && containsSecret(baseEntry.previous[key])) patched[key] = redactField(baseEntry.previous[key])
      }
      next.previous = patched
    }
    if (botsDirty) {
      next.evidenceBots = baseEntry.evidenceBots.map(b => {
        if (typeof b === 'string') return containsSecret(b) ? redactField(b) : b
        if (isPlainObject(b) && containsSecret(b.name)) return { ...b, name: safeBotLabel(b.name, b.id) }
        return b
      })
    }
    return next
  }

  const sanitizeDeclinedEntry = (entry) => {
    if (!isPlainObject(entry)) return entry
    const next = { ...entry }
    if (Object.hasOwn(next, 'topic') && containsSecret(next.topic)) delete next.topic
    for (const key of ['name', 'description', 'file', 'folder']) {
      if (Object.hasOwn(next, key) && containsSecret(next[key])) next[key] = redactField(next[key])
    }
    if (Array.isArray(next.edits)) {
      next.edits = next.edits.map((edit) => {
        if (!isPlainObject(edit)) return edit
        const patched = { ...edit }
        for (const key of ['text', 'old']) {
          if (Object.hasOwn(patched, key) && containsSecret(patched[key])) patched[key] = redactField(patched[key])
        }
        return patched
      })
    }
    return next
  }

  const sanitizeStoreForPersist = (rawStore) => {
    if (!isPlainObject(rawStore)) return rawStore
    const proposals = {}
    if (isPlainObject(rawStore.proposals)) {
      for (const [id, entry] of Object.entries(rawStore.proposals)) {
        if (proposalHasExecutableSecret(entry)) continue
        const next = { ...entry }
        if (Object.hasOwn(next, 'topic') && containsSecret(next.topic)) delete next.topic
        if (isPlainObject(next.previous) && ['name', 'description', 'content'].some(k => Object.hasOwn(next.previous, k) && containsSecret(next.previous[k]))) {
          delete next.previous
        }
        if (next.kind === 'skill' && Array.isArray(next.evidenceFiles)) {
          const liveSkill = liveSkillStatus(next)
          if (!liveSkill.ok) continue
          next.evidenceFiles = liveSkill.files
          next.evidenceCount = liveSkill.sourceCount
        } else if (Array.isArray(next.evidenceFiles)) {
          const hadFiles = next.evidenceFiles.length > 0
          next.evidenceFiles = next.evidenceFiles.filter(f => !containsSecret(f))
          if (hadFiles && next.evidenceFiles.length === 0) continue
        }
        if (next.kind === 'team-memory') {
          if (Array.isArray(next.evidenceRefs)) {
            const safeRefs = next.evidenceRefs.filter(r => !containsSecret(r?.file) && !containsSecret(r?.botId))
            const live = liveTeamStatus({ ...next, evidenceRefs: safeRefs })
            if (!live.ok) continue
            next.evidenceRefs = safeRefs
            next.evidenceBots = live.bots
            next.evidenceCount = live.rootSourceCount
          }
          if (Array.isArray(next.evidenceBots)) {
            next.evidenceBots = next.evidenceBots.map(b => (isPlainObject(b) ? { ...b, name: safeBotLabel(b.name, b.id) } : b))
          }
        }
        proposals[id] = next
      }
    }
    const declined = Array.isArray(rawStore.declined)
      ? rawStore.declined.map(sanitizeDeclinedEntry)
      : []
    const settled = {}
    if (isPlainObject(rawStore.settled)) {
      for (const [id, entry] of Object.entries(rawStore.settled)) {
        settled[id] = sanitizeProposalForView(entry, { keepEvidenceRefs: false, omitSecretTopic: true })
      }
    }
    return { ...rawStore, proposals, declined, settled }
  }

  const persist = () => {
    if (stopped || !isWritable()) return writing
    if (stuck !== undefined) {
      if (!warnedStuck) {
        warnedStuck = true
        rt.warn?.('ds-bot: refusing to overwrite unreadable dream-learning state %s (%s)', statePath(), stuck)
      }
      return writing
    }
    const path = statePath()
    const text = JSON.stringify(sanitizeStoreForPersist(data()), null, 1)
    writing = writing.then(async () => {
      await mkdir(dirname(path), { recursive: true })
      const temp = `${path}.${process.pid}.${randomUUID()}.tmp`
      try {
        await writeFileFlushed(temp, text, 'utf8')
        await replaceFile(temp, path)
      } catch (error) {
        await unlink(temp).catch(() => {})
        throw error
      }
    }).catch(error => rt.warn?.('ds-bot: saving dream-learning state failed: %s', error?.message ?? error))
    return writing
  }

  const savedItemsOf = () => rt.state?.capabilities?.items ?? {}
  const skillsOf = () => Object.fromEntries(Object.entries(savedItemsOf()).filter(([, item]) => item?.kind === 'skill'))
  const learnedOf = (bot) => {
    const skills = skillsOf()
    const raw = data().learned[bot.id]
    return [...new Set((Array.isArray(raw) ? raw : []).filter(name => Object.hasOwn(skills, name)))]
  }
  const canEditSkill = (name, bot) => {
    const savedItems = savedItemsOf()
    const allowed = canBotEditCapability({
      isMain: id => rt.isMain?.(id) === true,
      bots: rt.state?.bots,
      savedItems,
    }, name, bot.id)
    if (!allowed) return false
    return true
  }

  const realOrRaw = async (raw) => {
    if (typeof raw !== 'string' || raw.trim() === '') return undefined
    if (typeof rt.real === 'function') return rt.real(raw)
    return raw
  }

  async function resolveAllowedAgentsFolder(bot) {
    if (typeof bot?.workDir !== 'string' || bot.workDir.trim() === '') return undefined
    let folder
    try {
      folder = await realOrRaw(bot.workDir)
      if (typeof folder !== 'string' || folder.trim() === '') return undefined
      await rt.workFolder?.(folder)
      return folder
    } catch {
      return undefined
    }
  }

  async function readAgentsFile(folder) {
    const path = join(folder, 'AGENTS.md')
    try {
      const content = await readFile(path, 'utf8')
      return content.length <= LEARNING_LIMITS.agentsFileMax ? { exists: true, content } : { tooLarge: true }
    } catch (error) {
      if (error?.code === 'ENOENT') return { exists: false, content: undefined }
      throw error
    }
  }

  async function agentsPreview(folder) {
    const path = join(folder, 'AGENTS.md')
    let fh
    try {
      fh = await open(path, 'r')
      const buf = Buffer.alloc(LEARNING_LIMITS.skillAgentsContextMax * 4)
      const { bytesRead } = await fh.read(buf, 0, buf.length, 0)
      return bytesRead > 0 ? buf.subarray(0, bytesRead).toString('utf8') : undefined
    } catch {
      return undefined
    } finally {
      await fh?.close().catch(() => {})
    }
  }

  const hasLiveEligibleEvidenceBots = (evidenceBots) => {
    const valid = new Set()
    for (const entry of Array.isArray(evidenceBots) ? evidenceBots : []) {
      const id = typeof entry === 'string' ? entry : entry?.id
      if (typeof id !== 'string' || id === '' || isWorkerSession(id) || rt.deletingBots?.has?.(id) === true) continue
      const bot = rt.botOf?.(id)
      if (!bot || bot.externalAccess === true) continue
      valid.add(id)
    }
    return valid.size >= 2
  }

  const liveSkillStatus = (p) => {
    if (!Array.isArray(p.evidenceFiles)) {
      return { ok: true, legacy: true, files: undefined, sourceCount: p.evidenceCount ?? 0 }
    }
    const safeFiles = p.evidenceFiles
      .filter(f => typeof f === 'string' && f.trim() !== '' && !containsSecret(f))
      .map(f => f.trim())
    if (safeFiles.length === 0) return { ok: false, files: [], sourceCount: 0 }
    if (typeof rt.externalMemoryBridge?.inspectLiveSkillEvidence === 'function') {
      return rt.externalMemoryBridge.inspectLiveSkillEvidence(p.botId, safeFiles)
    }
    return { ok: true, files: safeFiles, sourceCount: p.evidenceCount ?? safeFiles.length }
  }

  const liveTeamStatus = (p) => {
    if (!hasLiveEligibleEvidenceBots(p.evidenceBots)) return { ok: false }
    if (Array.isArray(p.evidenceRefs)) {
      const safeRefs = p.evidenceRefs.filter(r => !containsSecret(r?.file) && !containsSecret(r?.botId))
      if (safeRefs.length < 2) return { ok: false }
      if (typeof rt.externalMemoryBridge?.inspectLiveTeamEvidence === 'function') {
        return rt.externalMemoryBridge.inspectLiveTeamEvidence(safeRefs)
      }
      return { ok: false }
    }
    const liveBots = []
    const seen = new Set()
    for (const entry of Array.isArray(p.evidenceBots) ? p.evidenceBots : []) {
      const id = typeof entry === 'string' ? entry : entry?.id
      if (!id || seen.has(id) || isWorkerSession(id) || rt.deletingBots?.has?.(id) === true) continue
      const b = rt.botOf?.(id)
      if (!b || b.externalAccess === true) continue
      seen.add(id)
      liveBots.push({ id, name: safeBotLabel(b.name, id) })
    }
    return liveBots.length >= 2
      ? { ok: true, bots: liveBots, rootSourceCount: p.evidenceCount ?? liveBots.length }
      : { ok: false }
  }

  const isVisiblePending = (p) => {
    if (!isPlainObject(p)) return false
    const bot = rt.botOf?.(p.botId)
    if (!bot || bot.externalAccess === true) return false
    if (proposalHasExecutableSecret(p)) return false
    if (p.kind === 'skill') {
      if (!liveSkillStatus(p).ok) return false
    }
    if (p.kind === 'team-memory') {
      if (!liveTeamStatus(p).ok) return false
    }
    return true
  }

  const teamProposalSameTopic = (a, b) => {
    if (!a || !b) return false
    if (a.file && b.file && a.file === b.file) return true
    const topicA = squash(a.topic)
    const topicB = squash(b.topic)
    if (topicA !== '' && topicA === topicB) return true
    const nameA = squash(a.name)
    const nameB = squash(b.name)
    if (nameA !== '' && nameB !== '' && (nameA === nameB || nameA === topicB || topicA === nameB)) return true
    return false
  }

  const pendingFor = botId => Object.values(data().proposals).filter(entry => entry?.botId === botId && isVisiblePending(entry))
  const openTeamProposals = () => {
    const visible = Object.values(data().proposals)
      .filter(entry => entry?.kind === 'team-memory' && isVisiblePending(entry))
      .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
    const unique = []
    for (const entry of visible) {
      if (!unique.some(kept => teamProposalSameTopic(kept, entry))) unique.push(entry)
    }
    return unique
  }
  const isLivePendingProposal = p =>
    isPlainObject(p) && typeof p.id === 'string' && Object.hasOwn(data().proposals, p.id) && data().proposals[p.id] === p
  const isSupersededByNewerTeamProposal = p =>
    p?.kind === 'team-memory'
    && openTeamProposals().some(entry => entry.id !== p.id && teamProposalSameTopic(entry, p))
  const assertTeamProposalCanCommit = (proposal) => {
    if (!isLivePendingProposal(proposal) || isSupersededByNewerTeamProposal(proposal)) {
      throw Object.assign(new Error('This proposal is no longer open'), { code: 'bot/stale', superseded: true })
    }
    if (proposalHasExecutableSecret(proposal)) {
      throw new Error('This team memory proposal looks like it holds a secret')
    }
    if (isTeamMemoryDeclined({ file: proposal.file, name: proposal.name, topic: proposal.topic })) {
      throw Object.assign(new Error('This proposal is no longer open'), { code: 'bot/stale', superseded: true })
    }
  }
  const isDeclinedForBot = (entry, botId) => entry && (entry.botId === undefined || entry.botId === botId)
  const REDACTED_KEY = squash('[REDACTED]')

  function isSkillDeclined(botId, { name, topic }) {
    const nameKey = squash(name)
    const topicKey = squash(topic)
    return data().declined.some(entry => {
      if (!isDeclinedForBot(entry, botId) || entry.kind === 'agents' || entry.kind === 'team-memory') return false
      const entryName = squash(entry.name)
      const entryTopic = squash(entry.topic)
      if (nameKey !== '' && ((entryName !== REDACTED_KEY && entryName === nameKey) || (entryTopic !== REDACTED_KEY && entryTopic === nameKey))) return true
      if (topicKey !== '' && ((entryTopic !== REDACTED_KEY && entryTopic === topicKey) || (entryName !== REDACTED_KEY && entryName === topicKey))) return true
      return false
    })
  }

  function isTeamMemoryDeclined({ file, name, topic }) {
    const fileKey = squash(file)
    const nameKey = squash(name)
    const topicKey = squash(topic)
    return data().declined.some(entry => {
      if (!entry || entry.kind !== 'team-memory') return false
      const entryFile = squash(entry.file)
      const entryName = squash(entry.name)
      const entryTopic = squash(entry.topic)
      if (fileKey !== '' && entryFile !== REDACTED_KEY && entryFile === fileKey) return true
      if (nameKey !== '' && ((entryName !== REDACTED_KEY && entryName === nameKey) || (entryTopic !== REDACTED_KEY && entryTopic === nameKey))) return true
      if (topicKey !== '' && ((entryTopic !== REDACTED_KEY && entryTopic === topicKey) || (entryName !== REDACTED_KEY && entryName === topicKey))) return true
      return false
    })
  }

  function isAgentsDeclined(botId, folder, { topic, edits }) {
    const topicKey = squash(topic)
    const sig = edits ? editSignature(edits) : undefined
    return data().declined.some(entry => {
      if (!isDeclinedForBot(entry, botId) || entry.kind !== 'agents' || entry.folder !== folder) return false
      const entryTopic = squash(entry.topic)
      if (topicKey !== '' && entryTopic !== REDACTED_KEY && entryTopic === topicKey) return true
      if (sig !== undefined && editSignature(entry.edits) === sig) return true
      return false
    })
  }

  function resolveReviewRoute() {
    const route = splitRef(rt.state?.prefs?.memoryReviewModel)
    return route?.model && !rt.isLocalAgentRoute?.(route.provider) ? route : undefined
  }

  function validateSkillCandidate(raw, bot, fallbackTopic) {
    if (!isPlainObject(raw) || raw.propose === false || raw.action === 'none') return undefined
    const action = raw.action
    if (action !== 'create' && action !== 'update') return { problem: `unknown action ${String(action)}` }
    let name
    try {
      name = validateCapabilityName(raw.name)
    } catch (error) {
      return { problem: error.message }
    }
    const description = textOf(raw.description).trim()
    const content = textOf(raw.content).trim()
    const why = clip(textOf(raw.why).trim(), LEARNING_LIMITS.whyMax)
    if (description === '' || description.length > LEARNING_LIMITS.descriptionMax) {
      return { problem: `the description must have 1 to ${LEARNING_LIMITS.descriptionMax} characters` }
    }
    if (content === '' || content.length > LEARNING_LIMITS.contentMax) {
      return { problem: `the content must have 1 to ${LEARNING_LIMITS.contentMax} characters` }
    }
    if (containsSecret(name) || containsSecret(description) || containsSecret(content) || containsSecret(why)) {
      return { problem: 'it looks like it holds a secret' }
    }
    if (Object.hasOwn(BUILTIN_CAPABILITIES, name)) {
      return { problem: `${name} is a built-in DK Bots capability` }
    }
    if (isSkillDeclined(bot.id, { name, topic: fallbackTopic })) {
      return { problem: `${name} was previously declined` }
    }
    if (pendingFor(bot.id).some(entry => entry.kind === 'skill' && entry.name === name)) {
      return { problem: `${name} already has a pending proposal` }
    }
    const savedItems = savedItemsOf()
    const skills = skillsOf()
    const learned = learnedOf(bot)
    if (!learned.includes(name) && learned.length >= LEARNING_LIMITS.learnedMax) {
      return { problem: `the Bot already keeps ${LEARNING_LIMITS.learnedMax} learned skills` }
    }
    if (action === 'create') {
      if (Object.hasOwn(savedItems, name)) return { problem: `${name} already exists` }
      return { action, name, description, content, why }
    }
    const existing = Object.hasOwn(skills, name) ? skills[name] : undefined
    if (existing === undefined || existing.kind !== 'skill') return { problem: `${name} does not exist as a skill` }
    if (!canEditSkill(name, bot)) return { problem: `this Bot is not allowed to change ${name}` }
    if (existing.content.trim() === content && existing.description.trim() === description) {
      return { problem: 'the update changes nothing' }
    }
    return {
      action,
      name,
      description,
      content,
      why,
      previous: { description: existing.description, content: existing.content },
      base: hashOf(`${existing.description}\n${existing.content}`),
    }
  }

  function validateAgentsCandidate(raw, folder, current, botId, fallbackTopic) {
    if (!isPlainObject(raw) || raw.propose === false || raw.action === 'none') return undefined
    if (!Array.isArray(raw.edits) || raw.edits.length < 1 || raw.edits.length > LEARNING_LIMITS.agentsEditsMax) {
      return { problem: `an edit needs 1 to ${LEARNING_LIMITS.agentsEditsMax} changes` }
    }
    const why = clip(textOf(raw.why).trim(), LEARNING_LIMITS.whyMax)
    if (containsSecret(why)) return { problem: 'it looks like it holds a secret' }
    const initial = current ?? ''
    let result = initial
    const normalizedEdits = []
    for (const edit of raw.edits) {
      if (!isPlainObject(edit) || !['add', 'replace', 'remove'].includes(edit.op)) {
        return { problem: 'unknown edit operation' }
      }
      const text = textOf(edit.text)
      const old = textOf(edit.old)
      const after = textOf(edit.after)
      const editWhy = clip(textOf(edit.why).trim(), LEARNING_LIMITS.whyMax)
      if (edit.op !== 'remove' && text.trim() === '') return { problem: 'an add or replacement needs text' }
      if (text.length > LEARNING_LIMITS.agentsEditMax) {
        return { problem: `edit text must have at most ${LEARNING_LIMITS.agentsEditMax} characters` }
      }
      if (containsSecret(old) || containsSecret(text) || containsSecret(after) || containsSecret(editWhy)) {
        return { problem: 'it looks like it holds a secret' }
      }
      const lines = lineBlock(result)
      if (edit.op === 'add') {
        if (edit.after !== undefined && typeof edit.after !== 'string') return { problem: 'an add anchor must be a string' }
        if (current === undefined && after !== '') return { problem: 'a new AGENTS.md can only add at the end' }
        if (after !== '' && (after.includes('\n') || occurrences(lines, [after]).length !== 1)) {
          return { problem: 'the add anchor must be one exact whole line' }
        }
      } else {
        if (current === undefined) return { problem: 'a new AGENTS.md can only add lines' }
        if (old === '' || old.startsWith('\n') || old.endsWith('\n') || occurrences(lines, lineBlock(old)).length !== 1) {
          return { problem: 'the old text must occur exactly once as whole lines' }
        }
      }
      const normalized = {
        op: edit.op,
        ...(edit.op === 'add' ? { after } : {}),
        old,
        text,
        why: editWhy,
      }
      result = applyEdits(result, [normalized])
      normalizedEdits.push(normalized)
    }
    if (result.length > LEARNING_LIMITS.agentsFileMax) return { problem: 'the resulting AGENTS.md is too large' }
    if (result === initial) return { problem: 'the edits change nothing' }
    if (containsSecret(result)) return { problem: 'the resulting AGENTS.md looks like it holds a secret' }
    if (isAgentsDeclined(botId, folder, { topic: fallbackTopic, edits: normalizedEdits })) {
      return { problem: 'these AGENTS.md edits were previously declined' }
    }
    return { edits: normalizedEdits, content: result, why }
  }

  const eligibleSkillTeammates = (creatorBotId) => {
    const bots = rt.state?.bots ?? {}
    return Object.values(bots)
      .filter(candidate =>
        candidate
        && typeof candidate.id === 'string'
        && candidate.id !== creatorBotId
        && rt.botOf?.(candidate.id) !== undefined
        && candidate.externalAccess !== true
        && !isWorkerSession(candidate.id)
        && rt.deletingBots?.has?.(candidate.id) !== true)
      .map((candidate) => {
        const rawName = candidate.name || candidate.id
        const safeName = containsSecret(rawName) ? redactField(rawName) : rawName
        const safeRole = candidate.role ? (containsSecret(candidate.role) ? redactField(candidate.role) : candidate.role) : ''
        return {
          id: candidate.id,
          name: safeName,
          ...(safeRole ? { role: safeRole } : {}),
        }
      })
  }

  function validateTeamMemoryCandidate(raw, teamMemories, fallbackTopic) {
    if (!isPlainObject(raw) || raw.propose === false || raw.action === 'none') return undefined
    const type = textOf(raw.type).trim().toLowerCase()
    if (type !== 'user' && type !== 'feedback') return { problem: `invalid team memory type ${String(raw.type)}` }
    const file = textOf(raw.file).trim().toLowerCase()
    if (!TEAM_MEMORY_FILE_RE.test(file)) return { problem: `invalid team memory filename ${file}` }
    const name = textOf(raw.name).trim()
    const description = textOf(raw.description).trim().slice(0, LEARNING_LIMITS.teamMemoryDescriptionMax)
    const content = textOf(raw.content).trim()
    const why = clip(textOf(raw.why).trim(), LEARNING_LIMITS.whyMax)
    if (name === '' || description === '' || content === '' || content.length > LEARNING_LIMITS.contentMax) {
      return { problem: 'team memory name, description, and bounded content are required' }
    }
    if (containsSecret(file) || containsSecret(name) || containsSecret(description) || containsSecret(content) || containsSecret(why)) {
      return { problem: 'it looks like it holds a secret' }
    }
    if (isTeamMemoryDeclined({ file, name, topic: fallbackTopic })) {
      return { problem: `${file} was previously declined` }
    }
    if (openTeamProposals().some(entry => teamProposalSameTopic(entry, { file, name, topic: fallbackTopic }))) {
      return { problem: `${file} already has a pending team memory proposal` }
    }
    const existing = (Array.isArray(teamMemories) ? teamMemories : []).find(m => m?.file === file)
    if (existing?.pinned === true) return { problem: `${file} is pinned in team memory` }
    if (existing?.holdsSecret === true || (existing && (containsSecret(existing.name) || containsSecret(existing.description) || containsSecret(existing.content)))) {
      return { problem: `${file} holds protected content and cannot be updated automatically` }
    }
    if (existing) {
      if (String(existing.content ?? '').trim() === content && String(existing.description ?? '').trim() === description) {
        return { problem: 'the update changes nothing' }
      }
      return {
        action: 'update',
        file,
        memoryType: type,
        name,
        description,
        content,
        why,
        previous: {
          type: existing.type,
          name: existing.name,
          description: existing.description,
          content: existing.content,
        },
        base: hashOf(`${existing.type}\n${existing.name}\n${existing.description}\n${existing.content}`),
      }
    }
    return {
      action: 'create',
      file,
      memoryType: type,
      name,
      description,
      content,
      why,
      base: hashOf(''),
    }
  }

  async function synthesizeSkill(bot, hint, { summary, memoryLines, reviewRoute, evidence }) {
    if (isSkillDeclined(bot.id, { topic: hint.topic })) return undefined
    const skills = skillsOf()
    const learned = learnedOf(bot)
    const updatable = learned.filter(name => canEditSkill(name, bot))
    const folder = await resolveAllowedAgentsFolder(bot)
    const rawAgentsMd = folder ? await agentsPreview(folder) : undefined
    if (containsSecret(hint.topic) || containsSecret(hint.rationale)) return undefined
    const safeLearned = updatable
      .map(name => skills[name])
      .filter(skill => skill && !containsSecret(`${skill.name}\n${skill.description}\n${skill.content}`))
    const library = Object.values(skills)
      .filter(item => !updatable.includes(item.name))
      .filter(item => !containsSecret(`${item.name}\n${item.description}\n${item.content ?? ''}`))
      .map(item => ({ name: item.name, description: item.description }))
    const redactedAgentsMd = typeof rawAgentsMd === 'string' && typeof rt.redactSecrets === 'function'
      ? rt.redactSecrets(rawAgentsMd)
      : rawAgentsMd
    const agentsMd = typeof redactedAgentsMd === 'string' && !containsSecret(redactedAgentsMd)
      ? redactedAgentsMd
      : undefined
    const liveMemoryLines = (Array.isArray(memoryLines) ? memoryLines : []).filter(line => !containsSecret(line))
    const redactedSummary = typeof rt.redactSecrets === 'function' ? rt.redactSecrets(textOf(summary)) : textOf(summary)
    const liveSummary = containsSecret(redactedSummary) ? '' : redactedSummary
    let liveEvidence = evidence
    if (evidence) {
      const safeRecords = (Array.isArray(evidence.records) ? evidence.records : []).filter(r =>
        !containsSecret(`${r.file ?? ''}\n${r.workspace ?? ''}\n${r.name ?? ''}\n${r.description ?? ''}\n${r.content ?? ''}`))
      const safeSources = [...new Set(safeRecords.flatMap(r => (Array.isArray(r.sources) ? r.sources : [])).filter(s => typeof s === 'string' && s.trim() !== ''))]
      if (safeRecords.length === 0 || safeSources.length < 2) return undefined
      liveEvidence = { records: safeRecords, sources: safeSources }
    }
    const declined = data().declined.filter(entry =>
      isDeclinedForBot(entry, bot.id)
      && entry.kind !== 'agents'
      && entry.kind !== 'team-memory'
      && !containsSecret(`${entry.name ?? ''}\n${entry.topic ?? ''}\n${entry.description ?? ''}`))
    const safeBot = {
      ...bot,
      name: containsSecret(bot.name) ? bot.id : (bot.name ?? bot.id),
      role: bot.role && !containsSecret(bot.role) ? bot.role : '',
    }
    const prompt = skillPrompt({
      bot: safeBot,
      summary: liveSummary,
      hint,
      memoryLines: liveMemoryLines,
      evidence: liveEvidence,
      learned: safeLearned,
      library,
      declined,
      agentsMd,
    })
    const reply = await rt.botShot(
      bot,
      skillSystem(),
      prompt,
      { sessionId: rt.chatOf?.(bot.id) ?? bot.id, kind: 'learning', purpose: 'learning', cacheKey: `dream-learn-skill:${bot.id}` },
      { reviewRoute },
    )
    const parsed = parseJson(reply)
    const checked = validateSkillCandidate(parsed, bot, hint.topic)
    if (checked === undefined) return undefined
    if (checked.problem) {
      rt.warn?.('ds-bot: dream skill proposal for %s rejected: %s', bot.name ?? bot.id, checked.problem)
      return undefined
    }
    return {
      id: randomUUID(),
      kind: 'skill',
      action: checked.action,
      botId: bot.id,
      name: checked.name,
      description: checked.description,
      content: checked.content,
      ...(checked.previous ? { previous: checked.previous, base: checked.base } : {}),
      ...(liveEvidence?.sources?.length ? { evidenceCount: liveEvidence.sources.length, evidenceFiles: liveEvidence.records.map(r => r.file) } : {}),
      why: checked.why || hint.rationale,
      ...(hint.topic ? { topic: hint.topic } : {}),
      source: 'auto-dream',
      createdAt: Date.now(),
    }
  }

  async function synthesizeTeamMemory(bot, cluster, teamMemories, reviewRoute) {
    if (!Array.isArray(cluster?.entries) || cluster.entries.length < 2) return undefined
    if (containsSecret(cluster.topic) || containsSecret(cluster.suggestedFile)) return undefined
    if (isTeamMemoryDeclined({ file: cluster.suggestedFile, topic: cluster.topic })) return undefined
    const openTeam = openTeamProposals()
    if (openTeam.some(entry => teamProposalSameTopic(entry, { file: cluster.suggestedFile, topic: cluster.topic }))) {
      return undefined
    }
    const safeEntries = cluster.entries
      .filter(e =>
        !containsSecret(`${e.memory?.file ?? ''}\n${e.memory?.workspace ?? ''}\n${e.memory?.name ?? ''}\n${e.memory?.description ?? ''}\n${e.memory?.content ?? ''}`))
      .map(e => ({
        ...e,
        botName: containsSecret(e.botName) ? e.botId : (e.botName || e.botId),
      }))
    const checkedCluster = verifyCorroboratedEvidenceRecords(safeEntries)
    if (!checkedCluster.ok) return undefined
    const liveCluster = {
      ...cluster,
      entries: safeEntries,
      bots: checkedCluster.bots,
      evidenceRefs: checkedCluster.refs,
      rootSourceCount: checkedCluster.rootSourceCount,
    }
    const evidenceText = teamMemoryEvidenceText(liveCluster)
    if (evidenceText === '') return undefined
    const declined = data().declined.filter(entry =>
      entry?.kind === 'team-memory'
      && !containsSecret(`${entry.file ?? ''}\n${entry.topic ?? ''}\n${entry.name ?? ''}`))
    const prompt = teamMemoryPrompt({ cluster: liveCluster, evidenceText, teamMemories, declined, secretCheck: containsSecret })
    const reply = await rt.botShot(
      bot,
      teamMemorySystem(),
      prompt,
      { sessionId: rt.chatOf?.(bot.id) ?? bot.id, kind: 'learning', purpose: 'learning', cacheKey: `dream-learn-team:${bot.id}` },
      { reviewRoute },
    )
    const parsed = parseJson(reply)
    const checked = validateTeamMemoryCandidate(parsed, teamMemories, liveCluster.topic)
    if (checked === undefined) return undefined
    if (checked.problem) {
      rt.warn?.('ds-bot: dream team memory proposal for %s rejected: %s', bot.name ?? bot.id, checked.problem)
      return undefined
    }
    return {
      id: randomUUID(),
      kind: 'team-memory',
      action: checked.action,
      botId: bot.id,
      file: checked.file,
      memoryType: checked.memoryType,
      name: checked.name,
      description: checked.description,
      content: checked.content,
      ...(checked.previous ? { previous: checked.previous } : {}),
      base: checked.base,
      evidenceBots: liveCluster.bots,
      evidenceRefs: liveCluster.evidenceRefs,
      evidenceCount: liveCluster.rootSourceCount,
      topic: liveCluster.topic,
      why: checked.why || 'Corroborated across multiple internal Bots on independent tasks.',
      source: 'auto-dream',
      createdAt: Date.now(),
    }
  }

  async function synthesizeAgents(bot, hint, { summary, memoryLines, reviewRoute }) {
    const folder = await resolveAllowedAgentsFolder(bot)
    if (folder === undefined) return undefined
    if (containsSecret(folder)) return undefined
    if (pendingFor(bot.id).some(entry => entry.kind === 'agents' && entry.folder === folder)) return undefined
    if (isAgentsDeclined(bot.id, folder, { topic: hint.topic })) return undefined
    const file = await readAgentsFile(folder)
    if (file.tooLarge) return undefined
    if (containsSecret(folder) || containsSecret(hint.topic) || containsSecret(hint.rationale)) return undefined
    if (file.content !== undefined && containsSecret(file.content)) return undefined
    const liveMemoryLines = (Array.isArray(memoryLines) ? memoryLines : []).filter(line => !containsSecret(line))
    const redactedSummary = typeof rt.redactSecrets === 'function' ? rt.redactSecrets(textOf(summary)) : textOf(summary)
    const liveSummary = containsSecret(redactedSummary) ? '' : redactedSummary
    const declined = data().declined.filter(entry =>
      isDeclinedForBot(entry, bot.id)
      && entry.kind === 'agents'
      && entry.folder === folder
      && !containsSecret(entry.topic)
      && !(Array.isArray(entry.edits) && entry.edits.some(edit =>
        containsSecret(edit?.old) || containsSecret(edit?.text) || containsSecret(edit?.after) || containsSecret(edit?.why))))
    const prompt = agentsPrompt({
      folder,
      current: file.content,
      summary: liveSummary,
      hint,
      memoryLines: liveMemoryLines,
      declined,
    })
    const reply = await rt.botShot(
      bot,
      agentsSystem(),
      prompt,
      { sessionId: rt.chatOf?.(bot.id) ?? bot.id, kind: 'learning', purpose: 'learning', cacheKey: `dream-learn-agents:${bot.id}` },
      { reviewRoute },
    )
    const parsed = parseJson(reply)
    const checked = validateAgentsCandidate(parsed, folder, file.content, bot.id, hint.topic)
    if (checked === undefined) return undefined
    if (checked.problem) {
      rt.warn?.('ds-bot: dream AGENTS.md proposal for %s rejected: %s', bot.name ?? bot.id, checked.problem)
      return undefined
    }
    return {
      id: randomUUID(),
      kind: 'agents',
      botId: bot.id,
      folder,
      path: join(folder, 'AGENTS.md'),
      exists: file.exists,
      base: hashOf(file.content ?? ''),
      edits: checked.edits,
      content: checked.content,
      why: checked.why || hint.rationale,
      ...(hint.topic ? { topic: hint.topic } : {}),
      source: 'auto-dream',
      createdAt: Date.now(),
    }
  }

  const isExternalEventSession = (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId === '') return false
    if (rt.externalOwners?.has?.(sessionId) === true || rt.externalPastOwners?.has?.(sessionId) === true) return true
    const ownership = resolveSessionOwnership(rt, sessionId)
    if (ownership.kind === 'external' || ownership.externalRole !== undefined || ownership.threadId !== undefined) return true
    try {
      const db = typeof rt.existingCoordDb === 'function'
        ? rt.existingCoordDb()
        : (rt.coordDb && !rt.coordDb.isClosed?.() ? rt.coordDb : null)
      const work = db?.getWorkBySessionId?.(sessionId)
      if (work && isExternalWork(rt, work)) return true
    } catch {
      // Fail safe without throwing when coordDb is unavailable
    }
    return false
  }

  const verifyLiveTeamCorroboration = (proposal, snapshot) => {
    if (!hasLiveEligibleEvidenceBots(proposal.evidenceBots)) return { ok: false, refs: [] }
    const matchedEntries = []
    if (Array.isArray(proposal.evidenceRefs)) {
      const safeRefs = proposal.evidenceRefs.filter(r => !containsSecret(r?.file) && !containsSecret(r?.botId))
      if (safeRefs.length < 2) return { ok: false, refs: [] }
      const botsById = new Map((Array.isArray(snapshot?.bots) ? snapshot.bots : []).filter(Boolean).map(e => [e.botId, e]))
      for (const ref of safeRefs) {
        const bid = typeof ref?.botId === 'string' ? ref.botId : ''
        if (!bid || isWorkerSession(bid) || rt.deletingBots?.has?.(bid) === true) continue
        const bot = rt.botOf?.(bid)
        if (!bot || bot.externalAccess === true) continue
        const entry = botsById.get(bid)
        if (!entry) continue
        const peer = (Array.isArray(entry.memories) ? entry.memories : []).find(
          candidate => candidate
            && candidate.file === ref.file
            && candidate.type === ref.type
            && !candidate.workspace
            && Array.isArray(candidate.sources) && candidate.sources.length >= 1
            && memoryEvidenceDigest(candidate) === ref.digest,
        )
        if (!peer) continue
        matchedEntries.push({ botId: bid, botName: safeBotLabel(bot.name, bid), memory: peer })
      }
      return verifyCorroboratedEvidenceRecords(matchedEntries)
    }
    const allowedIds = new Set(
      (Array.isArray(proposal.evidenceBots) ? proposal.evidenceBots : [])
        .map(entry => (typeof entry === 'string' ? entry : entry?.id))
        .filter(id => typeof id === 'string' && id !== ''),
    )
    const probe = {
      file: proposal.file,
      type: proposal.memoryType,
      name: proposal.topic || proposal.name,
      description: proposal.description,
      content: proposal.content,
    }
    for (const entry of Array.isArray(snapshot?.bots) ? snapshot.bots : []) {
      if (!entry || !allowedIds.has(entry.botId)) continue
      const bot = rt.botOf?.(entry.botId)
      if (!bot || bot.externalAccess === true || rt.deletingBots?.has?.(entry.botId) === true) continue
      const peer = (Array.isArray(entry.memories) ? entry.memories : []).find(
        candidate => memoriesCorroborate(probe, candidate) || memoriesCorroborate({ ...probe, name: proposal.name }, candidate),
      )
      if (!peer) continue
      matchedEntries.push({ botId: entry.botId, botName: safeBotLabel(bot.name || entry.name, entry.botId), memory: peer })
    }
    return verifyCorroboratedEvidenceRecords(matchedEntries)
  }

  const pruneStaleProposals = (store) => {
    let changed = false
    for (const [id, entry] of Object.entries(store.proposals)) {
      if (!isPlainObject(entry)) {
        delete store.proposals[id]
        changed = true
        continue
      }
      if (!rt.botOf?.(entry.botId) || rt.deletingBots?.has?.(entry.botId) === true || proposalHasExecutableSecret(entry)) {
        delete store.proposals[id]
        changed = true
        continue
      }
      if (entry.kind === 'skill' && Array.isArray(entry.evidenceFiles)) {
        const liveSkill = liveSkillStatus(entry)
        if (!liveSkill.ok) {
          delete store.proposals[id]
          changed = true
          continue
        }
        if (liveSkill.files.length !== entry.evidenceFiles.length || liveSkill.sourceCount !== entry.evidenceCount) {
          entry.evidenceFiles = liveSkill.files
          entry.evidenceCount = liveSkill.sourceCount
          changed = true
        }
      }
      if (entry.kind === 'team-memory') {
        if (Array.isArray(entry.evidenceRefs)) {
          const safeRefs = entry.evidenceRefs.filter(r => !containsSecret(r?.file) && !containsSecret(r?.botId))
          const live = liveTeamStatus({ ...entry, evidenceRefs: safeRefs })
          if (!live.ok) {
            delete store.proposals[id]
            changed = true
            continue
          }
          const refsChanged = safeRefs.length !== entry.evidenceRefs.length
          const botsChanged = JSON.stringify(entry.evidenceBots) !== JSON.stringify(live.bots)
          const countChanged = entry.evidenceCount !== live.rootSourceCount
          if (refsChanged || botsChanged || countChanged) {
            entry.evidenceRefs = safeRefs
            entry.evidenceBots = live.bots
            entry.evidenceCount = live.rootSourceCount
            changed = true
          }
        }
        const alive = new Set()
        for (const ev of Array.isArray(entry.evidenceBots) ? entry.evidenceBots : []) {
          const bid = typeof ev === 'string' ? ev : ev?.id
          if (bid && !isWorkerSession(bid) && rt.deletingBots?.has?.(bid) !== true && rt.botOf?.(bid)) {
            alive.add(bid)
          }
        }
        if (alive.size < 2) {
          delete store.proposals[id]
          changed = true
          continue
        }
      }
    }
    const visibleTeam = Object.entries(store.proposals)
      .filter(([, entry]) => entry?.kind === 'team-memory' && isVisiblePending(entry))
      .sort((a, b) => (b[1].createdAt ?? 0) - (a[1].createdAt ?? 0))
    const kept = []
    for (const [id, entry] of visibleTeam) {
      if (kept.some(prev => teamProposalSameTopic(prev, entry))) {
        delete store.proposals[id]
        changed = true
      } else {
        kept.push(entry)
      }
    }
    return changed
  }

  const MAX_TEAM_SYNTHESIS_ATTEMPTS = 2
  let teamInFlight = false
  const inFlight = new Set()
  async function onAutoDreamComplete(event) {
    if (stopped || stuck !== undefined || !enabled() || !isWritable()) return 0
    if (!isPlainObject(event) || typeof event.scopeKey !== 'string' || !event.scopeKey.startsWith('bot:')) return 0
    if (isWorkerSession(event.sessionId)) return 0
    if (event.sessionId && isExternalEventSession(event.sessionId)) return 0
    const botId = event.scopeKey.slice(4)
    if (botId === '' || isWorkerSession(botId) || isWorkerSession(rt.chatOf?.(botId))) return 0
    const bot = rt.botOf?.(botId)
    if (bot === undefined || bot.externalAccess === true) return 0
    const hints = Array.isArray(event.proposalHints) ? event.proposalHints : []
    const canCheckTeamMemory = typeof rt.externalMemoryBridge?.learningCrossBotSnapshot === 'function'
    if (hints.length === 0 && !canCheckTeamMemory) return 0
    if (inFlight.has(botId)) return 0

    inFlight.add(botId)
    try {
      const store = data()
      if (stuck !== undefined) return 0
      const pruned = pruneStaleProposals(store)
      const rawSummary = textOf(event.summary).trim()
      const redactedSummary = typeof rt.redactSecrets === 'function' ? rt.redactSecrets(rawSummary) : rawSummary
      const summary = containsSecret(redactedSummary) ? '' : redactedSummary
      const memoryLines = typeof rt.learningMemoryLines === 'function'
        ? await rt.learningMemoryLines(bot.id, LEARNING_LIMITS.skillMemoryContextMax).catch(() => [])
        : []
      const hasRecordBridge = typeof rt.externalMemoryBridge?.learningMemoryRecords === 'function'
      const ownRecords = hasRecordBridge && hints.some(h => h?.kind === 'skill')
        ? await rt.externalMemoryBridge.learningMemoryRecords(bot.id).catch(() => [])
        : []
      const reviewRoute = resolveReviewRoute()
      let made = 0
      for (const rawHint of hints) {
        if (stopped || stuck !== undefined || !enabled() || !isWritable()) break
        if (rt.botOf?.(botId) === undefined || rt.botOf?.(botId)?.externalAccess === true) break
        if (pendingFor(botId).length >= LEARNING_LIMITS.pendingPerBotMax) break
        if (!isPlainObject(rawHint) || (rawHint.kind !== 'skill' && rawHint.kind !== 'agents')) continue
        const hasExplicitFiles = Array.isArray(rawHint.evidenceFiles)
        const evidenceFiles = hasExplicitFiles
          ? [...new Set(rawHint.evidenceFiles.filter(f => typeof f === 'string').map(f => f.trim()).filter(f => Boolean(f) && !containsSecret(f)))].slice(0, 8)
          : undefined
        if (hasExplicitFiles && evidenceFiles.length === 0) continue
        const hint = {
          kind: rawHint.kind,
          topic: textOf(rawHint.topic).trim().slice(0, 120),
          rationale: textOf(rawHint.rationale).trim().slice(0, 240),
          evidenceFiles: evidenceFiles ?? [],
        }
        if (containsSecret(hint.topic) || containsSecret(hint.rationale)) continue
        let evidence
        if (hint.kind === 'skill' && hasRecordBridge) {
          evidence = resolveSkillEvidence(ownRecords, { ...hint, evidenceFiles }, containsSecret)
          if (evidence.records.length === 0 || evidence.sources.length < 2) continue
        }
        try {
          const liveBot = rt.botOf?.(botId)
          if (!liveBot || liveBot.externalAccess === true) break
          const proposal = hint.kind === 'skill'
            ? await synthesizeSkill(liveBot, hint, { summary, memoryLines, reviewRoute, evidence })
            : await synthesizeAgents(liveBot, hint, { summary, memoryLines, reviewRoute })
          if (stopped || stuck !== undefined || !enabled() || !isWritable()) break
          if (rt.botOf?.(botId) === undefined || rt.botOf?.(botId)?.externalAccess === true) break
          if (proposal === undefined) continue
          if (proposal.kind === 'skill' && Array.isArray(proposal.evidenceFiles)) {
            const liveSkill = liveSkillStatus(proposal)
            if (!liveSkill.ok) continue
            proposal.evidenceFiles = liveSkill.files
            proposal.evidenceCount = liveSkill.sourceCount
          }
          if (!isVisiblePending(proposal) || containsSecret(proposal.topic)) continue
          if (proposal.kind === 'agents' && (containsSecret(proposal.folder) || (Array.isArray(proposal.edits) && proposal.edits.some(edit =>
            containsSecret(edit?.old) || containsSecret(edit?.text) || containsSecret(edit?.after) || containsSecret(edit?.why))))) continue
          if (pendingFor(botId).length >= LEARNING_LIMITS.pendingPerBotMax) break
          store.proposals[proposal.id] = proposal
          made += 1
        } catch (error) {
          rt.warn?.('ds-bot: dream learning synthesis failed for %s: %s', bot.name ?? botId, error?.message ?? error)
        }
      }
      if (canCheckTeamMemory
        && !teamInFlight
        && !stopped && stuck === undefined && enabled() && isWritable()
        && rt.botOf?.(botId) !== undefined && rt.botOf?.(botId)?.externalAccess !== true
        && pendingFor(botId).length < LEARNING_LIMITS.pendingPerBotMax
        && openTeamProposals().length < LEARNING_LIMITS.teamMemoryPendingMax) {
        teamInFlight = true
        try {
          const snapshot = await rt.externalMemoryBridge.learningCrossBotSnapshot()
          const rawClusters = findCorroboratedTeamClusters(botId, snapshot)
          const byFile = new Map()
          for (const cluster of rawClusters) {
            const prev = byFile.get(cluster.suggestedFile)
            if (!prev
              || cluster.bots.length > prev.bots.length
              || (cluster.bots.length === prev.bots.length && cluster.rootSourceCount > prev.rootSourceCount)) {
              byFile.set(cluster.suggestedFile, cluster)
            }
          }
          const currentOpenTeam = openTeamProposals()
          const clusters = [...byFile.values()]
            .filter(cluster => !isTeamMemoryDeclined({ file: cluster.suggestedFile, topic: cluster.topic }))
            .filter(cluster => !currentOpenTeam.some(entry => teamProposalSameTopic(entry, { file: cluster.suggestedFile, topic: cluster.topic })))
            .sort((a, b) => (b.bots.length - a.bots.length) || (b.rootSourceCount - a.rootSourceCount))
            .slice(0, MAX_TEAM_SYNTHESIS_ATTEMPTS)
          for (const cluster of clusters) {
            if (stopped || stuck !== undefined || !enabled() || !isWritable()) break
            if (rt.botOf?.(botId) === undefined || rt.botOf?.(botId)?.externalAccess === true) break
            const proposal = await synthesizeTeamMemory(rt.botOf(botId), cluster, snapshot.teamMemories, reviewRoute)
            if (proposal === undefined) continue
            if (stopped || stuck !== undefined || !enabled() || !isWritable()) break
            if (rt.botOf?.(botId) === undefined || rt.botOf?.(botId)?.externalAccess === true) break
            proposal.evidenceRefs = (Array.isArray(proposal.evidenceRefs) ? proposal.evidenceRefs : []).filter(r => !containsSecret(r?.file) && !containsSecret(r?.botId))
            const liveAfter = liveTeamStatus(proposal)
            if (!liveAfter.ok) continue
            proposal.evidenceBots = liveAfter.bots
            proposal.evidenceCount = liveAfter.rootSourceCount
            if (!isVisiblePending(proposal) || containsSecret(proposal.topic)) continue
            if (!hasLiveEligibleEvidenceBots(proposal.evidenceBots)) continue
            if (isTeamMemoryDeclined({ file: proposal.file, name: proposal.name, topic: proposal.topic })) continue
            if (openTeamProposals().some(entry => teamProposalSameTopic(entry, proposal))) continue
            if (pendingFor(botId).length >= LEARNING_LIMITS.pendingPerBotMax) break
            if (openTeamProposals().length >= LEARNING_LIMITS.teamMemoryPendingMax) break
            for (const [otherId, entry] of Object.entries(store.proposals)) {
              if (entry?.kind === 'team-memory' && teamProposalSameTopic(entry, proposal)) {
                delete store.proposals[otherId]
              }
            }
            store.proposals[proposal.id] = proposal
            made += 1
            break
          }
        } catch (error) {
          rt.warn?.('ds-bot: dream team memory synthesis failed for %s: %s', bot.name ?? botId, error?.message ?? error)
        } finally {
          teamInFlight = false
        }
      }
      if (made > 0 || pruned) {
        await persist()
        rt.inboxChanged?.()
      }
      return made
    } finally {
      inFlight.delete(botId)
    }
  }

  const agentsApplying = new Map()
  async function applyAgents(proposal) {
    const bot = rt.botOf?.(proposal.botId)
    if (bot === undefined) throw new Error('The Bot that proposed this AGENTS.md change is gone')
    if (proposalHasExecutableSecret(proposal)) {
      throw new Error('This AGENTS.md proposal looks like it holds a secret')
    }
    const path = proposal.path
    const previous = agentsApplying.get(path) ?? Promise.resolve()
    let release
    const lock = new Promise(resolve => { release = resolve })
    const queued = previous.catch(() => {}).then(() => lock)
    agentsApplying.set(path, queued)
    await previous.catch(() => {})
    try {
      if (!isLivePendingProposal(proposal)) {
        throw Object.assign(new Error('This proposal is no longer open'), { code: 'bot/stale' })
      }
      const folder = await realOrRaw(proposal.folder)
      if (typeof folder !== 'string' || folder.trim() === '') throw new Error('AGENTS.md folder is invalid')
      if (containsSecret(folder)) throw new Error('This AGENTS.md proposal looks like it holds a secret')
      await rt.workFolder?.(folder)
      if (join(folder, 'AGENTS.md') !== path) throw new Error('AGENTS.md changed since this was proposed')
      const readCurrent = async () => {
        try {
          return await readFile(path, 'utf8')
        } catch (error) {
          if (error?.code !== 'ENOENT') throw error
          return undefined
        }
      }
      const checkCurrent = (current) => {
        const existsNow = current !== undefined
        if (existsNow !== proposal.exists || hashOf(current ?? '') !== proposal.base) {
          throw new Error('AGENTS.md changed since this was proposed')
        }
      }
      const assertAgentsProposalReady = () => {
        if (!isLivePendingProposal(proposal)) {
          throw Object.assign(new Error('This proposal is no longer open'), { code: 'bot/stale' })
        }
        if (rt.botOf?.(proposal.botId) === undefined) {
          throw new Error('The Bot that proposed this AGENTS.md change is gone')
        }
        if (proposalHasExecutableSecret(proposal)) {
          throw new Error('This AGENTS.md proposal looks like it holds a secret')
        }
      }
      assertAgentsProposalReady()
      checkCurrent(await readCurrent())
      const temp = `${path}.${process.pid}.${randomUUID()}.tmp`
      try {
        await writeFileFlushed(temp, proposal.content, 'utf8')
        assertAgentsProposalReady()
        checkCurrent(await readCurrent())
        await replaceFile(temp, path, assertAgentsProposalReady, { sync: true })
      } finally {
        await unlink(temp).catch(() => {})
      }
    } finally {
      release()
      if (agentsApplying.get(path) === queued) agentsApplying.delete(path)
    }
  }

  const teamApplying = new Map()
  async function applyTeamMemory(proposal) {
    const bot = rt.botOf?.(proposal.botId)
    if (bot === undefined) throw new Error('The Bot that proposed this team memory change is gone')
    if (bot.externalAccess === true) throw new Error('External-access Bots cannot promote team memory')
    if (containsSecret(proposal.file) || containsSecret(proposal.name) || containsSecret(proposal.description) || containsSecret(proposal.content) || containsSecret(proposal.why)) {
      throw new Error('This team memory proposal looks like it holds a secret')
    }
    if (typeof rt.externalMemoryBridge?.promoteTeamMemory !== 'function') {
      throw new Error('Team memory promotion is unavailable on this host')
    }
    const key = proposal.file
    const previous = teamApplying.get(key) ?? Promise.resolve()
    let release
    const lock = new Promise(resolve => { release = resolve })
    const queued = previous.catch(() => {}).then(() => lock)
    teamApplying.set(key, queued)
    await previous.catch(() => {})
    try {
      assertTeamProposalCanCommit(proposal)
      if (!hasLiveEligibleEvidenceBots(proposal.evidenceBots)) {
        throw new Error('This team memory proposal is no longer corroborated by at least two internal Bots')
      }
      let liveEvidenceRefs = Array.isArray(proposal.evidenceRefs) ? proposal.evidenceRefs : undefined
      if (typeof rt.externalMemoryBridge?.learningCrossBotSnapshot === 'function') {
        const snapshot = await rt.externalMemoryBridge.learningCrossBotSnapshot()
        assertTeamProposalCanCommit(proposal)
        const verified = verifyLiveTeamCorroboration(proposal, snapshot)
        if (!verified.ok) {
          throw new Error('This team memory proposal is no longer corroborated by at least two internal Bots')
        }
        liveEvidenceRefs = verified.refs
        if (Array.isArray(verified.bots) && verified.bots.length >= 2) {
          proposal.evidenceBots = verified.bots
          proposal.evidenceCount = verified.rootSourceCount
        }
      }
      const promoted = await rt.externalMemoryBridge.promoteTeamMemory({
        file: proposal.file,
        name: proposal.name,
        type: proposal.memoryType,
        description: proposal.description,
        content: proposal.content,
        expectedBase: proposal.base,
        hashFn: hashOf,
        proposalBotId: proposal.botId,
        evidenceRefs: liveEvidenceRefs,
        beforeCommitCheck() {
          assertTeamProposalCanCommit(proposal)
        },
      })
      if (Array.isArray(promoted?.verifiedBots) && promoted.verifiedBots.length >= 2) {
        proposal.evidenceBots = promoted.verifiedBots
        proposal.evidenceCount = promoted.verifiedCount
      }
    } finally {
      release()
      if (teamApplying.get(key) === queued) teamApplying.delete(key)
    }
  }

  let skillApplying = Promise.resolve()
  async function applySkill(proposal, { targetBotIds } = {}) {
    const previousApply = skillApplying
    let releaseApply
    skillApplying = previousApply.catch(() => {}).then(() => new Promise(resolve => { releaseApply = resolve }))
    await previousApply.catch(() => {})
    try {
      if (!isLivePendingProposal(proposal)) {
        throw Object.assign(new Error('This proposal is no longer open'), { code: 'bot/stale' })
      }
      const initialLiveSkill = liveSkillStatus(proposal)
      if (!initialLiveSkill.ok) {
        throw new Error('This skill proposal is no longer backed by corroborated memory evidence')
      }
      if (!initialLiveSkill.legacy) {
        proposal.evidenceFiles = initialLiveSkill.files
        proposal.evidenceCount = initialLiveSkill.sourceCount
      }
      const bot = rt.botOf?.(proposal.botId)
      if (bot === undefined) throw new Error('The Bot that learned this skill is gone')
      if (bot.externalAccess === true) throw new Error('External-access Bots cannot publish learned skills')
      const name = validateCapabilityName(proposal.name)
      if (Object.hasOwn(BUILTIN_CAPABILITIES, name)) {
        throw new Error(`${name} is a built-in DK Bots capability`)
      }
      if (containsSecret(name) || containsSecret(proposal.description) || containsSecret(proposal.content) || containsSecret(proposal.why)) {
        throw new Error('This skill proposal looks like it holds a secret')
      }
      const extraIds = [...new Set(
        (Array.isArray(targetBotIds) ? targetBotIds : [])
          .filter(value => typeof value === 'string' && value.trim() !== '')
          .map(value => value.trim())
          .filter(id => id !== bot.id),
      )]
      if (typeof rt.extensionGrantsDecide === 'function') {
        const applied = await rt.extensionGrantsDecide({
          internalSeal: INTERNAL_LEARNED_SKILL_SEAL,
          action: 'apply-learned-skill',
          botId: bot.id,
          targetBotIds: extraIds,
          actionKind: proposal.action,
          allowSavedRecovery: proposal.saved === true,
          skill: { name, description: proposal.description, content: proposal.content },
          verifyBase: prev => hashOf(`${prev.description}\n${prev.content}`) === proposal.base,
          checkSecret: ({ name: n, description: d, content: c }) => {
            if (!isLivePendingProposal(proposal)) {
              throw Object.assign(new Error('This proposal is no longer open'), { code: 'bot/stale' })
            }
            const liveSkill = liveSkillStatus(proposal)
            if (!liveSkill.ok) {
              throw new Error('This skill proposal is no longer backed by corroborated memory evidence')
            }
            if (!liveSkill.legacy) {
              proposal.evidenceFiles = liveSkill.files
              proposal.evidenceCount = liveSkill.sourceCount
            }
            if (containsSecret(n) || containsSecret(d) || containsSecret(c) || containsSecret(proposal.why)) {
              throw new Error('This skill proposal looks like it holds a secret')
            }
          },
          checkQuota: (itemName = name) => {
            const liveBot = rt.botOf?.(bot.id) ?? bot
            const curLearned = learnedOf(liveBot)
            if (!curLearned.includes(itemName) && curLearned.length >= LEARNING_LIMITS.learnedMax) {
              throw new Error(`The Bot already keeps ${LEARNING_LIMITS.learnedMax} learned skills`)
            }
          },
        })
        const store = data()
        store.learned[bot.id] = [...new Set([...learnedOf(bot), applied.item.name])]
        await persist()
        if (extraIds.length > 0) proposal.sharedWith = extraIds
        return
      }
      const extraBots = []
      for (const targetId of extraIds) {
        const targetBot = rt.botOf?.(targetId)
        if (!targetBot || isWorkerSession(targetId) || rt.deletingBots?.has?.(targetId) === true) {
          throw new Error(`Teammate ${targetId} is no longer available`)
        }
        if (targetBot.externalAccess === true) {
          throw new Error(`${targetBot.name ?? targetBot.id} has external access enabled and cannot receive shared internal skills`)
        }
        extraBots.push(targetBot)
      }
      const store = data()
      const current = skillsOf()[name]
      if (proposal.action === 'create') {
        if (proposal.saved) {
          if (current === undefined || current.createdBy !== bot.id || current.description !== proposal.description || current.content !== proposal.content) {
            throw new Error(`${name} changed since this was proposed`)
          }
          const curLearned = learnedOf(bot)
          if (!curLearned.includes(current.name) && curLearned.length >= LEARNING_LIMITS.learnedMax) {
            throw new Error(`The Bot already keeps ${LEARNING_LIMITS.learnedMax} learned skills`)
          }
          store.learned[bot.id] = [...new Set([...curLearned, current.name])]
          await persist()
        } else {
          if (Object.hasOwn(savedItemsOf(), name)) throw new Error(`A capability named ${name} exists now`)
          const curLearned = learnedOf(bot)
          if (!curLearned.includes(name) && curLearned.length >= LEARNING_LIMITS.learnedMax) {
            throw new Error(`The Bot already keeps ${LEARNING_LIMITS.learnedMax} learned skills`)
          }
          const item = await rt.capabilitySave(
            { name, kind: 'skill', description: proposal.description, content: proposal.content },
            { botId: bot.id, ui: false },
          )
          proposal.saved = true
          store.learned[bot.id] = [...new Set([...learnedOf(bot), item.name])]
          await persist()
        }
      } else if (proposal.action === 'update') {
        if (!canEditSkill(name, bot)) throw new Error(`This Bot is not allowed to change ${name}`)
        const expectedHash = proposal.savedBase ?? proposal.base
        if (current === undefined || hashOf(`${current.description}\n${current.content}`) !== expectedHash) {
          throw new Error(`${name} changed since this was proposed`)
        }
        const curLearned = learnedOf(bot)
        if (!curLearned.includes(name) && curLearned.length >= LEARNING_LIMITS.learnedMax) {
          throw new Error(`The Bot already keeps ${LEARNING_LIMITS.learnedMax} learned skills`)
        }
        if (!proposal.savedBase) {
          const item = await rt.capabilitySave(
            { name, kind: 'skill', description: proposal.description, content: proposal.content },
            { botId: bot.id, ui: false },
          )
          proposal.savedBase = hashOf(`${item.description}\n${item.content}`)
          store.learned[bot.id] = [...new Set([...learnedOf(bot), item.name])]
          await persist()
        }
      } else {
        throw new Error(`Unknown skill action ${String(proposal.action)}`)
      }
      const recipients = [bot, ...extraBots]
      for (const recipient of recipients) {
        const liveRecipient = rt.botOf?.(recipient.id)
        if (!liveRecipient || liveRecipient.externalAccess === true || rt.deletingBots?.has?.(recipient.id) === true) {
          throw new Error(`Teammate ${recipient.id} is no longer eligible`)
        }
        if (!(liveRecipient.capabilities ?? []).includes(name)) {
          await rt.capabilityEndpoint('bot-capability', { botId: liveRecipient.id, name, attached: true })
        }
      }
      if (extraBots.length > 0) {
        proposal.sharedWith = extraBots.map(entry => entry.id)
      }
    } finally {
      releaseApply()
    }
  }

  const answering = new Set()
  async function answer({ id, approve, targetBotIds }) {
    if (!isWritable()) throw new Error(rt.readOnly() || 'Host is read-only')
    const store = data()
    if (stuck !== undefined) {
      throw new Error('Dream learning state is unreadable; fix or move dream-learning.json before changing proposals.')
    }
    if (answering.has(id)) throw Object.assign(new Error('This proposal is already being handled'), { code: 'bot/busy' })
    const proposal = Object.hasOwn(store.proposals, id) ? store.proposals[id] : undefined
    if (proposal === undefined) throw Object.assign(new Error('This proposal is no longer open'), { code: 'bot/stale' })
    answering.add(id)
    try {
      const settle = (outcome) => {
        if (outcome !== 'approved' && proposal.kind === 'team-memory') {
          const live = liveTeamStatus(proposal)
          if (Array.isArray(live.bots) && live.bots.length >= 2) {
            proposal.evidenceBots = live.bots
            proposal.evidenceCount = live.rootSourceCount
          }
        }
        if (proposal.kind === 'skill' && Array.isArray(proposal.evidenceFiles)) {
          const liveSkill = liveSkillStatus(proposal)
          if (!liveSkill.legacy && liveSkill.ok) {
            proposal.evidenceFiles = liveSkill.files
            proposal.evidenceCount = liveSkill.sourceCount
          }
        }
        if (store.proposals[id] === proposal) delete store.proposals[id]
        const { saved: _saved, savedBase: _savedBase, evidenceRefs: _evidenceRefs, ...kept } = proposal
        const settled = { ...kept, sessionId: rt.chatOf?.(proposal.botId), outcome, settledAt: Date.now() }
        store.settled[id] = sanitizeProposalForView(trimSettledEntry(settled, true))
        pruneSettled(store)
      }
      if (approve !== true) {
        if (proposalHasExecutableSecret(proposal)
          || (proposal.kind === 'skill' && !isVisiblePending(proposal))
          || (proposal.kind === 'team-memory' && (!isVisiblePending(proposal) || isSupersededByNewerTeamProposal(proposal)))) {
          if (store.proposals[id] === proposal) delete store.proposals[id]
          await persist()
          rt.inboxChanged?.()
          return { applied: false }
        }
        settle('declined')
        const rawDecline = proposal.kind === 'agents'
          ? {
            kind: 'agents',
            botId: proposal.botId,
            folder: proposal.folder,
            ...(proposal.topic ? { topic: proposal.topic } : {}),
            edits: (proposal.edits ?? []).map(({ op, text, old }) => ({ op, text, old })),
            at: Date.now(),
          }
          : proposal.kind === 'team-memory'
            ? {
              kind: 'team-memory',
              file: proposal.file,
              name: proposal.name,
              ...(proposal.topic ? { topic: proposal.topic } : {}),
              at: Date.now(),
            }
            : {
              kind: 'skill',
              botId: proposal.botId,
              name: proposal.name,
              description: proposal.description,
              ...(proposal.topic ? { topic: proposal.topic } : {}),
              at: Date.now(),
            }
        store.declined = [...store.declined, sanitizeDeclinedEntry(rawDecline)].slice(-LEARNING_LIMITS.declinedMax)
        if (proposal.kind === 'team-memory') {
          for (const [otherId, entry] of Object.entries(store.proposals)) {
            if (entry?.kind !== 'team-memory') continue
            if (entry.file === proposal.file || teamProposalSameTopic(entry, proposal)) {
              delete store.proposals[otherId]
            }
          }
        }
        await persist()
        rt.inboxChanged?.()
        return { applied: false }
      }
      // Keep the proposal open if applying fails so the user can retry or decline it.
      if (proposal.kind === 'agents') await applyAgents(proposal)
      else if (proposal.kind === 'team-memory') {
        try {
          assertTeamProposalCanCommit(proposal)
          await applyTeamMemory(proposal)
        } catch (error) {
          if (error?.superseded === true && store.proposals[id] === proposal) {
            delete store.proposals[id]
            await persist()
            rt.inboxChanged?.()
          }
          throw error
        }
      } else await applySkill(proposal, { targetBotIds })
      settle('approved')
      if (proposal.kind === 'team-memory') {
        for (const [otherId, entry] of Object.entries(store.proposals)) {
          if (entry?.kind !== 'team-memory') continue
          if (entry.file === proposal.file || teamProposalSameTopic(entry, proposal)) {
            delete store.proposals[otherId]
          }
        }
      }
      await persist()
      rt.inboxChanged?.()
      return { applied: true }
    } finally {
      answering.delete(id)
    }
  }

  async function learningEndpoint(endpoint, body = {}) {
    if (endpoint === 'learning-answer') {
      return answer({
        id: String(body?.id ?? ''),
        approve: body?.approve === true,
        targetBotIds: Array.isArray(body?.targetBotIds) ? body.targetBotIds : undefined,
      })
    }
    throw new Error(`Unknown endpoint ${endpoint}`)
  }

  async function dropBot(botId) {
    if (stuck !== undefined) return
    const store = data()
    if (stuck !== undefined) return
    let changed = false
    if (Object.hasOwn(store.learned, botId)) {
      delete store.learned[botId]
      changed = true
    }
    for (const [id, entry] of Object.entries(store.proposals)) {
      if (entry?.botId === botId || (entry?.kind === 'team-memory' && !hasLiveEligibleEvidenceBots(entry.evidenceBots))) {
        delete store.proposals[id]
        changed = true
      }
    }
    for (const [id, entry] of Object.entries(store.settled)) {
      if (entry?.botId === botId) {
        delete store.settled[id]
        changed = true
      }
    }
    if (changed) {
      await persist()
      rt.inboxChanged?.()
    }
  }
  rt.onBotDelete?.(dropBot)

  const dropInboxSource = rt.addInboxSource?.(() => {
    const activeTeamIds = new Set(openTeamProposals().map(entry => entry.id))
    const items = []
    for (const p of Object.values(data().proposals)) {
      if (!isVisiblePending(p)) continue
      if (p.kind === 'team-memory' && !activeTeamIds.has(p.id)) continue
      items.push({
        kind: 'learning',
        group: 'suggest',
        ref: p.id,
        at: p.createdAt,
        botId: p.botId,
        sessionId: rt.chatOf?.(p.botId),
        text: p.kind === 'agents' ? p.folder : p.name,
      })
    }
    return items
  })

  rt.ctx?.effect?.(() => () => {
    stopped = true
    dropInboxSource?.()
    return writing
  }, 'ds-bot: dream-learning')

  const learningView = () => {
    const activeTeamIds = new Set(openTeamProposals().map(entry => entry.id))
    const byBot = {}
    for (const entry of Object.values(data().proposals)) {
      if (!isVisiblePending(entry)) continue
      if (entry.kind === 'team-memory' && !activeTeamIds.has(entry.id)) continue
      const rawEntry = { ...entry }
      if (entry.kind === 'team-memory') {
        const live = liveTeamStatus(entry)
        if (Array.isArray(live.bots) && live.bots.length >= 2) {
          rawEntry.evidenceBots = live.bots
          rawEntry.evidenceCount = live.rootSourceCount
        }
      }
      if (entry.kind === 'skill' && Array.isArray(entry.evidenceFiles)) {
        const liveSkill = liveSkillStatus(entry)
        if (!liveSkill.legacy && liveSkill.ok) {
          rawEntry.evidenceFiles = liveSkill.files
          rawEntry.evidenceCount = liveSkill.sourceCount
        }
      }
      const safe = sanitizeProposalForView(rawEntry)
      const view = safe.kind === 'skill'
        ? { ...safe, shareCandidates: eligibleSkillTeammates(safe.botId) }
        : safe
      ;(byBot[safe.botId] ??= []).push(view)
    }
    return byBot
  }

  const learningSettledView = () => {
    const byBot = {}
    for (const entry of Object.values(data().settled)) {
      if (isPlainObject(entry) && rt.botOf?.(entry.botId) !== undefined && entry.sessionId === rt.chatOf?.(entry.botId)) {
        (byBot[entry.botId] ??= []).push(sanitizeProposalForView(entry))
      }
    }
    return byBot
  }

  Object.assign(rt, {
    learningView,
    learningSettledView,
    learningEndpoint,
    learningEnabled: enabled,
    onAutoDreamComplete,
  })
}
