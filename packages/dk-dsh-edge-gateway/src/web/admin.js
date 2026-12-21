// Admin-only host controls for the Edge mobile Web shell.
//
// Renders permission presets, working folders, Main Bot role, DSH access
// (mode, skills, deny/allow rules), and the host-reported tool/MCP/plugin/
// connector/skill inventory from a `getBotSettings` result. Every change is
// staged locally and sent as one PATCH-shaped patch through `save(patch)`.
// The caller owns re-rendering after a successful save.

let instanceCount = 0

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag)
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === null || value === false) continue
    if (key === 'class') node.className = value
    else if (key === 'text') node.textContent = value
    else if (value === true) node.setAttribute(key, '')
    else node.setAttribute(key, String(value))
  }
  const list = Array.isArray(children) ? children : [children]
  for (const child of list) {
    if (child === undefined || child === null || child === false) continue
    if (typeof child === 'string' || typeof child === 'number') node.append(String(child))
    else node.append(child)
  }
  return node
}

function uniqueStrings(list) {
  if (!Array.isArray(list)) return []
  const seen = new Set()
  const out = []
  for (const item of list) {
    if (typeof item !== 'string') continue
    const clean = item.trim()
    if (clean === '' || seen.has(clean)) continue
    seen.add(clean)
    out.push(clean)
  }
  return out
}

function normalizeAccess(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  return {
    mode: src.mode === 'restrict' ? 'restrict' : 'inherit',
    skills: src.skills !== false,
    deny: uniqueStrings(src.deny),
    allow: uniqueStrings(src.allow),
  }
}

function cloneAccess(access) {
  return {
    mode: access.mode,
    skills: access.skills,
    deny: [...access.deny],
    allow: [...access.allow],
  }
}

function sameStringArray(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
  return a.every((item, index) => item === b[index])
}

function sameAccess(a, b) {
  return a.mode === b.mode
    && a.skills === b.skills
    && sameStringArray(a.deny, b.deny)
    && sameStringArray(a.allow, b.allow)
}

function normalizeExtraList(list, workDir) {
  const out = []
  const seen = new Set()
  for (const item of Array.isArray(list) ? list : []) {
    if (typeof item !== 'string') continue
    const clean = item.trim()
    if (clean === '' || seen.has(clean) || (workDir !== '' && clean === workDir)) continue
    seen.add(clean)
    out.push(clean)
  }
  return out
}

function parseExtraText(text, workDir) {
  return normalizeExtraList(String(text ?? '').split(/\r?\n/), workDir)
}

function normalizePluginId(raw) {
  let s = typeof raw === 'string' ? raw.trim() : ''
  if (s.startsWith('plugin:')) s = s.slice(7).trim()
  if (s.startsWith('dsh:')) s = s.slice(4).trim()
  if (s.startsWith('@deepseek-ai/')) s = s.slice('@deepseek-ai/'.length)
  return s
}

// Whether `rule` (a deny/allow pattern) covers the given equipment target.
function targetMatchesRule(target, rawRule) {
  const rule = typeof rawRule === 'string' ? rawRule.trim() : ''
  if (rule === '') return false
  const pattern = target.pattern
  if (rule === pattern) return true
  if (rule === '*') return true
  if (rule.endsWith('*') && !/^(mcp|plugin|connector):/.test(rule) && !pattern.includes(':')) return pattern.startsWith(rule.slice(0, -1))
  if (pattern.startsWith('mcp:')) {
    const server = pattern.slice(4)
    if (rule.startsWith('mcp:')) return rule.slice(4).trim() === server
    const prefix = `mcp__${server}__`
    if (rule.endsWith('*') && prefix.startsWith(rule.slice(0, -1))) return true
    if (rule === prefix || rule === `${prefix}*`) return true
    return false
  }
  if (pattern.startsWith('plugin:')) {
    if (!rule.startsWith('plugin:')) return false
    return normalizePluginId(rule) === normalizePluginId(pattern)
  }
  if (pattern.startsWith('connector:')) {
    if (!rule.startsWith('connector:')) return false
    return rule.slice('connector:'.length).trim() === pattern.slice('connector:'.length)
  }
  if (rule.endsWith('_')) return pattern.startsWith(rule)
  return false
}

function targetNeedsAllow(target) {
  // Plugin and connector IDs are exclusions, not tool allow patterns.
  return target.source === 'dsh' && !['connector', 'plugin'].includes(target.kind)
}

function isTargetAllowed(access, target) {
  if (access.deny.some(rule => targetMatchesRule(target, rule))) return false
  if (targetNeedsAllow(target)) {
    return access.mode === 'inherit' || access.allow.some(rule => targetMatchesRule(target, rule))
  }
  return true
}

function toggleTargetAccess(access, target, allow) {
  // Only the target's own exact rule is owned by its switch. Broader wildcard
  // rules (for example `*` or `mcp__*`) must be removed explicitly
  // from the rules section instead of being silently dropped here.
  const ownedByTarget = rule => rule === target.pattern
  const next = {
    mode: access.mode,
    skills: access.skills,
    deny: access.deny.filter(rule => !ownedByTarget(rule)),
    allow: access.allow.filter(rule => !ownedByTarget(rule)),
  }
  if (allow) {
    if (targetNeedsAllow(target) && next.mode === 'restrict') {
      next.allow = uniqueStrings([...next.allow, target.pattern])
    }
  } else {
    // An explicit deny makes switching a target off effective even when a
    // broader allow rule (or a restrict-mode allow) also matches it.
    next.deny = uniqueStrings([...next.deny, target.pattern])
  }
  return next
}

function addRule(access, bucket, rawRule) {
  const rule = typeof rawRule === 'string' ? rawRule.trim() : ''
  if (rule === '') return access
  if (bucket === 'allow') {
    return {
      ...access,
      deny: access.deny.filter(item => item !== rule),
      allow: uniqueStrings([...access.allow, rule]),
    }
  }
  return {
    ...access,
    deny: uniqueStrings([...access.deny, rule]),
    allow: access.allow.filter(item => item !== rule),
  }
}

function removeRule(access, bucket, rule) {
  return {
    ...access,
    deny: bucket === 'deny' ? access.deny.filter(item => item !== rule) : access.deny,
    allow: bucket === 'allow' ? access.allow.filter(item => item !== rule) : access.allow,
  }
}

function toolNameMatchesRule(toolName, rawRule) {
  const rule = typeof rawRule === 'string' ? rawRule.trim() : ''
  if (rule === '' || typeof toolName !== 'string') return false
  if (rule === toolName) return true
  if (rule.startsWith('mcp:')) return toolName.startsWith(`mcp__${rule.slice(4)}__`)
  if (rule.endsWith('*')) return toolName.startsWith(rule.slice(0, -1))
  if (rule.startsWith('mcp__') && rule.endsWith('__')) return toolName.startsWith(rule)
  if (rule.endsWith('_')) return toolName.startsWith(rule)
  return false
}

function skillToolDenied(access) {
  return access.deny.some(rule => toolNameMatchesRule('skill', rule))
}

function dshSkillBlockedReason(access) {
  if (access.skills === false) return 'DSH Skills 已关闭'
  if (skillToolDenied(access)) return 'skill 工具被拒绝规则阻止'
  if (access.mode !== 'inherit') return '受限模式不继承 DSH 技能'
  return ''
}

function isLikelyAbsolutePath(text) {
  if (typeof text !== 'string') return false
  const value = text.trim()
  if (value === '') return false
  if (value === '~' || value.startsWith('~/')) return true
  if (value.startsWith('/')) return true
  if (/^[A-Za-z]:[\\/]/.test(value)) return true
  if (value.startsWith('\\\\')) return true
  return false
}

function ruleSyntaxError(rule) {
  if (/\s/.test(rule)) return '规则不能包含空格。'
  const match = /^(mcp|plugin|connector):(.*)$/.exec(rule)
  if (match && rule.includes('*')) return '请填写准确的服务、插件或连接器标识；工具名前缀可用 mcp__*。'
  if (match && match[2].trim() === '') return '规则缺少标识，例如 mcp:notion。'
  return ''
}

function kindBadge(kind) {
  if (kind === 'mcp') return 'MCP'
  if (kind === 'plugin') return '插件'
  if (kind === 'connector') return '连接器'
  if (kind === 'skill') return '技能'
  return '工具'
}

function sourceBadge(source) {
  if (source === 'dsh') return 'DSH'
  if (source === 'builtin') return '内置'
  if (source === 'custom') return 'Bot 自有'
  return source || '能力'
}

function deriveTargets(equipment) {
  const tools = equipment && Array.isArray(equipment.tools) ? equipment.tools : []
  const out = []
  const seen = new Set()
  for (const tool of tools) {
    if (!tool || typeof tool !== 'object') continue
    let kind = typeof tool.kind === 'string' ? tool.kind.toLowerCase() : ''
    let rawId = typeof tool.id === 'string' ? tool.id.trim() : ''
    if (rawId === '' && typeof tool.name === 'string') rawId = tool.name.trim()
    if (rawId === '') continue
    const source = tool.source === 'dsh' ? 'dsh' : (typeof tool.source === 'string' && tool.source !== '' ? tool.source : 'custom')
    let keyId = rawId
    let pattern = ''
    if (rawId.startsWith('connector:') || kind === 'connector') {
      keyId = rawId.startsWith('connector:') ? rawId.slice('connector:'.length).trim() : rawId
      if (keyId === '') continue
      kind = 'connector'
      pattern = `connector:${keyId}`
    } else if (rawId.startsWith('plugin:') || kind === 'plugin') {
      keyId = normalizePluginId(rawId.startsWith('plugin:') ? rawId.slice('plugin:'.length) : rawId)
      if (keyId === '') continue
      kind = 'plugin'
      pattern = `plugin:${keyId}`
    } else if (rawId.startsWith('mcp:') || kind === 'mcp') {
      keyId = rawId.startsWith('mcp:') ? rawId.slice('mcp:'.length).trim() : rawId
      if (keyId === '') continue
      kind = 'mcp'
      pattern = `mcp:${keyId}`
    } else {
      kind = kind || 'tool'
      pattern = rawId
    }
    if (seen.has(pattern)) continue
    seen.add(pattern)
    const name = typeof tool.name === 'string' && tool.name.trim() !== '' ? tool.name.trim() : keyId
    out.push({
      pattern,
      label: name,
      kind,
      source,
      enabled: tool.enabled !== false,
    })
  }
  return out
}

function errorText(error, fallback) {
  if (typeof error === 'string' && error.trim() !== '') return error.trim()
  if (error && typeof error === 'object' && typeof error.message === 'string' && error.message.trim() !== '') {
    return error.message.trim()
  }
  return fallback
}

/**
 * Render admin-only host settings into `container`.
 *
 * @param {HTMLElement} container Mount point; its current content is replaced.
 * @param {object} data Result from the host's `getBotSettings` call.
 * @param {(patch: object) => Promise<unknown>} save Persists a partial host
 *   settings patch. Throw/reject on failure; resolve on success. The caller
 *   re-renders the panel with fresh data after a successful save.
 */
export function renderAdminSettings(container, data, save) {
  if (!container || typeof container.replaceChildren !== 'function') {
    throw new TypeError('renderAdminSettings requires a container element.')
  }
  if (typeof save !== 'function') {
    throw new TypeError('renderAdminSettings requires a save(patch) function.')
  }

  instanceCount += 1
  const uid = name => `admin-settings-${instanceCount}-${name}`

  const bot = data && data.bot && typeof data.bot === 'object' ? data.bot : {}
  const equipment = data && data.equipment && typeof data.equipment === 'object' ? data.equipment : null

  const permissionCatalog = data && data.permissions && Array.isArray(data.permissions.options)
    ? data.permissions
    : null
  const permissionOptions = []
  for (const option of permissionCatalog ? permissionCatalog.options : []) {
    if (option && typeof option.value === 'string' && option.value !== '') {
      permissionOptions.push({
        value: option.value,
        name: typeof option.name === 'string' && option.name.trim() !== '' ? option.name : option.value,
        description: typeof option.description === 'string' ? option.description : '',
      })
    }
  }
  const defaultPreset = permissionCatalog && typeof permissionCatalog.defaultPreset === 'string'
    ? permissionCatalog.defaultPreset
    : ''
  let initialPermission = typeof bot.permission === 'string' && bot.permission !== '' ? bot.permission : ''
  if (initialPermission === '' && permissionOptions.length > 0) {
    initialPermission = permissionOptions.some(option => option.value === defaultPreset)
      ? defaultPreset
      : permissionOptions[0].value
  }
  if (initialPermission !== '' && !permissionOptions.some(option => option.value === initialPermission)) {
    permissionOptions.push({
      value: initialPermission,
      name: initialPermission,
      description: '当前预设（不在主机提供的可选列表中）',
    })
  }
  const hasPermission = permissionOptions.length > 0
  const defaultPresetName = permissionOptions.find(option => option.value === defaultPreset)?.name ?? defaultPreset

  const initialWorkDir = typeof bot.workDir === 'string' ? bot.workDir : ''
  const initialExtraRaw = Array.isArray(bot.extraDirs) ? bot.extraDirs : []
  const initialAccess = normalizeAccess(bot.dshAccess)

  const initial = {
    permission: initialPermission,
    workDir: initialWorkDir.trim(),
    extraDirs: normalizeExtraList(initialExtraRaw, initialWorkDir.trim()),
    isMain: bot.isMain === true,
    access: cloneAccess(initialAccess),
  }

  const state = {
    permission: initial.permission,
    workDir: initialWorkDir,
    extraDirs: [...initialExtraRaw],
    isMain: initial.isMain,
    access: cloneAccess(initial.access),
  }

  let busy = false

  const targets = deriveTargets(equipment)
  const rawSkills = equipment && Array.isArray(equipment.skills) ? equipment.skills : []
  const skills = []
  for (const skill of rawSkills) {
    if (!skill || typeof skill !== 'object') continue
    const id = typeof skill.id === 'string' ? skill.id : (typeof skill.name === 'string' ? skill.name : '')
    const name = typeof skill.name === 'string' && skill.name.trim() !== '' ? skill.name.trim() : id
    if (id === '' && name === '') continue
    const source = skill.source === 'dsh' ? 'dsh'
      : skill.source === 'builtin' ? 'builtin'
        : skill.source === 'custom' ? 'custom'
          : (typeof skill.source === 'string' && skill.source !== '' ? skill.source : 'skill')
    skills.push({
      id: id || name,
      name: name || id,
      source,
      mode: typeof skill.mode === 'string' ? skill.mode : '',
      effective: skill.effective === true,
    })
  }

  const titleId = uid('title')
  const root = el('section', {
    class: 'admin-settings',
    'aria-labelledby': titleId,
  })
  const live = el('div', {
    class: 'admin-sr-only',
    'aria-live': 'polite',
    'aria-atomic': 'true',
  })
  const errorBox = el('div', {
    class: 'admin-alert admin-alert-error',
    role: 'alert',
    tabindex: '-1',
    hidden: true,
  })
  const successBox = el('div', {
    class: 'admin-alert admin-alert-ok',
    role: 'status',
    hidden: true,
  })

  const form = el('form', {
    class: 'admin-settings-form',
    novalidate: true,
  })

  function announce(message) {
    live.textContent = message
  }

  function clearAlerts() {
    errorBox.hidden = true
    errorBox.textContent = ''
    successBox.hidden = true
    successBox.textContent = ''
  }

  function markEdited() {
    successBox.hidden = true
    errorBox.hidden = true
  }

  // --- Permission + workspace group -------------------------------------

  const permissionInputs = []
  let permissionFieldset = null
  if (hasPermission) {
    const hintId = uid('permission-hint')
    permissionFieldset = el('fieldset', {
      class: 'admin-fieldset',
      'aria-describedby': hintId,
    })
    permissionFieldset.append(el('legend', { class: 'admin-label' }, '权限预设'))
    const list = el('div', { class: 'admin-choice-list' })
    permissionOptions.forEach((option, index) => {
      const id = uid(`permission-${index}`)
      const input = el('input', {
        type: 'radio',
        name: uid('permission-radio'),
        id,
        value: option.value,
      })
      input.checked = state.permission === option.value
      input.addEventListener('change', () => {
        if (!input.checked) return
        state.permission = input.value
        markEdited()
        updateDirtyUi()
        announce(`权限预设已选择：${option.name}`)
      })
      permissionInputs.push(input)
      const body = el('span', { class: 'admin-choice-body' }, [
        el('span', { class: 'admin-choice-title' }, option.name),
        option.description ? el('span', { class: 'admin-choice-desc' }, option.description) : null,
      ])
      list.append(el('label', { class: 'admin-choice', for: id }, [input, body]))
    })
    permissionFieldset.append(list)
    const hintText = defaultPresetName
      ? `主机默认预设：${defaultPresetName}。${typeof bot.permission === 'string' && bot.permission !== '' ? '' : '当前未单独指定，跟随默认。'}`
      : '选择该 Bot 可使用的权限预设。'
    permissionFieldset.append(el('p', { class: 'admin-hint', id: hintId }, hintText))
  }

  const mainId = uid('main')
  const mainHintId = uid('main-hint')
  const onlyMainLocked = bot.isMain === true && bot.onlyMain === true
  const mainInput = el('input', {
    type: 'checkbox',
    role: 'switch',
    id: mainId,
    'aria-describedby': mainHintId,
  })
  mainInput.checked = state.isMain
  if (onlyMainLocked) mainInput.disabled = true
  mainInput.addEventListener('change', () => {
    state.isMain = mainInput.checked
    markEdited()
    updateDirtyUi()
    announce(mainInput.checked ? '已设为 Main Bot（尚未保存）' : '已取消 Main Bot（尚未保存）')
  })

  const workDirId = uid('workdir')
  const workDirHintId = uid('workdir-hint')
  const workDirErrorId = uid('workdir-error')
  const workDirInput = el('input', {
    type: 'text',
    class: 'admin-input',
    id: workDirId,
    value: state.workDir,
    placeholder: '留空使用团队工作区',
    autocomplete: 'off',
    spellcheck: 'false',
    'aria-describedby': `${workDirHintId} ${workDirErrorId}`,
  })
  const workDirError = el('p', {
    class: 'admin-error-text',
    id: workDirErrorId,
    hidden: true,
  })
  workDirInput.addEventListener('input', () => {
    state.workDir = workDirInput.value
    markEdited()
    clearFieldError('workDir')
    updateDirtyUi()
  })

  const extraDirsId = uid('extradirs')
  const extraDirsHintId = uid('extradirs-hint')
  const extraDirsErrorId = uid('extradirs-error')
  const extraDirsInput = el('textarea', {
    class: 'admin-input admin-textarea',
    id: extraDirsId,
    rows: '3',
    placeholder: '/data/shared\n/data/assets',
    autocomplete: 'off',
    spellcheck: 'false',
    'aria-describedby': `${extraDirsHintId} ${extraDirsErrorId}`,
  })
  extraDirsInput.value = state.extraDirs.join('\n')
  const extraDirsError = el('p', {
    class: 'admin-error-text',
    id: extraDirsErrorId,
    hidden: true,
  })
  extraDirsInput.addEventListener('input', () => {
    state.extraDirs = parseExtraText(extraDirsInput.value, state.workDir.trim())
    markEdited()
    clearFieldError('extraDirs')
    updateDirtyUi()
  })

  const workspaceGroup = el('section', {
    class: 'admin-group',
    'aria-labelledby': uid('workspace-title'),
  })
  {
    const heading = el('h3', { class: 'admin-group-title', id: uid('workspace-title') }, '权限与工作区')
    workspaceGroup.append(
      el('div', { class: 'admin-group-head' }, [
        heading,
        el('p', { class: 'admin-group-desc' }, '这些高权限主机设置仅管理员可见，并会立即影响该 Bot 之后的会话。'),
      ]),
      permissionFieldset,
      el('div', { class: 'admin-field' }, [
        el('label', { class: 'admin-switch', for: mainId }, [
          mainInput,
          el('span', { class: 'admin-switch-text' }, '设为主 Bot（Main Bot）'),
        ]),
        el('p', { class: 'admin-hint', id: mainHintId },
          onlyMainLocked
            ? '这是当前唯一的 Main Bot，不能取消；请先将其他 Bot 设为 Main Bot。'
            : 'Main Bot 可以管理其他 Bot、群聊和团队记忆。'),
      ]),
      el('div', { class: 'admin-field' }, [
        el('label', { class: 'admin-label', for: workDirId }, '主工作目录'),
        el('p', { class: 'admin-hint', id: workDirHintId }, '填写主机上的绝对路径（支持 ~），留空则使用团队工作区。'),
        workDirInput,
        workDirError,
      ]),
      el('div', { class: 'admin-field' }, [
        el('label', { class: 'admin-label', for: extraDirsId }, '额外工作目录'),
        el('p', { class: 'admin-hint', id: extraDirsHintId }, '每行一个主机上的绝对路径（支持 ~）；保存时会去重并移除空行。'),
        extraDirsInput,
        extraDirsError,
      ]),
    )
  }

  // --- DSH access group --------------------------------------------------

  const modeName = uid('mode')
  const modeHintId = uid('mode-hint')
  const modeSummaryId = uid('mode-summary')
  const modeInputs = []
  const modeFieldset = el('fieldset', {
    class: 'admin-fieldset',
    'aria-describedby': `${modeHintId} ${modeSummaryId}`,
  })
  modeFieldset.append(el('legend', { class: 'admin-label' }, 'DSH 访问模式'))
  const modeList = el('div', { class: 'admin-choice-list' })
  const modeOptions = [
    {
      value: 'inherit',
      name: '继承',
      description: '默认继承 DSH 的工具、技能与插件，只排除下方拒绝规则中的项。',
    },
    {
      value: 'restrict',
      name: '受限',
      description: '保留基础工具和 Bot 自有能力，按允许规则额外开放 DSH 工具与 MCP。',
    },
  ]
  modeOptions.forEach((option, index) => {
    const id = uid(`mode-${index}`)
    const input = el('input', {
      type: 'radio',
      name: modeName,
      id,
      value: option.value,
    })
    input.checked = state.access.mode === option.value
    input.addEventListener('change', () => {
      if (!input.checked) return
      state.access.mode = input.value
      markEdited()
      syncTargets()
      syncSkillPreview()
      syncModeSummary()
      updateDirtyUi()
      announce(`访问模式已切换为${option.name}（尚未保存）`)
    })
    modeInputs.push(input)
    modeList.append(el('label', { class: 'admin-choice', for: id }, [
      input,
      el('span', { class: 'admin-choice-body' }, [
        el('span', { class: 'admin-choice-title' }, option.name),
        el('span', { class: 'admin-choice-desc' }, option.description),
      ]),
    ]))
  })
  modeFieldset.append(
    modeList,
    el('p', { class: 'admin-hint', id: modeHintId }, '拒绝规则始终优先于允许规则。'),
    el('p', { class: 'admin-mode-summary', id: modeSummaryId }),
  )

  const skillsId = uid('skills')
  const skillsHintId = uid('skills-hint')
  const skillsInput = el('input', {
    type: 'checkbox',
    role: 'switch',
    id: skillsId,
    'aria-describedby': skillsHintId,
  })
  skillsInput.checked = state.access.skills
  skillsInput.addEventListener('change', () => {
    state.access.skills = skillsInput.checked
    markEdited()
    syncSkillPreview()
    updateDirtyUi()
    announce(skillsInput.checked ? '已允许 DSH Skills（尚未保存）' : '已关闭 DSH Skills（尚未保存）')
  })

  const targetList = el('ul', {
    class: 'admin-target-list',
    'aria-label': '主机报告的工具、MCP、插件与连接器',
  })
  const targetRows = []
  targets.forEach((target, index) => {
    const inputId = uid(`target-${index}`)
    const statusId = uid(`target-status-${index}`)
    const input = el('input', {
      type: 'checkbox',
      role: 'switch',
      id: inputId,
      'aria-describedby': statusId,
      'aria-label': `允许使用${kindBadge(target.kind)}“${target.label}”`,
    })
    const status = el('span', { class: 'admin-target-status', id: statusId })
    input.addEventListener('change', () => {
      const allow = input.checked
      state.access = toggleTargetAccess(state.access, target, allow)
      markEdited()
      renderRules()
      syncTargets()
      syncSkillPreview()
      updateDirtyUi()
      announce(`${target.label} 已${allow ? '允许' : '阻止'}（尚未保存）`)
    })
    const row = el('li', { class: 'admin-target' }, [
      el('label', { class: 'admin-target-label', for: inputId }, [
        input,
        el('span', { class: 'admin-target-name' }, target.label),
        el('span', { class: 'admin-badge' }, kindBadge(target.kind)),
        el('span', { class: 'admin-badge admin-badge-soft' }, target.source === 'dsh' ? 'DSH' : sourceBadge(target.source)),
      ]),
      status,
    ])
    targetRows.push({ target, input, status, row })
    targetList.append(row)
  })

  const skillList = el('ul', {
    class: 'admin-skill-list',
    'aria-label': '主机报告的技能',
    tabindex: '0',
  })
  const skillRows = []
  skills.forEach((skill, index) => {
    const status = el('span', { class: 'admin-skill-status', id: uid(`skill-status-${index}`) })
    const row = el('li', { class: 'admin-skill' }, [
      el('span', { class: 'admin-skill-name' }, skill.name),
      el('span', { class: 'admin-badge' }, kindBadge('skill')),
      el('span', { class: 'admin-badge admin-badge-soft' }, sourceBadge(skill.source)),
      status,
    ])
    skillRows.push({ skill, status, row })
    skillList.append(row)
  })

  const dshGroup = el('section', {
    class: 'admin-group',
    'aria-labelledby': uid('dsh-title'),
  })
  {
    const heading = el('h3', { class: 'admin-group-title', id: uid('dsh-title') }, 'DSH 访问权限')
    dshGroup.append(
      el('div', { class: 'admin-group-head' }, [
        heading,
        el('p', { class: 'admin-group-desc' }, '控制该 Bot 可以继承哪些 DSH 工具、MCP、插件、连接器与技能。'),
      ]),
      modeFieldset,
      el('div', { class: 'admin-field' }, [
        el('label', { class: 'admin-switch', for: skillsId }, [
          skillsInput,
          el('span', { class: 'admin-switch-text' }, '允许使用 DSH Skills'),
        ]),
        el('p', { class: 'admin-hint', id: skillsHintId }, '关闭后该 Bot 不能使用 DSH 用户技能；Bot 自身附带的技能不受影响。'),
      ]),
      el('h4', { class: 'admin-subtitle' }, '工具、MCP、插件与连接器'),
      el('p', { class: 'admin-hint' },
        '这里的开关会改写下方的拒绝/允许规则。Bot 自有 MCP 若未在 Bot 能力中启用，则不能在此切换。'),
      targets.length > 0
        ? targetList
        : el('p', { class: 'admin-empty' },
          '主机未报告工具、MCP、插件或连接器清单。仍可在下方手动添加拒绝/允许规则（例如 mcp:notion、plugin:<id>、connector:<id>）。'),
      el('p', { class: 'admin-hint' },
        '工具名支持前缀通配，如 mcp__*。服务、插件和连接器请填准确标识。开关不会移除已有通配规则。'),
      el('h4', { class: 'admin-subtitle' }, '技能'),
      skills.length > 0
        ? skillList
        : el('p', { class: 'admin-empty' }, '主机未报告技能清单。'),
    )
  }

  // --- Rules group -------------------------------------------------------

  const denyRuleInput = el('input', {
    type: 'text',
    class: 'admin-input',
    id: uid('deny-rule'),
    placeholder: '例如 mcp:notion 或 connector:mail',
    autocomplete: 'off',
    spellcheck: 'false',
    maxlength: '200',
    'aria-label': '添加拒绝规则',
    'aria-describedby': uid('deny-rule-error'),
  })
  const denyRuleError = el('p', {
    class: 'admin-error-text',
    id: uid('deny-rule-error'),
    hidden: true,
  })
  // Keep the described-by id and the error element id in sync.
  denyRuleInput.setAttribute('aria-describedby', denyRuleError.id)
  const denyChips = el('div', { class: 'admin-rule-chips' })
  const denyAdd = el('button', { type: 'button', class: 'admin-btn admin-btn-secondary' }, '添加拒绝')

  const allowRuleInput = el('input', {
    type: 'text',
    class: 'admin-input',
    id: uid('allow-rule'),
    placeholder: '例如 web_search 或 mcp:notion',
    autocomplete: 'off',
    spellcheck: 'false',
    maxlength: '200',
    'aria-label': '添加允许规则',
    'aria-describedby': uid('allow-rule-error'),
  })
  const allowRuleError = el('p', {
    class: 'admin-error-text',
    id: uid('allow-rule-error'),
    hidden: true,
  })
  allowRuleInput.setAttribute('aria-describedby', allowRuleError.id)
  const allowChips = el('div', { class: 'admin-rule-chips' })
  const allowAdd = el('button', { type: 'button', class: 'admin-btn admin-btn-secondary' }, '添加允许')

  function setRuleError(bucket, message) {
    const input = bucket === 'deny' ? denyRuleInput : allowRuleInput
    const errorEl = bucket === 'deny' ? denyRuleError : allowRuleError
    if (message) {
      input.setAttribute('aria-invalid', 'true')
      errorEl.textContent = message
      errorEl.hidden = false
    } else {
      input.removeAttribute('aria-invalid')
      errorEl.textContent = ''
      errorEl.hidden = true
    }
  }

  function buildRuleNodes(rules, bucket) {
    if (rules.length === 0) {
      return [el('p', { class: 'admin-empty' }, '暂无规则。')]
    }
    const list = el('ul', {
      class: 'admin-rule-list',
      'aria-label': bucket === 'deny' ? '拒绝规则' : '允许规则',
    })
    const bucketName = bucket === 'deny' ? '拒绝' : '允许'
    for (const rule of rules) {
      const wildcard = rule === '*' || rule.endsWith('*') || rule.endsWith('_')
      const removeId = uid('rule-remove')
      const removeBtn = el('button', {
        type: 'button',
        class: 'admin-chip-remove',
        id: removeId,
        'aria-label': `移除${bucketName}规则 ${rule}`,
        title: '移除规则',
      }, '×')
      removeBtn.addEventListener('click', () => {
        if (busy) return
        state.access = removeRule(state.access, bucket, rule)
        markEdited()
        renderRules()
        syncTargets()
        syncSkillPreview()
        updateDirtyUi()
        announce(`已移除${bucketName}规则 ${rule}（尚未保存）`)
        const input = bucket === 'deny' ? denyRuleInput : allowRuleInput
        input.focus()
      })
      list.append(el('li', { class: 'admin-chip' }, [
        wildcard ? el('span', { class: 'admin-badge', title: '通配规则，需手动移除' }, '通配') : null,
        el('code', { class: 'admin-chip-code' }, rule),
        removeBtn,
      ]))
    }
    return [list]
  }

  function renderRules() {
    denyChips.replaceChildren(...buildRuleNodes(state.access.deny, 'deny'))
    allowChips.replaceChildren(...buildRuleNodes(state.access.allow, 'allow'))
  }

  function addRuleFromInput(bucket) {
    if (busy) return
    const input = bucket === 'deny' ? denyRuleInput : allowRuleInput
    const bucketName = bucket === 'deny' ? '拒绝' : '允许'
    const raw = input.value.trim()
    if (raw === '') {
      setRuleError(bucket, '请输入规则。')
      input.focus()
      return
    }
    const syntaxError = ruleSyntaxError(raw)
    if (syntaxError) {
      setRuleError(bucket, syntaxError)
      input.focus()
      return
    }
    if (state.access[bucket].includes(raw)) {
      setRuleError(bucket, '')
      input.value = ''
      announce(`该${bucketName}规则已存在。`)
      input.focus()
      return
    }
    state.access = addRule(state.access, bucket, raw)
    setRuleError(bucket, '')
    input.value = ''
    markEdited()
    renderRules()
    syncTargets()
    syncSkillPreview()
    updateDirtyUi()
    announce(`已添加${bucketName}规则 ${raw}（尚未保存）`)
    input.focus()
  }

  denyAdd.addEventListener('click', () => addRuleFromInput('deny'))
  allowAdd.addEventListener('click', () => addRuleFromInput('allow'))
  denyRuleInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault()
      addRuleFromInput('deny')
    }
  })
  allowRuleInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault()
      addRuleFromInput('allow')
    }
  })

  const rulesGroup = el('section', {
    class: 'admin-group',
    'aria-labelledby': uid('rules-title'),
  })
  {
    const heading = el('h3', { class: 'admin-group-title', id: uid('rules-title') }, '拒绝与允许规则')
    rulesGroup.append(
      el('div', { class: 'admin-group-head' }, [
        heading,
        el('p', { class: 'admin-group-desc' },
          '工具名可以精确匹配或在末尾加 *。服务使用 mcp:<server>，拒绝规则还支持 plugin:<id>、connector:<id>。拒绝优先于允许。'),
      ]),
      el('div', { class: 'admin-rules' }, [
        el('div', { class: 'admin-rule-box' }, [
          el('h4', { class: 'admin-subtitle' }, '拒绝规则'),
          el('p', { class: 'admin-hint' }, '匹配到的工具、MCP、插件或连接器会被阻止。'),
          denyChips,
          el('div', { class: 'admin-rule-add' }, [denyRuleInput, denyAdd]),
          denyRuleError,
        ]),
        el('div', { class: 'admin-rule-box' }, [
          el('h4', { class: 'admin-subtitle' }, '允许规则'),
          el('p', { class: 'admin-hint' }, '受限模式下可额外允许 DSH 工具和 MCP；拒绝规则优先。'),
          allowChips,
          el('div', { class: 'admin-rule-add' }, [allowRuleInput, allowAdd]),
          allowRuleError,
        ]),
      ]),
    )
  }

  // --- Actions -----------------------------------------------------------

  const dirtyId = uid('dirty')
  const dirtyText = el('span', { class: 'admin-dirty', id: dirtyId }, '没有未保存的更改')
  const resetBtn = el('button', { type: 'button', class: 'admin-btn admin-btn-secondary' }, '重置')
  const saveBtn = el('button', { type: 'submit', class: 'admin-btn admin-btn-primary' }, '保存更改')
  const actions = el('div', { class: 'admin-actions' }, [
    dirtyText,
    el('div', { class: 'admin-action-buttons' }, [resetBtn, saveBtn]),
  ])
  form.setAttribute('aria-describedby', dirtyId)

  form.append(workspaceGroup, dshGroup, rulesGroup, actions)

  root.append(
    el('header', { class: 'admin-head' }, [
      el('h2', { class: 'admin-title', id: titleId }, '管理员主机设置'),
      el('p', { class: 'admin-intro' },
        '修改该 Bot 的权限预设、工作目录、Main Bot 角色与 DSH 访问规则。更改会在保存后写入主机，并影响该 Bot 之后的会话。'),
    ]),
    live,
    errorBox,
    successBox,
    form,
  )

  // --- Field validation --------------------------------------------------

  const fieldErrors = {
    workDir: { input: workDirInput, errorEl: workDirError },
    extraDirs: { input: extraDirsInput, errorEl: extraDirsError },
  }

  function clearFieldError(field) {
    const entry = fieldErrors[field]
    if (!entry) return
    entry.input.removeAttribute('aria-invalid')
    entry.input.removeAttribute('aria-errormessage')
    entry.errorEl.textContent = ''
    entry.errorEl.hidden = true
  }

  function clearFieldErrors() {
    clearFieldError('workDir')
    clearFieldError('extraDirs')
  }

  function showFieldErrors(errors) {
    for (const field of ['workDir', 'extraDirs']) {
      const entry = fieldErrors[field]
      if (!entry) continue
      const message = errors[field]
      if (!message) {
        clearFieldError(field)
        continue
      }
      entry.input.setAttribute('aria-invalid', 'true')
      entry.input.setAttribute('aria-errormessage', entry.errorEl.id)
      entry.errorEl.textContent = message
      entry.errorEl.hidden = false
    }
  }

  function validateWorkspace() {
    const errors = {}
    const workDir = state.workDir.trim()
    if (workDir !== '' && !isLikelyAbsolutePath(workDir)) {
      errors.workDir = '请填写主机上的绝对路径（支持 ~），或留空使用团队工作区。'
    }
    const extras = normalizeExtraList(state.extraDirs, workDir)
    const relative = extras.find(item => !isLikelyAbsolutePath(item))
    if (relative !== undefined) {
      errors.extraDirs = `请填写绝对路径（支持 ~）：${relative}`
    }
    return errors
  }

  function buildPatch() {
    const errors = validateWorkspace()
    const patch = {}
    if (hasPermission) {
      const permission = state.permission
      if (permission !== initial.permission) patch.permission = permission
    }
    const workDir = state.workDir.trim()
    if (!errors.workDir && workDir !== initial.workDir) patch.workDir = workDir
    if (!errors.extraDirs) {
      const extras = normalizeExtraList(state.extraDirs, workDir)
      if (!sameStringArray(extras, initial.extraDirs)) patch.extraDirs = extras
    }
    if (state.isMain !== initial.isMain) patch.isMain = state.isMain
    const access = normalizeAccess(state.access)
    if (!sameAccess(access, initial.access)) patch.dshAccess = access
    return { patch, errors }
  }

  // --- Live UI sync ------------------------------------------------------

  function syncModeSummary() {
    const summary = modeSummaryId ? root.querySelector(`#${modeSummaryId}`) : null
    if (!summary) return
    summary.textContent = state.access.mode === 'restrict'
      ? '受限模式保留基础工具和 Bot 自有能力。要禁用全部工具，请保留拒绝规则 *。'
      : '当前为继承模式：未在拒绝规则中且未关闭的 DSH 项默认可用。'
  }

  function syncTargets() {
    for (const entry of targetRows) {
      const { target, input, status, row } = entry
      const inactive = target.source !== 'dsh' && target.enabled === false
      const broadDeny = state.access.deny.find(rule => rule !== target.pattern && targetMatchesRule(target, rule))
      const manualRemovalRequired = broadDeny !== undefined
      const allowed = inactive ? false : isTargetAllowed(state.access, target)
      input.checked = allowed
      input.disabled = busy || inactive || manualRemovalRequired
      row.dataset.allowed = allowed ? 'true' : 'false'
      row.dataset.inactive = inactive ? 'true' : 'false'
      row.dataset.manual = manualRemovalRequired ? 'true' : 'false'
      if (inactive) {
        status.textContent = '未在 Bot 能力中启用'
      } else if (manualRemovalRequired) {
        status.textContent = `由更宽泛规则 ${broadDeny} 阻止，请在下方规则中手动移除该规则`
      } else if (!allowed) {
        status.textContent = '已阻止'
      } else if (target.source === 'dsh' && target.enabled === false) {
        status.textContent = '允许（主机未启用或受全局限制）'
      } else if (targetNeedsAllow(target) && state.access.mode === 'restrict') {
        status.textContent = '允许（显式允许规则）'
      } else {
        status.textContent = '允许'
      }
    }
  }

  function syncSkillPreview() {
    const dshBlocked = dshSkillBlockedReason(state.access)
    const denied = skillToolDenied(state.access)
    for (const entry of skillRows) {
      const { skill, status, row } = entry
      let usable = false
      let reason = ''
      if (skill.source === 'dsh') {
        usable = dshBlocked === ''
        reason = dshBlocked
      } else if (skill.mode === 'off') {
        usable = false
        reason = '未启用'
      } else if (denied) {
        usable = false
        reason = 'skill 工具被拒绝规则阻止'
      } else if (skill.source === 'builtin' && skill.mode === 'always') {
        usable = false
        reason = '内置技能需按需目录模式'
      } else {
        usable = true
        reason = skill.mode === 'catalog' ? '可用（按需加载）' : '可用'
      }
      row.dataset.effective = usable ? 'true' : 'false'
      status.textContent = usable ? (reason || '可用') : (reason.startsWith('未启用') || reason.startsWith('可用') ? reason : `不可用：${reason}`)
    }
  }

  function syncAllControls() {
    if (hasPermission) {
      for (const input of permissionInputs) input.checked = input.value === state.permission
    }
    mainInput.checked = state.isMain
    workDirInput.value = state.workDir
    extraDirsInput.value = state.extraDirs.join('\n')
    for (const input of modeInputs) input.checked = input.value === state.access.mode
    skillsInput.checked = state.access.skills
    renderRules()
    syncTargets()
    syncSkillPreview()
    syncModeSummary()
    updateDirtyUi()
  }

  function updateDirtyUi() {
    const { patch } = buildPatch()
    const dirty = Object.keys(patch).length > 0
    dirtyText.textContent = busy ? '正在保存…' : dirty ? '有未保存的更改' : '没有未保存的更改'
    dirtyText.dataset.dirty = dirty ? 'true' : 'false'
    saveBtn.disabled = busy || !dirty
    resetBtn.disabled = busy || !dirty
    return dirty
  }

  function disableForm() {
    const controls = [...form.querySelectorAll('input, button, textarea, select')]
    const previous = new Map()
    for (const control of controls) {
      previous.set(control, control.disabled)
      control.disabled = true
    }
    return previous
  }

  function restoreForm(previous) {
    for (const [control, wasDisabled] of previous) {
      if (control.isConnected) control.disabled = wasDisabled
    }
  }

  function applySavedState() {
    const workDir = state.workDir.trim()
    const extras = normalizeExtraList(state.extraDirs, workDir)
    const access = normalizeAccess(state.access)
    state.workDir = workDir
    state.extraDirs = [...extras]
    state.access = cloneAccess(access)
    initial.permission = state.permission
    initial.workDir = workDir
    initial.extraDirs = [...extras]
    initial.isMain = state.isMain
    initial.access = cloneAccess(access)
  }

  // --- Events ------------------------------------------------------------

  resetBtn.addEventListener('click', () => {
    if (busy) return
    state.permission = initial.permission
    state.workDir = initial.workDir
    state.extraDirs = [...initial.extraDirs]
    state.isMain = initial.isMain
    state.access = cloneAccess(initial.access)
    clearAlerts()
    clearFieldErrors()
    setRuleError('deny', '')
    setRuleError('allow', '')
    syncAllControls()
    announce('已重置未保存的更改。')
    if (resetBtn.disabled) {
      const first = form.querySelector('input:not([disabled]), textarea:not([disabled])')
      if (first && typeof first.focus === 'function') first.focus()
    }
  })

  form.addEventListener('submit', async (event) => {
    event.preventDefault()
    if (busy) return
    const { patch, errors } = buildPatch()
    if (errors.workDir || errors.extraDirs) {
      clearAlerts()
      showFieldErrors(errors)
      errorBox.textContent = '请修正标记的工作目录后再保存。'
      errorBox.hidden = false
      const first = errors.workDir ? workDirInput : extraDirsInput
      first.focus()
      return
    }
    if (Object.keys(patch).length === 0) {
      announce('没有需要保存的更改。')
      return
    }
    clearAlerts()
    clearFieldErrors()
    setRuleError('deny', '')
    setRuleError('allow', '')
    busy = true
    const previousDisabled = disableForm()
    root.setAttribute('aria-busy', 'true')
    saveBtn.textContent = '保存中…'
    updateDirtyUi()
    let saved = false
    try {
      await save(patch)
      saved = true
    } catch (error) {
      const message = errorText(error, '保存失败，请重试。')
      errorBox.textContent = `保存失败：${message}`
      errorBox.hidden = false
      if (typeof errorBox.focus === 'function') errorBox.focus()
      announce(`保存失败：${message}`)
    } finally {
      busy = false
      root.removeAttribute('aria-busy')
      saveBtn.textContent = '保存更改'
      restoreForm(previousDisabled)
      if (saved) {
        applySavedState()
        syncAllControls()
        successBox.textContent = '设置已保存。'
        successBox.hidden = false
        announce('设置已保存。')
      } else {
        syncTargets()
      }
      updateDirtyUi()
    }
  })

  container.replaceChildren(root)
  renderRules()
  syncTargets()
  syncSkillPreview()
  syncModeSummary()
  updateDirtyUi()
}
