# `dk-dsh-edge-gateway` Remote MCP 极简公网接入指南

本文档对应 `dk-dsh-bots` 的选配扩展模块 `packages/dk-dsh-edge-gateway/`（`addonApiVersion: 2`，**不是独立的 DSH 插件**，DSH profile 里永远只需要装 `dk-dsh-bots` 一个插件）：
- 通过 `bin/edge-addon.mjs install` 以版本化目录（`$DSH_HOME/dk-dsh-gateway/addon/releases/<sig>/` + 原子指针 `current.json`）安装，无符号链接；
- `dk-dsh-bots` 在调用 `apply()` 前同时校验模块导出 `addonApiVersion === 2` 与清单 `dkBotsAddonApiVersion === 2`，拒绝旧版 v1 插件；
- 公网 `127.0.0.1:17900` 端口**从空路由表仅暴露两个端点**：`GET /v1/health` 与 `POST /mcp`（MCP `2025-11-25` 无状态 Streamable HTTP JSON，强制 `Authorization: Bearer dke_live_...`）；
- 网页中台、飞书 OAuth/卡片、Bark、Webhook、SSE 与 OpenAI 兼容层已彻底移除；成员、Token、Bot 授权与活跃线程管理统一在**本机桌面端 DSH「设置 → 对外访问」**（或 `edge-cli`）完成。

## 1. 初次安装与接入

网关默认**未安装且关闭**（零 SQLite、零监听端口、零事件监听器）。确认先在 DSH 桌面端对目标普通 Bot 开启「允许对外访问（多会话并行）」后，执行：

```bash
EDGE_ADDON="node <dk-dsh-bots-path>/bin/edge-addon.mjs"

# 安装到 ~/.dsh/dk-dsh-gateway/addon/releases/<sig>/ 并写入 current.json
$EDGE_ADDON install --port 17900
$EDGE_ADDON status

# 管理成员、一次性 Token、隔离 Bot 授权（与桌面 UI 共享 SQLite BEGIN IMMEDIATE 迁移锁）
$EDGE_ADDON cli user add --id alice --name Alice --rate 30 --daily 200 --concurrent 4
$EDGE_ADDON cli token create --user alice --label laptop
$EDGE_ADDON cli grant add --user alice --bot researcher
$EDGE_ADDON cli thread list --user alice
$EDGE_ADDON cli connect-info --user alice --url "https://bot.example.com" --lang zh
$EDGE_ADDON cli connect-info --user alice --url "https://bot.example.com" --lang zh --format prompt
$EDGE_ADDON cli connect-info --user alice --url "https://bot.example.com" --lang zh --format skill
```

> 说明：
> - `token create` 签发的明文 `dke_live_...` 仅单次输出，数据库只保存 SHA-256 哈希，永不二次回显。
> - 三个配额参数（`--rate`、`--daily`、`--concurrent`）设为 `0` 表示不限制；`answer_input` 不受新 `send_message` 配额拦截。
> - 升级旧版安装时，`bin/edge-addon.mjs` 会按白名单过滤掉 `config.json` 中废弃的 `feishu` / `bark` / `webhook` 字段，`gateway.sqlite` 会自动以 `BEGIN IMMEDIATE` 迁移到 v2（历史 `runs` 标为 `legacy_readonly = 1` 且对 MCP 不可见）。

## 2. 运维停用与卸载（下线时单独执行）

```bash
EDGE_ADDON="node <dk-dsh-bots-path>/bin/edge-addon.mjs"

# 仅停用网关（保留数据与已安装文件）
$EDGE_ADDON cli disable

# 彻底卸载选配包并关闭开关
$EDGE_ADDON uninstall
```

## 3. 极简 Caddyfile（公网放行 `/mcp`、`/v1/health`、`/v1/uploads*`、`/v1/files/*` 与 OAuth 2.1 审批端点）

将 `bot.example.com` 解析到公网入口机，使用 Caddy 自动签发 HTTPS 证书并经 `frps`/`frpc` 回源本机 `127.0.0.1:17900`：

```caddyfile
bot.example.com {
	@uploads path /v1/uploads /v1/uploads/*
	handle @uploads {
		request_body {
			max_size 64MB
		}
		header Cache-Control "no-store"
		reverse_proxy 127.0.0.1:17900 {
			transport http {
				read_timeout 120s
			}
		}
	}
	@mcp path /mcp /v1/health /v1/files/* /.well-known/oauth-protected-resource /.well-known/oauth-protected-resource/* /.well-known/oauth-authorization-server /oauth/*
	handle @mcp {
		request_body {
			max_size 5MB
		}
		header Cache-Control "no-store"
		reverse_proxy 127.0.0.1:17900 {
			transport http {
				read_timeout 60s
			}
		}
	}
	handle {
		respond "Not Found" 404
	}
}
```

> 安全底线：`127.0.0.1:3180`（DSH 桌面/管理面）绝对禁止接入任何公网隧道。若部署在可信回环反代后，可在 `config.json` 中设置 `"trustedProxy": true` 以按真实客户端 IP 限流。

## 4. 成员接入（推荐：零 Token OAuth 2.1 + 桌面端审批）

公网客户**只需要一个 MCP 地址**（例如 `https://bot.example.com/mcp`），可选配合管理员在 **「设置 → 对外访问」** 中配置的团队**准入短口令**（留空则无需口令）：

1. 客户在支持 MCP OAuth 2.1 的客户端（Claude Code / Codex / Cursor / VS Code / DSH 等）填入 `https://bot.example.com/mcp`；
2. 服务端返回 `401` 与 `WWW-Authenticate`（RFC 9728），客户端自动发现元数据并弹出极简申请页（填写昵称、备注与可选准入短口令）；
3. 管理员在 **「设置 → 对外访问 → 待审批接入申请」**（或 CLI `edge-addon cli request list / approve / deny`）勾选要开放的入口 Bot 并点击 **批准**；
4. 客户浏览器自动回跳，客户端用 PKCE 换取一次性吊销的 `dke_live_...` Bearer 令牌，并通过 `initialize.instructions` 自动拿到 6 个工具用法，全程无需手发密钥或长提示词。
5. **同一用户多端免重复审批（个人短口令 / PIN）**：首次申请时（网页表单或快捷指令）可自设 4–32 位个人短口令（PIN），管理员批准后以 `scrypt` 哈希保存在成员记录上；同一用户接入第 2、3… 个 Agent 或新设备时，填写相同用户名 + PIN 即可免管理员审批自动签发新令牌（连续输错 5 次锁定 10 分钟；忘记 PIN 时留空重新申请走人工审批重置）。
6. **iOS / macOS 快捷指令无 Token 设备配对**：快捷指令不内置任何 Token，首次运行调用纯 JSON 接口 `POST /oauth/device` 提交 `{ applicant_name, member_pin?, passcode?, client_name? }`；若命中已有 PIN 则当场返回 `access_token`，否则返回 `{ status: "pending", request_id, poll_secret }` 并轮询 `POST /oauth/device/poll` 领取一次性令牌，缓存在 `iCloud 云盘/Shortcuts/dk-bots-token.txt`（同一 Apple ID 的多台苹果设备自动同步）。

```bash
# CLI 管理准入短口令、成员 PIN 与待审申请
$EDGE_ADDON cli passcode set --random
$EDGE_ADDON cli passcode show
$EDGE_ADDON cli passcode clear
$EDGE_ADDON cli user pin --id alice --pin 123456
$EDGE_ADDON cli user pin --id alice --clear
$EDGE_ADDON cli request list
$EDGE_ADDON cli request approve --id <req_xxx> --bot <botId>
$EDGE_ADDON cli request deny --id <req_xxx> --reason "未授权"
$EDGE_ADDON cli shortcut --out ./导入DKBot.shortcut
```

也可以在桌面端 **「设置 → 对外访问 → 连接模板 → 下载 iPhone 快捷指令」** 直接导出绑定当前公网地址的零 Token 签名快捷指令（`导入DKBot.shortcut`）。新版快捷指令已支持分享**照片/截图、PDF、任意文件、音视频、网页与文本**，覆盖安装后自动复用现有 `iCloud/Shortcuts/dk-bots-token.txt`，**无需重新注册或审批**。

### 分享到资产入口

分享菜单按入口配置。资产管理使用团队自定义 Skill，普通 Bot 无需配置。升级前先处理旧版未决报告，旧版任务和按钮不会自动转换成新授权。升级 Bots 和网关后，在「设置 → 对外访问 → 连接模板」重新下载快捷指令。使用本地源码时，网关安装命令为 `node bin/edge-addon.mjs install --source ./packages/dk-dsh-edge-gateway`。

#### 配置一次

1. 在「Bots → 设置 → 工具 → 能力」添加自定义 Skill。名称填 `asset-intake`，描述填「按指定分享角色执行资产整理、示例复现与入库报告」，正文粘贴[资产分享技能全文](asset-intake-skill.md)。将技能分配给「资产入口」和「资产管理员」。保留管理员原有的资产工具与审批设置，入口和检查方无需写入工具。
2. 在「资产入口 → Bot 设置 → 分享操作」打开「配置分享操作」。按下表填写，粘贴受限工具配置后保存。只有桌面端所有者可以配置。技能内容不能更改授权。

| 设置 | 值 |
| --- | --- |
| 共享技能名称 | `asset-intake` |
| 默认处理方 | 资产管理员 |
| 检查方（可选） | 先留空。指定复现专员后，将同一 Skill 分配给该内部 Bot，再选择并保存 |
| 默认操作 / 检查操作 | 只入库 / 复现 |
| 确认按钮 / 跳过按钮 | 入库 / 不入库 |

「受限工具（JSON）」粘贴以下内容。此规则将提案限制为指定处理方对本次链接的一次操作，不能授予新权限。写入工具的名称和参数约束由所有者维护。不要省略该规则或将其他写入途径分配给入口和检查方。

```json
{"tool":"asset_plan","source":"patch.source","equals":{"op":"create","patch.lifecycle":"active"}}
```

#### 每次分享

- 分享到「导入DKBot」并选择「资产入口」。未指定检查方时跳过菜单，默认只入库。指定后，菜单第一项是「只入库」，第二项是「复现」。取消选择不会上传附件或发送正文。
- 「只入库」直接派给资产管理员。「复现」按不同链接逐条派发，最多 10 条，超限整批拒绝。复现结果不会自动入库。
- 在「资产入口 → 外部对话」查看报告。选择「入库」只派发对应链接和报告，「不入库」保留记录，「重新检查」只重试该条。普通追问不产生写入授权。更换配置会使旧菜单和旧报告的执行授权失效，需重新分享。
- 「已派发」只表示任务已交给处理方。资产管理员负责查重、提案和核对回执，入口转述结果。需要审批时到「本地资产中心 → 提案」确认。系统不会轮询或自行推断最终入库状态。

快捷指令用 `list_bots({view:"share"})` 获取每个入口的 `share_actions`、`share_ids` 和 `share_defaults`。用所选标签查出 ID，通过 `send_message.share_action` 传递。选择与正文分离，旧 ID 失效时重新选择。使用相同 `idempotency_key` 重发时，操作 ID 必须相同。其他客户端首次只发链接时默认直接处理，复用对话时省略操作表示追问。

### 手动 Token 兜底与模板（9 个 MCP 工具，支持双向附件）

暴露工具：`list_bots`、`send_message`、`prepare_upload`、`answer_input`、`get_run`、`read_messages`、`list_files`、`get_file`、`cancel_run`。
- **上传（最高 64 MB）**：已注册的 OAuth 2.1 / Bearer Agent 无需重配——调用 `prepare_upload` 即可拿到 5 分钟单用途票据 `ticket`（`dke_xfer_...`），用 `PUT /v1/uploads/:upload_id` 或分片 `PUT /v1/uploads/:upload_id/chunks?offset=<n>` + `POST /v1/uploads/:upload_id/complete` 上传，再把 `attachment_ids` 传给 `send_message`；极小资料（≤3 MB）也可直接放进 `send_message.attachments`。
- **下载**：终态 `get_run` / `read_messages` 会附带不透明 `file_id`；`list_files` 列出线程内所有文件，`get_file` 内联读取（≤256 KB）并签发 5 分钟 `download_ticket`，供 `GET /v1/files/:file_id` 流式下载（支持 `Range` 断点续传）。
- **平滑升级**：`gateway.sqlite` 自动从 `v4 → v5` 事务迁移（新增 `uploads`、`thread_files`、`transfer_tickets`），原有成员、Token、PIN、OAuth 记录与线程全部保留。

### 推荐：直接交给客户 AI 使用

在桌面端 **「设置 → 对外访问」** 签发令牌后，弹窗提供两个一键交付操作：
- **复制 AI 一键接入提示词**：已自动填入公网地址与本次一次性 `dke_live_...` 凭证（请通过私密渠道发送），客户粘贴给自己的 AI 即可完成配置并调 `list_bots` 验收；
- **下载 `SKILL.md`**：**不含任何凭证**，客户可放到 `~/.claude/skills/dk-bots/SKILL.md` 或 `~/.codex/skills/dk-bots/SKILL.md`，让 AI 跨会话稳定遵守 `thread_key`、轮询、追问续跑与审批等待约定。

也可以用 CLI 导出占位版提示词或技能文件（永不回显真实令牌）：

```bash
$EDGE_ADDON cli connect-info --user alice --lang zh --format prompt
$EDGE_ADDON cli connect-info --user alice --lang zh --format skill > SKILL.md
```

### 各客户端手动配置模板（免 Token OAuth 2.1 优先）

```bash
# Claude Code（零 Token OAuth 2.1）
claude mcp add --transport http dk-bots https://bot.example.com/mcp
```

```toml
# OpenAI Codex (~/.codex/config.toml，配置后运行 `codex mcp login dk_bots`)
[mcp_servers.dk_bots]
url = "https://bot.example.com/mcp"
# 如改用预签发凭证，再取消下行注释：
# bearer_token_env_var = "DK_BOTS_TOKEN"
# Optional for non-interactive `codex exec`:
# default_tools_approval_mode = "approve"
```

```yaml
# DeepSeek Harness (dsh，使用预签发凭证时)
- id: mcp-dk-bots
  name: '@deepseek-ai/dsh-mcp-client'
  config:
    serverName: dk_bots
    transport: streamable-http
    url: https://bot.example.com/mcp
    headers:
      Authorization: !!js '`Bearer ${process.env.DK_BOTS_TOKEN}`'
```

*(仅支持 stdio 的老客户端可经 `npx mcp-remote https://bot.example.com/mcp` 桥接并自动走 OAuth 申请。)*

## 5. 本地 Remote MCP 演示（不占 `17900`、不碰 `~/.dsh`）

```bash
node <repo-path>/packages/dk-dsh-edge-gateway/src/demo-server.mjs
```
