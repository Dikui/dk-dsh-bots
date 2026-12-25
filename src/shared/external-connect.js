// Dependency-free Remote MCP onboarding prompt, Agent Skill (SKILL.md), and client config builder.
// Safe for both Node and browser environments. Keep in sync with
// packages/dk-dsh-edge-gateway/src/connect-templates.js (the gateway addon ships standalone).

const DEFAULT_BASE_URL = 'https://bot.example.com'
const placeholderToken = '<YOUR_DKE_LIVE_TOKEN>'

export { placeholderToken as PLACEHOLDER_TOKEN }

export function normalizeConnectLang(lang) {
  return String(lang ?? '').trim().toLowerCase().startsWith('zh') ? 'zh' : 'en'
}

export function normalizeConnectBaseUrl(raw) {
  const cleaned = String(raw ?? '').trim().replace(/\/+$/, '')
  const withoutMcp = cleaned.endsWith('/mcp') ? cleaned.slice(0, -4).replace(/\/+$/, '') : cleaned
  const publicBaseUrl = withoutMcp || DEFAULT_BASE_URL
  return {
    publicBaseUrl,
    mcpUrl: `${publicBaseUrl}/mcp`,
    healthUrl: `${publicBaseUrl}/v1/health`,
  }
}

export function buildAiOnboardingPrompt({ publicBaseUrl, bearer = placeholderToken, lang = 'en' } = {}) {
  const { publicBaseUrl: base, mcpUrl, healthUrl } = normalizeConnectBaseUrl(publicBaseUrl)
  const effectiveBearer = String(bearer ?? '').trim() || placeholderToken
  const hasRealBearer = effectiveBearer !== placeholderToken
  const resolvedLang = normalizeConnectLang(lang)

  if (resolvedLang === 'zh') {
    if (!hasRealBearer) {
      return [
        '请帮我接入一个远程 Bot 服务（Remote MCP），默认免填 Token 向中台申请接入；配好后立刻验收并告诉我有哪些可用的 Bot。',
        '',
        '## 1. 服务信息',
        '- 服务名：`dk-bots`（TOML / YAML 标识可用 `dk_bots`）',
        '- 协议：MCP Streamable HTTP（纯 JSON，无状态，支持 `2025-11-25` / `2025-06-18` / `2025-03-26`）',
        `- MCP 地址：\`${mcpUrl}\``,
        `- 健康检查：\`GET ${healthUrl}\``,
        '- 默认认证：**免 Token 申请**（支持 OAuth 2.1 浏览器授权与 `/oauth/device` 配对，均进入中台「设置 → 对外访问 → 待审批接入申请」统一审批）',
        '- 同用户多端免审：首次申请时填写用户名（`applicant_name`）并可选设 4–32 位个人短口令（`member_pin`），中台批准一次后，同一用户的后续 Agent 与快捷指令凭相同用户名 + PIN 即可免审直通。',
        `- 已有预签发凭证时回退：读取环境变量 \`DK_BOTS_TOKEN\`（占位符 \`${placeholderToken}\`），切勿写入 Git 仓库、代码或日志。`,
        '',
        '## 2. 安全要求（必须遵守）',
        '- 严禁把明文凭证写入项目 Git 仓库、源码文件或普通日志；仅保存在环境变量 `DK_BOTS_TOKEN` 或用户级私有配置中。',
        '- 回复中不要原样回显完整凭证。',
        '',
        '## 3. 自动配置（免 Token 优先，按你的客户端能力选一种）',
        `1. **Claude Code（OAuth 2.1 推荐）**：\`claude mcp add --transport http dk-bots ${mcpUrl}\`（不加 \`--header\`，首次连接自动打开授权页提交 \`applicant_name\` 与可选 \`member_pin\`）`,
        '2. **OpenAI Codex（OAuth 2.1 推荐）**（写入 `~/.codex/config.toml` 后运行 `codex mcp login dk_bots`）：',
        '   ```toml',
        '   [mcp_servers.dk_bots]',
        `   url = "${mcpUrl}"`,
        '   # 若改用预签发凭证 DK_BOTS_TOKEN，再取消下行注释：',
        '   # bearer_token_env_var = "DK_BOTS_TOKEN"',
        '   ```',
        `3. **仅支持 stdio 的 MCP 客户端**：\`npx mcp-remote ${mcpUrl}\`（首次连接自动拉起浏览器走 OAuth 申请）。`,
        `4. **无浏览器 / 脚本 / 快捷指令（\`/oauth/device\` 配对）**：向 \`POST ${base}/oauth/device\` 发送 JSON，字段包含 \`applicant_name\`、可选 \`member_pin\` 与 \`client_name\`；若口令匹配会直接返回 \`status: "approved"\` 与 \`access_token\`；否则在管理员批准后携带返回的 \`request_id\` 与 \`poll_secret\` 每 2 秒轮询 \`POST ${base}/oauth/device/poll\`，领到 \`access_token\` 后写入 \`DK_BOTS_TOKEN\` 或用户级私有配置。`,
        `5. **若已提供 \`DK_BOTS_TOKEN\`（${placeholderToken}）**：直接通过 HTTP 请求头 \`Authorization: Bearer \${DK_BOTS_TOKEN}\` 调用 \`${mcpUrl}\`（\`Content-Type: application/json\`、\`Accept: application/json\`、\`MCP-Protocol-Version: 2025-11-25\`）。`,
        '',
        '## 4. 协作约定（9 个工具，支持双向图片/PDF/文件传输）',
        '可用工具：`list_bots`、`send_message`、`prepare_upload`、`get_run`、`answer_input`、`read_messages`、`list_files`、`get_file`、`cancel_run`。',
        '- **先查再问**：首次使用或不确定有哪些 Bot 时，先调 `list_bots`，不要猜测名称。',
        '- **上传资料（最高 64 MB）**：传图片、PDF、Office、音视频或大文件时，先调 `prepare_upload(name, mime?, size?)` 获取 `upload_url`、`attachment_id` 和 5 分钟单用途票据 `ticket`，再用 `curl -X PUT -H "Authorization: Bearer <ticket>" --data-binary @<file> "<upload_url>"` 上传（大于 4 MB 可走 `chunk_url` 分片 + `complete_url`），最后把 `attachment_ids` 传给 `send_message`（无需重启或读取 `DK_BOTS_TOKEN`）。极小资料（总计 ≤3 MB）也可直接放进 `send_message.attachments`。',
        '- **按话题隔离**：同一连续任务复用 `thread_key`；新独立任务换新的 `thread_key`（并发撞车会返回 `409`）。',
        '- **长任务轮询**：`send_message` 最多短等 25s；若返回 `queued` / `running` / `delegating`，每 3–5 秒调 `get_run(run_id)` 直到结束。',
        '- **下载交付物**：终态 `get_run` 或 `read_messages` 会附带不透明 `file_id`；可用 `list_files(bot, thread_key?)` 列出线程内所有文件，`get_file(file_id, offset?, max_bytes?)` 内联读取（≤256 KB）并获取 5 分钟单用途 `download_ticket`，用 `curl -H "Authorization: Bearer <download_ticket>" -o <name> "<download_url>"` 流式下载大文件。',
        '- **追问与审批**：`needs_input` 时把问题转达给我，拿到答复后调 `answer_input(run_id, wait_id, version, answer)`；`waiting_approval` 时告知我正在等待管理员审批，稍后用 `get_run` 复查；需要增量拉历史用 `read_messages`，终止任务用 `cancel_run`。',
        '',
        '## 5. 立刻验收',
        '配置完成后（如需重启客户端才能加载 MCP，请说明重启步骤，并先确认认证已完成）：',
        '1. 调用 `list_bots`；',
        '2. 列出我可用的 Bot 名称与职责说明，并告诉我怎么开始向它们提问。',
      ].join('\n')
    }
    const authLine = `- 访问凭证（Bearer）：\`${effectiveBearer}\`（请先写入环境变量 \`DK_BOTS_TOKEN\` 或用户级私有配置，切勿写入 Git 仓库、代码或日志）`
    return [
      '请帮我接入一个远程 Bot 服务（Remote MCP），配好后立刻验收并告诉我有哪些可用的 Bot。',
      '',
      '## 1. 服务信息',
      '- 服务名：`dk-bots`（TOML / YAML 标识可用 `dk_bots`）',
      '- 协议：MCP Streamable HTTP（纯 JSON，无状态，支持 `2025-11-25` / `2025-06-18` / `2025-03-26`）',
      `- MCP 地址：\`${mcpUrl}\``,
      `- 健康检查：\`GET ${healthUrl}\``,
      '- 认证方式：HTTP 请求头 `Authorization: Bearer <凭证>`',
      authLine,
      '',
      '## 2. 安全要求（必须遵守）',
      '- 严禁把明文凭证写入项目 Git 仓库、源码文件或普通日志；优先保存在环境变量 `DK_BOTS_TOKEN` 或用户级私有配置中。',
      '- 回复中不要原样回显完整凭证。',
      '',
      '## 3. 自动配置（按你的客户端能力选一种）',
      `1. **Claude Code**：\`claude mcp add --transport http dk-bots ${mcpUrl} --header "Authorization: Bearer ${effectiveBearer}"\``,
      '2. **OpenAI Codex**（写入 `~/.codex/config.toml`，并导出 `DK_BOTS_TOKEN`）：',
      '   ```toml',
      '   [mcp_servers.dk_bots]',
      `   url = "${mcpUrl}"`,
      '   bearer_token_env_var = "DK_BOTS_TOKEN"',
      '   # 无交互跑 `codex exec` 时再取消下行注释：',
      '   # default_tools_approval_mode = "approve"',
      '   ```',
      '3. **DeepSeek Harness (dsh)** / Cursor / 其他支持 HTTP MCP 的客户端：按自身格式配置 Streamable HTTP 地址与 `Authorization: Bearer ...` 请求头。',
      `4. **仅支持 stdio MCP**：用 \`npx -y mcp-remote ${mcpUrl} --header "Authorization: Bearer \${DK_BOTS_TOKEN}"\` 桥接。`,
      `5. **无法热加载或不支持 MCP（但可执行命令）**：直接向 \`${mcpUrl}\` 发送 MCP JSON-RPC 2.0 POST（\`Content-Type: application/json\`、\`Accept: application/json\`、\`MCP-Protocol-Version: 2025-11-25\`、\`Authorization: Bearer ...\`），先 \`initialize\` 再调用 \`tools/list\` 与 \`tools/call\`。`,
      '',
      '## 4. 协作约定（9 个工具，支持双向图片/PDF/文件传输）',
      '可用工具：`list_bots`、`send_message`、`prepare_upload`、`get_run`、`answer_input`、`read_messages`、`list_files`、`get_file`、`cancel_run`。',
      '- **先查再问**：首次使用或不确定有哪些 Bot 时，先调 `list_bots`，不要猜测名称。',
      '- **上传资料（最高 64 MB）**：传图片、PDF、Office、音视频或大文件时，先调 `prepare_upload(name, mime?, size?)` 获取 `upload_url`、`attachment_id` 和 5 分钟单用途票据 `ticket`，再用 `curl -X PUT -H "Authorization: Bearer <ticket>" --data-binary @<file> "<upload_url>"` 上传（大于 4 MB 可走 `chunk_url` 分片 + `complete_url`），最后把 `attachment_ids` 传给 `send_message`。极小资料（总计 ≤3 MB）也可直接放进 `send_message.attachments`。',
      '- **按话题隔离**：同一连续任务复用 `thread_key`；新独立任务换新的 `thread_key`（并发撞车会返回 `409`）。',
      '- **长任务轮询**：`send_message` 最多短等 25s；若返回 `queued` / `running` / `delegating`，每 3–5 秒调 `get_run(run_id)` 直到结束。',
      '- **下载交付物**：终态 `get_run` 或 `read_messages` 会附带不透明 `file_id`；可用 `list_files(bot, thread_key?)` 列出线程内所有文件，`get_file(file_id, offset?, max_bytes?)` 内联读取（≤256 KB）并获取 5 分钟单用途 `download_ticket`，用 `curl -H "Authorization: Bearer <download_ticket>" -o <name> "<download_url>"` 流式下载大文件。',
      '- **追问与审批**：`needs_input` 时把问题转达给我，拿到答复后调 `answer_input(run_id, wait_id, version, answer)`；`waiting_approval` 时告知我正在等待管理员审批，稍后用 `get_run` 复查；需要增量拉历史用 `read_messages`，终止任务用 `cancel_run`。',
      '',
      '## 5. 立刻验收',
      '配置完成后（如需重启客户端才能加载 MCP，请说明重启步骤，并先用 HTTP 探活确认凭证有效）：',
      '1. 调用 `list_bots`；',
      '2. 列出我可用的 Bot 名称与职责说明，并告诉我怎么开始向它们提问。',
    ].join('\n')
  }

  if (!hasRealBearer) {
    return [
      'Please connect me to a remote Bot service (Remote MCP) using zero-token onboarding by default, verify it immediately, and tell me which Bots are available.',
      '',
      '## 1. Service Info',
      '- Server name: `dk-bots` (use `dk_bots` where hyphens are disallowed in TOML/YAML)',
      '- Protocol: MCP Streamable HTTP (stateless JSON, supports `2025-11-25` / `2025-06-18` / `2025-03-26`)',
      `- MCP endpoint: \`${mcpUrl}\``,
      `- Health check: \`GET ${healthUrl}\``,
      '- Default auth: **Zero-token onboarding** (supports OAuth 2.1 browser authorization and `/oauth/device` pairing, both routed to the desktop hub approval queue)',
      '- Same-user auto-approval: submit `applicant_name` with an optional 4-32 char personal PIN (`member_pin`). After one admin approval, subsequent Agents and Shortcuts using the same username + PIN auto-approve immediately.',
      `- Pre-issued credential fallback: read from the \`DK_BOTS_TOKEN\` environment variable (placeholder \`${placeholderToken}\`); never commit it to git, code, or logs.`,
      '',
      '## 2. Security Rules (Required)',
      '- Never write plaintext credentials into a git repository, source file, or plain logs; store them only in `DK_BOTS_TOKEN` or user-private config.',
      '- Never echo the full credential back in your reply.',
      '',
      '## 3. Auto-Configuration (Zero-Token First)',
      `1. **Claude Code (OAuth 2.1 recommended)**: \`claude mcp add --transport http dk-bots ${mcpUrl}\` (no \`--header\`; submit \`applicant_name\` and optional \`member_pin\` on first connect).`,
      '2. **OpenAI Codex (OAuth 2.1 recommended)** (add to `~/.codex/config.toml`, then run `codex mcp login dk_bots`):',
      '   ```toml',
      '   [mcp_servers.dk_bots]',
      `   url = "${mcpUrl}"`,
      '   # Uncomment only if using a pre-issued DK_BOTS_TOKEN:',
      '   # bearer_token_env_var = "DK_BOTS_TOKEN"',
      '   ```',
      `3. **stdio-only MCP clients**: \`npx mcp-remote ${mcpUrl}\` (opens browser OAuth on first connect).`,
      `4. **Headless / script / Shortcut (\`/oauth/device\` pairing)**: POST JSON containing \`applicant_name\`, optional \`member_pin\`, and \`client_name\` to \`${base}/oauth/device\`. Matching PIN returns \`status: "approved"\` and \`access_token\` immediately; otherwise poll \`POST ${base}/oauth/device/poll\` with the returned \`request_id\` and \`poll_secret\` every 2 seconds after admin approval, then save the issued \`access_token\` in \`DK_BOTS_TOKEN\` or user-private config.`,
      `5. **If \`DK_BOTS_TOKEN\` (${placeholderToken}) is already provided**: call \`${mcpUrl}\` with \`Authorization: Bearer \${DK_BOTS_TOKEN}\`, \`Content-Type: application/json\`, \`Accept: application/json\`, and \`MCP-Protocol-Version: 2025-11-25\`.`,
      '',
      '## 4. Workflow Rules (9 Tools, Bidirectional Files)',
      'Tools: `list_bots`, `send_message`, `prepare_upload`, `get_run`, `answer_input`, `read_messages`, `list_files`, `get_file`, `cancel_run`.',
      '- **Discover first**: call `list_bots` before guessing any Bot name or ID.',
      '- **Upload files (up to 64 MB)**: call `prepare_upload(name, mime?, size?)` to get `upload_url`, `attachment_id`, and a 5-minute scoped `ticket`, upload bytes via `curl -X PUT -H "Authorization: Bearer <ticket>" --data-binary @<file> "<upload_url>"` (or chunked via `chunk_url` + `complete_url`), then pass `attachment_ids` to `send_message`. Tiny inline payloads (<=3 MB total) may use `send_message.attachments`.',
      '- **Isolate threads**: reuse `thread_key` for one continuous task; pick a fresh `thread_key` for parallel independent tasks (busy threads return `409`).',
      '- **Poll long runs**: `send_message` short-waits up to 25s; if status is `queued`, `running`, or `delegating`, poll `get_run(run_id)` every 3-5 seconds until terminal.',
      '- **Download deliverables**: terminal `get_run` and `read_messages` return opaque `file_id` entries; use `list_files(bot, thread_key?)` to list all thread files and `get_file(file_id, offset?, max_bytes?)` to read inline chunks (<=256 KB) or obtain a 5-minute `download_ticket` for `curl -H "Authorization: Bearer <download_ticket>" -o <name> "<download_url>"`.',
      '- **Questions & approvals**: on `needs_input`, relay the question to me and submit my reply via `answer_input(run_id, wait_id, version, answer)`; on `waiting_approval`, tell me an admin approval is pending and re-check with `get_run`. Use `read_messages` for incremental history and `cancel_run` to abort.',
      '',
      '## 5. Verify Now',
      'Once configured (if a client restart is required to load MCP, explain the restart step after completing auth):',
      '1. Call `list_bots`.',
      '2. List my available Bots with their roles and show me how to start asking them questions.',
    ].join('\n')
  }

  const authLine = `- Bearer credential: \`${effectiveBearer}\` (store it in \`DK_BOTS_TOKEN\` or your user-private config; never commit it to git, code, or logs)`
  return [
    'Please connect me to a remote Bot service (Remote MCP), verify it immediately, and tell me which Bots are available.',
    '',
    '## 1. Service Info',
    '- Server name: `dk-bots` (use `dk_bots` where hyphens are disallowed in TOML/YAML)',
    '- Protocol: MCP Streamable HTTP (stateless JSON, supports `2025-11-25` / `2025-06-18` / `2025-03-26`)',
    `- MCP endpoint: \`${mcpUrl}\``,
    `- Health check: \`GET ${healthUrl}\``,
    '- Auth header: `Authorization: Bearer <credential>`',
    authLine,
    '',
    '## 2. Security Rules (Required)',
    '- Never write the plaintext credential into a git repository, source file, or plain logs; prefer the `DK_BOTS_TOKEN` env var or user-private config.',
    '- Never echo the full credential back in your reply.',
    '',
    '## 3. Auto-Configuration (Pick What Matches Your Client)',
    `1. **Claude Code**: \`claude mcp add --transport http dk-bots ${mcpUrl} --header "Authorization: Bearer ${effectiveBearer}"\``,
    '2. **OpenAI Codex** (add to `~/.codex/config.toml` and export `DK_BOTS_TOKEN`):',
    '   ```toml',
    '   [mcp_servers.dk_bots]',
    `   url = "${mcpUrl}"`,
    '   bearer_token_env_var = "DK_BOTS_TOKEN"',
    '   # Optional for non-interactive `codex exec`:',
    '   # default_tools_approval_mode = "approve"',
    '   ```',
    '3. **DeepSeek Harness (dsh)** / Cursor / other HTTP MCP clients: configure Streamable HTTP with the `Authorization: Bearer ...` header in your own MCP config.',
    `4. **stdio-only MCP clients**: bridge via \`npx -y mcp-remote ${mcpUrl} --header "Authorization: Bearer \${DK_BOTS_TOKEN}"\`.`,
    `5. **No MCP or cannot hot-reload (shell available)**: POST standard MCP JSON-RPC 2.0 requests to \`${mcpUrl}\` with \`Content-Type: application/json\`, \`Accept: application/json\`, \`MCP-Protocol-Version: 2025-11-25\`, and \`Authorization: Bearer ...\`. Call \`initialize\`, then \`tools/list\` and \`tools/call\`.`,
    '',
    '## 4. Workflow Rules (9 Tools, Bidirectional Files)',
    'Tools: `list_bots`, `send_message`, `prepare_upload`, `get_run`, `answer_input`, `read_messages`, `list_files`, `get_file`, `cancel_run`.',
    '- **Discover first**: call `list_bots` before guessing any Bot name or ID.',
    '- **Upload files (up to 64 MB)**: call `prepare_upload(name, mime?, size?)` to get `upload_url`, `attachment_id`, and a 5-minute scoped `ticket`, upload bytes via `curl -X PUT -H "Authorization: Bearer <ticket>" --data-binary @<file> "<upload_url>"` (or chunked via `chunk_url` + `complete_url`), then pass `attachment_ids` to `send_message`. Tiny inline payloads (<=3 MB total) may use `send_message.attachments`.',
    '- **Isolate threads**: reuse `thread_key` for one continuous task; pick a fresh `thread_key` for parallel independent tasks (busy threads return `409`).',
    '- **Poll long runs**: `send_message` short-waits up to 25s; if status is `queued`, `running`, or `delegating`, poll `get_run(run_id)` every 3-5 seconds until terminal.',
    '- **Download deliverables**: terminal `get_run` and `read_messages` return opaque `file_id` entries; use `list_files(bot, thread_key?)` to list all thread files and `get_file(file_id, offset?, max_bytes?)` to read inline chunks (<=256 KB) or obtain a 5-minute `download_ticket` for `curl -H "Authorization: Bearer <download_ticket>" -o <name> "<download_url>"`.',
    '- **Questions & approvals**: on `needs_input`, relay the question to me and submit my reply via `answer_input(run_id, wait_id, version, answer)`; on `waiting_approval`, tell me an admin approval is pending and re-check with `get_run`. Use `read_messages` for incremental history and `cancel_run` to abort.',
    '',
    '## 5. Verify Now',
    'Once configured (if a client restart is required to load MCP, explain the restart step and probe via HTTP first to confirm the credential works):',
    '1. Call `list_bots`.',
    '2. List my available Bots with their roles and show me how to start asking them questions.',
  ].join('\n')
}

export function buildAgentSkillMarkdown({ publicBaseUrl, lang = 'en' } = {}) {
  const { mcpUrl, healthUrl } = normalizeConnectBaseUrl(publicBaseUrl)
  const resolvedLang = normalizeConnectLang(lang)

  if (resolvedLang === 'zh') {
    return [
      '---',
      'name: dk-bots',
      'description: 通过远程 MCP 服务调用已授权的 DK Bots 专家 Bot（支持多轮线程、异步轮询、追问续跑与审批等待）。',
      '---',
      '',
      '# DK Bots 远程协作技能',
      '',
      '本文件不含任何密钥，可安全提交或跨会话复用。连接凭证请通过已配置的 MCP 服务或环境变量 `DK_BOTS_TOKEN` 提供。',
      '',
      '## 安装位置',
      '- Claude Code：`~/.claude/skills/dk-bots/SKILL.md`',
      '- OpenAI Codex：`~/.codex/skills/dk-bots/SKILL.md`',
      '- 通用 Agent：`~/.agents/skills/dk-bots/SKILL.md`',
      '',
      '## 连接参考',
      `- MCP 地址：\`${mcpUrl}\``,
      `- 健康检查：\`GET ${healthUrl}\``,
      '- 认证方式：优先免 Token 通过 MCP OAuth 2.1 或 `/oauth/device` 配对申请（同用户凭个人短口令 PIN 多端免审直通），也可使用环境变量 `DK_BOTS_TOKEN`',
      '',
      '## 工具与使用约定',
      '1. `list_bots`：首次使用或不确定有哪些 Bot 时先调用，不要猜测 Bot 名称。',
      '2. `prepare_upload(name, mime?, size?)`：上传图片、PDF、Office、音视频或大文件（最高 64 MB）前调用，获取 `upload_url`、`attachment_id` 与 5 分钟单用途 `ticket`，用 `curl -X PUT -H "Authorization: Bearer <ticket>" --data-binary @<file> "<upload_url>"` 上传（大于 4 MB 可走 `chunk_url` 分片 + `complete_url`）。',
      '3. `send_message(bot, text?, attachment_ids?, attachments?, thread_key?, wait_ms?, idempotency_key?)`：发送文字和/或附件（极小资料 ≤3 MB 可直接用 `attachments` 内联）；同一连续话题复用同一个 `thread_key`，新任务换新的 `thread_key`（同线程并发会返回 `409`）。',
      '4. `get_run(run_id)`：若 `send_message` 返回 `queued` / `running` / `delegating`，每 3–5 秒轮询直到进入终态（`completed` / `failed` / `stopped`）。',
      '5. `answer_input(run_id, wait_id, version, answer)`：状态为 `needs_input` 时，先把问题转达给用户，拿到回复后回传续跑（不受发送配额拦截）。',
      '6. `waiting_approval`：告知用户正在等待服务端管理员审批，稍后用 `get_run` 复查状态。',
      '7. `read_messages(bot, thread_key?, after_cursor?, limit?)`：按游标增量读取线程消息；`cancel_run(run_id)`：取消运行中的任务。',
      '8. `list_files(bot, thread_key?)` / `get_file(file_id, offset?, max_bytes?)`：列出并读取 Bot 交付物或线程附件（内联 ≤256 KB，大文件可用返回的 `download_ticket` + `curl -H "Authorization: Bearer <download_ticket>"` 流式下载）。',
      '',
      '## 安全底线',
      '- 不要在回复、代码、提交记录或普通日志中打印完整 Bearer 凭证。',
    ].join('\n')
  }

  return [
    '---',
    'name: dk-bots',
    'description: Collaborate with authorized remote DK Bots specialists over Remote MCP (threaded sessions, polling, interactive follow-ups, and approvals).',
    '---',
    '',
    '# DK Bots Remote Collaboration Skill',
    '',
    'This skill contains NO credentials and is safe to store across sessions. Provide credentials via your configured MCP server or the `DK_BOTS_TOKEN` environment variable.',
    '',
    '## Install Paths',
    '- Claude Code: `~/.claude/skills/dk-bots/SKILL.md`',
    '- OpenAI Codex: `~/.codex/skills/dk-bots/SKILL.md`',
    '- Generic Agents: `~/.agents/skills/dk-bots/SKILL.md`',
    '',
    '## Connection Reference',
    `- MCP endpoint: \`${mcpUrl}\``,
    `- Health check: \`GET ${healthUrl}\``,
    '- Auth: zero-token MCP OAuth 2.1 or `/oauth/device` pairing (same-user clients with a personal PIN auto-approve), or `DK_BOTS_TOKEN` env var',
    '',
    '## Tools & Workflow',
    '1. `list_bots`: call first when starting or unsure which Bots exist; never guess Bot names.',
    '2. `prepare_upload(name, mime?, size?)`: call before uploading images, PDFs, Office docs, audio, video, or large files (up to 64 MB) to obtain `upload_url`, `attachment_id`, and a 5-minute scoped `ticket`, then upload with `curl -X PUT -H "Authorization: Bearer <ticket>" --data-binary @<file> "<upload_url>"` (or chunked via `chunk_url` + `complete_url`).',
    '3. `send_message(bot, text?, attachment_ids?, attachments?, thread_key?, wait_ms?, idempotency_key?)`: send text and/or attachments (tiny payloads <=3 MB may be passed inline via `attachments`); reuse `thread_key` for a continuous thread and use a new `thread_key` for independent parallel tasks (busy threads return `409`).',
    '4. `get_run(run_id)`: when `send_message` returns `queued`, `running`, or `delegating`, poll every 3-5 seconds until terminal (`completed`, `failed`, or `stopped`).',
    '5. `answer_input(run_id, wait_id, version, answer)`: on `needs_input`, ask the user and submit their answer to continue (not blocked by send quotas).',
    '6. `waiting_approval`: tell the user an admin approval is pending in DSH, then re-check with `get_run`.',
    '7. `read_messages(bot, thread_key?, after_cursor?, limit?)`: incrementally read thread history by cursor; `cancel_run(run_id)`: cancel an active run.',
    '8. `list_files(bot, thread_key?)` / `get_file(file_id, offset?, max_bytes?)`: list and fetch Bot deliverables or thread attachments (inline <=256 KB, or stream large files via `download_ticket` + `curl -H "Authorization: Bearer <download_ticket>"`).',
    '',
    '## Security Rules',
    '- Never print full Bearer credentials in replies, source files, commits, or logs.',
  ].join('\n')
}

export function buildConnectInfo({ publicBaseUrl, userId = null, lang = 'en' } = {}) {
  const { publicBaseUrl: base, mcpUrl, healthUrl } = normalizeConnectBaseUrl(publicBaseUrl)
  const resolvedLang = normalizeConnectLang(lang)
  return {
    userId: userId ?? null,
    publicBaseUrl: base,
    mcpUrl,
    healthUrl,
    placeholderToken,
    templates: {
      aiPrompt: buildAiOnboardingPrompt({ publicBaseUrl: base, bearer: placeholderToken, lang: resolvedLang }),
      aiSkill: buildAgentSkillMarkdown({ publicBaseUrl: base, lang: resolvedLang }),
      claudeCode: `claude mcp add --transport http dk-bots ${mcpUrl}`,
      codex: [
        '[mcp_servers.dk_bots]',
        `url = "${mcpUrl}"`,
        '# Zero-token OAuth: run `codex mcp login dk_bots` (or uncomment below if using DK_BOTS_TOKEN):',
        '# bearer_token_env_var = "DK_BOTS_TOKEN"',
        '# Optional for non-interactive `codex exec`:',
        '# default_tools_approval_mode = "approve"',
      ].join('\n'),
      dsh: [
        '- id: mcp-dk-bots',
        "  name: '@deepseek-ai/dsh-mcp-client'",
        '  config:',
        '    serverName: dk_bots',
        '    transport: streamable-http',
        `    url: ${mcpUrl}`,
        '    headers:',
        "      Authorization: !!js '`Bearer ${process.env.DK_BOTS_TOKEN}`'",
      ].join('\n'),
      mcpRemote: `npx mcp-remote ${mcpUrl}`,
    },
  }
}
