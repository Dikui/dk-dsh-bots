# `dk-dsh-edge-gateway` 移动 Web（PWA）与极简公网接入指南

本文档对应 `dk-dsh-bots` 的选配扩展模块 `packages/dk-dsh-edge-gateway/`（**不是独立的 DSH 插件**，DSH profile 里永远只需要装 `dk-dsh-bots` 一个插件；本模块不随 `dk-dsh-bots-*.tgz` 默认安装）：
- 通过 `dk-dsh-bots` 内置的轻量脚本 `bin/edge-addon.mjs install` 安装到 `$DSH_HOME/dk-dsh-gateway/addon/`（在开发仓库内直接本地复制，脱离仓库的普通用户自动从公开 GitHub `Dikui/dk-dsh-bots` 下载，也支持 `--source <本地目录|.tgz|URL>` 与 `DK_EDGE_ADDON_URL` 镜像）；
- `dk-dsh-bots` 会自动热加载、热重载（`config.json` 或选配更新后 ~2 秒内生效，无需重启桌面版 DSH）与热卸载，并注入 `dkBots` 门面；
- 升级或重装 `dk-dsh-bots-*.tgz` 后，数据目录中的选配网关仍会保留并自动拉起；
- 内置 `setup-edge-feishu` 技能，可直接在桌面版对 `Chief` 或对外部 Agent 说一句“帮我安装 Edge 网关并配好飞书团队应用”自动走完全流程；
- 公网反向代理（如 Caddy）与加密隧道（如 `frps` / `frpc`）仅回源本机 `127.0.0.1:17900`。

## 1. 在现有桌面版 DSH 中选配安装并开启网关

网关默认**未安装且关闭**（零 SQLite、零监听端口、零事件监听器）。需要对外开放时执行：

```bash
EDGE_ADDON="node <dk-dsh-bots-path>/bin/edge-addon.mjs"

# 1. 选配安装到 ~/.dsh/dk-dsh-gateway/addon/ 并启用（支持免重启热加载，~2s 自动监听 17900）
$EDGE_ADDON install --port 17900
# 离线或镜像安装示例：
# $EDGE_ADDON install --source /path/to/dk-dsh-edge-gateway.tgz --port 17900
# $EDGE_ADDON install --ref main --port 17900

# 2. 通过内置转发调用 edge-cli（新增成员、签发 Token、授权白名单 Bot；未授权 Bot 一律 404）
$EDGE_ADDON cli user add --id alice --name Alice --rate 30 --daily 200 --concurrent 4
$EDGE_ADDON cli token create --user alice --label iphone
$EDGE_ADDON cli grant add --user alice --bot <botId>

# 3. 可选：绑定私有 Bark 推送（--web-url 指向移动 Web，点击通知直达对应 Bot 对话）
$EDGE_ADDON cli push set --user alice \
  --url "https://push.example.com/<deviceKey>" \
  --privacy preview \
  --web-url "https://bot.example.com"
$EDGE_ADDON cli push test --user alice

# 4. 状态、关闭与卸载
$EDGE_ADDON status
$EDGE_ADDON cli disable
$EDGE_ADDON uninstall
```

> 安全提醒：开放给外网成员的 Bot 请在桌面版 DSH 中关闭宿主机写盘与 Shell 权限，并为该 Bot 指定独立工作目录。DSH 桌面/管理面 `3180` 绝不接入公网隧道。

### 方式 C：飞书网页应用 + 单向提醒卡片推送（无需 Bark）

1. 在飞书开放平台创建 **1 个**企业自建应用，同时开启：
   - **网页应用**：移动端与桌面端主页均填 `https://bot.example.com/`（可在飞书管理后台固定到底部导航栏，日常 1 下直达）；
   - **机器人**：仅申请 `im:message:send_as_bot` 权限，**无需**配置事件订阅、卡片回调 URL 或 WebSocket 长连接。
2. 在本机通过 CLI 配置应用凭证与成员 `open_id`（`appSecret` 仅写入 `0600` 权限的 `~/.dsh/dk-dsh-gateway/config.json`，不会回显或下发前端）：

```bash
EDGE_CLI="node <repo-path>/packages/dk-dsh-edge-gateway/bin/edge-cli.mjs"

# 配置飞书自建应用凭证（推荐通过 --app-secret-stdin 或环境变量 DK_EDGE_FEISHU_APP_SECRET 传入，不落明文命令历史）
printf '%s' "<appSecret>" | $EDGE_CLI feishu set \
  --app-id "cli_xxxxxxxxxxxx" \
  --app-secret-stdin \
  --link-mode web_app \
  --web-url "https://bot.example.com"

# 绑定成员飞书 open_id（默认 minimal：零正文不落飞书，仅发提醒卡片 + AppLink 按钮）
$EDGE_CLI push set --user alice --driver feishu --open-id "ou_xxxxxxxxxxxx" --privacy minimal

# 如需在卡片里附带最多 80 字纯文本摘要，可改用 --privacy preview
# $EDGE_CLI push set --user alice --driver feishu --open-id "ou_xxxxxxxxxxxx" --privacy preview

$EDGE_CLI feishu status
$EDGE_CLI push test --user alice
```

> 说明：
> - **纯飞书登录（默认 `authOnly: true`）**：执行 `feishu set` 后默认开启纯飞书白名单登录——隐藏页面上的 Token 输入框，未登录访问 `/` 会自动 `302` 跳转到飞书 OAuth 授权，仅本机绑定了 `open_id` 的白名单成员放行并签发 30 天 `HttpOnly; SameSite=Lax; Secure` 会话 Cookie（服务端拒绝 Bearer Token，Cookie 写操作强制校验 `x-dke-csrf: 1`）。请在飞书开放平台「安全设置 → 重定向 URL」中登记：`https://bot.example.com/v1/auth/feishu/callback`。如需临时同时允许 Bearer Token（给快捷指令/脚本），可在 `feishu set` 时追加 `--allow-token`。
> - **白名单与会话吊销**：使用 `user bind-feishu --id <userId> --open-id <ou_...>` / `user unbind-feishu --id <userId>` 管理成员绑定（`push set --driver feishu` 会在未绑定时自动同步 `open_id`）；使用 `session revoke --user <userId>` 一键吊销该成员全部网页会话。
> - **`linkMode`**：默认 `web_app` 生成 `https://applink.feishu.cn/client/web_app/open?appId=...&mode=appCenter&path=...`（飞书内全屏直达对应 Bot 会话）；若个别移动端版本对 `path` query 兼容不佳，可改用 `--link-mode web_url`（需配合 `--web-url`）降级为 `web_url/open?url=...`。
> - **隐私与安全**：卡片正文一律使用 `plain_text`（防 `@all` / 链接注入），`minimal` 档位下 `replyText` 与失败 `error.message` 均不会发往飞书；配置飞书凭证后，网关会自动把首页 CSP 的 `frame-ancestors` 从 `'none'` 放宽为 `'self' https://*.feishu.cn https://*.larksuite.com` 以兼容飞书桌面端嵌入打开，未配置飞书时保持 `'none'`。
> - **环境变量覆盖**：除 `config.json` 外，也支持 `DK_EDGE_FEISHU_APP_ID`、`DK_EDGE_FEISHU_APP_SECRET`、`DK_EDGE_FEISHU_API_BASE`、`DK_EDGE_FEISHU_AUTHORIZE_BASE`、`DK_EDGE_FEISHU_LINK_MODE`、`DK_EDGE_FEISHU_WEB_URL`、`DK_EDGE_FEISHU_AUTH_ONLY`、`DK_EDGE_FEISHU_AUTO_PROVISION`、`DK_EDGE_FEISHU_DEFAULT_BOTS`、`DK_EDGE_FEISHU_DEFAULT_RATE`、`DK_EDGE_FEISHU_DEFAULT_DAILY`、`DK_EDGE_FEISHU_DEFAULT_CONCURRENT`、`DK_EDGE_FEISHU_DEFAULT_PUSH_PRIVACY`。
> - **选配托管说明**：`dk-dsh-edge-gateway` 属于 `dk-dsh-bots` 的选配安装（不随 `dk-dsh-bots-*.tgz` 默认安装，也**不要**作为独立插件装进 DSH profile）。执行 `$EDGE_CLI install` 会把纯文件副本装到 `~/.dsh/dk-dsh-gateway/addon/`，之后由 `dk-dsh-bots` 启动时自动加载并随主包升级保留；执行 `$EDGE_CLI uninstall` 可卸载并关闭。

#### 团队直接免登模式（共享公共 Bot，无需逐个绑 `open_id`）

如果希望飞书开放平台「应用可用范围」内的同事点开应用就能直接使用，无需管理员逐个查询 `open_id` 和敲 CLI，可以开启自动准入模式：

```bash
EDGE_CLI="node <repo-path>/packages/dk-dsh-edge-gateway/bin/edge-cli.mjs"

# 开启团队免登并指定对全员开放的共享公共 Bot（默认配额 0 = 不限制；重启 DSH 后生效）
$EDGE_CLI feishu auto-provision --enable --bots "<botId1>,<botId2>" --rate 0 --daily 0 --concurrent 0 --push-privacy minimal

# 查看当前配置
$EDGE_CLI feishu status

# 随时关闭免登（退回严格白名单）
$EDGE_CLI feishu auto-provision --disable

# 单独调整某个成员的限流/配额（0 = 不限制）
$EDGE_CLI user quota --id "feishu_ou_xxxxxxxxxxxx" --rate 20 --daily 100 --concurrent 2

# 停用并立即踢掉某个成员的登录态（停用后即使再走 OAuth 回调也会被拦截）
$EDGE_CLI user disable --id "feishu_ou_xxxxxxxxxxxx"
$EDGE_CLI session revoke --user "feishu_ou_xxxxxxxxxxxx"
```

> 行为说明：
> - 同事首次从飞书登录通过后，会自动创建 `feishu_<open_id>` 账号、同步飞书昵称并绑定飞书任务完成卡片推送；每次访问自动获得 `defaultBotIds` 中公共 Bot 的使用与普通设置权限。公共 Bot 的成员范围由网关配置决定，不支持在应用内逐人撤权、隐藏或删除。
> - 所有发往配置为公共共享 Bot 的消息都会自动带 `[姓名] ` 前缀（即使当前只有一人登录）。
> - 三个配额字段（`rateLimitPerMin`、`dailyQuota`、`maxConcurrentRuns`）设为 `0` 时显式表示**不限制**。

#### 在飞书应用内新建 Bot

飞书登录成员（含自动准入成员）可在「Bots → ＋ 新建 Bot」填写名称、角色和指令，点击「创建并打开」。新 Bot 使用默认模型，初始禁用工具，仅向创建者发放网关授权，仍由 DSH 管理端统一管理。可在聊天顶部点击 Bot 调整模型。只读时不可创建，Token 登录不开放此入口。主插件和网关均需支持此功能。

#### 管理 Bot 与共享范围

在 Bot 卡片上点「⋯」、右键或长按。菜单按当前身份显示可用操作：

- **有访问权的成员**可以进入设置、置顶、复制。副本是独立的受限 Bot，不继承历史消息、成员授权或宿主机权限。置顶与隐藏是全局状态，不是个人偏好。
- **创建者**可以隐藏、从「已隐藏」恢复、管理共享成员或删除自己的普通 Bot。共享列表仅列出网关已有账号，未出现的同事需先登录或由管理员建号。授权后对方能看到已有聊天、使用 Bot 并改普通设置；撤权不会收回已读内容。不能撤销自己或创建者的授权。主 Bot 和运行中的 Bot 不能删除。
- **管理员**仅能管理自己已有访问权的 Bot，不自动获得其他人的私有 Bot。可在 Bot 设置中调整权限预设、工作目录、附加目录、主 Bot 身份及 DSH 技能与工具策略。已有授权不自动推定为创建者。开放工具或共享高权限 Bot 前，先确认所有使用者均可信。

管理员默认关闭。由服务器操作员使用网关 CLI 指定，刷新应用查看变化；普通 Token 不继承管理员权限：

```bash
$EDGE_CLI user list
$EDGE_CLI user admin --id "<网关用户 ID>" --enable
# 撤销管理员身份
$EDGE_CLI user admin --id "<网关用户 ID>" --disable
```

## 2. 移动 Web（PWA）与 iOS「添加到主屏幕」

访问 `https://bot.example.com/`（或本地预览 `http://127.0.0.1:17910/`）：
1. 在 Safari 打开页面 → 粘贴个人 `dke_live_...` Token 登录（Token 仅存当前设备 `localStorage`）。
2. 点 Safari 底部「分享」→「添加到主屏幕」，获得全屏安全区原生体验（无地址栏、明暗自适应）。
3. **支持能力**：
   - Bot 列表卡片（`GET /v1/sync`）：运行态绿点、角色徽标、最新消息预览；
   - 对话流（`GET /v1/bots/:botId/messages`）：安全 Markdown（标题/粗体/列表/代码块复制/表格）与图片灯箱；
   - 双向无限历史分页：首屏默认加载最新 30 条，上滑或点击「加载更早消息」按 `before` 游标无限回翻（支持跨 `/new` 对话段分隔与零跳动锚定），切回前台时按 `after` + `hasMore` 自动正向追齐；
   - 发文字 + 相册选图/拍照（前端缩放压缩 JPEG 转 `imageBase64` 直发）；
   - `12s` 同步短等 + `202` 异步 `runId` 轮询，执行中支持「排队 / 插话打断（`steer`）」与「停止（`cancel`）」；
   - 切回前台自动按正向游标增量拉取（积压多页时按 `hasMore` 连续追齐），兼容 `sessionChanged: true` 换段分隔提示；
   - 支持 URL 深链 `?bot=<botId>&run=<runId>`，方便 Bark 点击直接跳回；
   - 内置「设置与推送」抽屉可直接绑定并测试 Bark（支持跳回移动 Web 或拉起 iPhone 快捷指令）。

## 3. 公网反向代理与隧道参考（Caddy + `frps` + Bark）

将 `bot.example.com` 与 `push.example.com` 解析到公网入口机，使用 Caddy 自动签发 HTTPS 证书并仅放行 `/v1/*` 与静态 PWA 白名单：

| 服务 | 监听地址 | 职责 |
| :--- | :--- | :--- |
| `caddy` | `*:80`、`*:443` | 自动 TLS / HTTP→HTTPS 跳转；仅放行 `/v1/*` 与静态 PWA 白名单 |
| `frps` | `0.0.0.0:7000`（回环映射 `127.0.0.1:17900`） | 加密隧道回源本机 Mac 网关 |
| `bark-server` | `127.0.0.1:8080` | 私有 Bark 推送中继 |

`/etc/caddy/Caddyfile` 核心配置示例：

```caddyfile
bot.example.com {
	request_body {
		max_size 5MB
	}
	@api path /v1/*
	handle @api {
		header Cache-Control "no-store"
		reverse_proxy 127.0.0.1:17900 {
			flush_interval -1
			transport http {
				read_timeout 40s
			}
		}
	}
	@pwa path / /index.html /manifest.webmanifest /icon.svg /styles.css /markdown.js /app.js
	handle @pwa {
		reverse_proxy 127.0.0.1:17900
	}
	handle {
		respond "Not Found" 404
	}
}

push.example.com {
	request_body {
		max_size 256KB
	}
	reverse_proxy 127.0.0.1:8080
}
```

## 4. 本地交互演示（不占 `17900`、不碰 `~/.dsh`）

```bash
node <repo-path>/packages/dk-dsh-edge-gateway/src/demo-server.mjs
```

打开 `http://127.0.0.1:17910/`，使用启动日志打印的临时演示 Token（也可通过环境变量 `DEMO_TOKEN=...` 指定）即可体验全部交互（普通回复、深度研究慢任务转 `202`、插话/停止、发图压缩、`/new` 换段、Bark 测试）。
