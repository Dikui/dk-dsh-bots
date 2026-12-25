# dk-dsh-bots 公网接入、中台隔离与 iPhone 快捷指令联动设计方案

- **日期**：2026-12-20
- **基线版本**：`dk-dsh-bots` `0.0.46`（HEAD `0584a32fe`，Batch 3 提交 `af1fcb714` 已彻底移除旧 IM / Phone Link / External API / Connectors）
- **宿主运行时**：本机 DeepSeek Harness `dsh` `0.3.0-rc.4`（内置 Node 24、`node:sqlite`）
- **状态**：设计已定稿（**2026-12-20 极简收拢修订**：已按用户拍板撤除独立插件 `packages/dk-dsh-edge-gateway/` 与独立中台 `~/dsh-edge/home`，改为内置默认关闭模块 `src/edge/` + `src/host/edge-gateway.js` + `bin/edge-cli.mjs`，直接复用现有桌面版 DSH 并内置轻量移动 Web PWA；详见 [edge-mobile-guide.md](../edge-mobile-guide.md)）

---

## 范围与非目标

### 本方案解决的问题
1. **公网访问管道**：面向少数信任的外网用户，无需成员安装 VPN，通过标准可信 HTTPS 稳定接入运行在本机 Mac 的中台（未来平滑迁云）。
2. **安全隔离与模块落位**：`dk-dsh-bots` 保持轻量核心，通过极薄 Cordis 门面与独立插件包解耦；独立 `DSH_HOME` 彻底隔离主力日常环境，杜绝 `state.lock` 抢锁。
3. **无状态短连接与异步体验**：解决原 DS Bot 手机端切后台断 WebSocket/Noise IK 长连接、重连慢、长任务断联和快捷指令难接入的问题，以「同步短等 + 异步 `runId` + 持久化游标增量 + 私有 Bark 推送」支撑 iPhone 快捷指令（Shortcuts）快速交互。

### 明确非目标（Phase 1 不做）
- 不把重型连接器、HTTP 服务、鉴权、推送或管理界面重新塞回 `dk-dsh-bots` 主包。
- 绝不将 DSH Web 主端口（管理面 `127.0.0.1:3180`）暴露到公网。
- 不在手机端运行 Bot 或维护重状态；暂不开发独立 PWA、Web 前端或原生 SwiftUI iOS App（手机端纯粹作为遥控器与提醒接收端）。
- Phase 1 外网网关**仅开放纯交互接口**，不开放外网用户创建、删除或修改 Bot 配置（工作模式模板与成员自建待后续出现真实需求再设计）。
- 首批默认功能 Bot 清单与人设在另一会话单独讨论，不在本方案定死。
- 严禁改动或共享日常主力 `~/.dsh` 目录。

---

## 一、已核实现网基线

### 1.1 `dk-dsh-bots` 0.0.46 与 DSH `0.3.0-rc.4` 代码事实

| 模块 / 文件 | 已核实现状 | 对本方案的约束 |
| :--- | :--- | :--- |
| [src/host/entry.js](../../src/host/entry.js) | 仅声明消费宿主服务（`llm`, `tools`, `systemPrompt`, `sessionController`, `sessions`, `sessionTitle`, `workspaceRegistry`, `connection`） | 对外服务扩展接缝干净 |
| [src/host/store.js](../../src/host/store.js#L1977-L1981) | 当前仅通过 `ctx.provide` 暴露 `dkDshBotsForkRoster({ botOf })` | 需新增极薄、版本化的 `dkBots` Cordis 服务门面 |
| `dsh-api-remote-access` | exact Fetch 路由（即 `/api/bot`）仅面向 owner 浏览器 Cookie，对所有非 owner peer 返回 `403`；且附件池共享 | **外网数据面必须走独立 loopback 网关端口，与 DSH Web 管理面物理分离** |
| [src/host/home-lock.js](../../src/host/home-lock.js) / [src/host/store.js](../../src/host/store.js#L448-L483) | `state.lock` 单写者锁，原生兼容 macOS `ps lstart` 与 Linux `/proc/<pid>/stat` 及跨主机超时回收 | 外网中台必须使用独立 `DSH_HOME`，避免与主力桌面 DSH 互抢写锁导致只读降级；迁 Linux 云端原生兼容 |
| [src/host/channel.js](../../src/host/channel.js#L1428) / [src/host/bot-tasks.js](../../src/host/bot-tasks.js#L1701-L1712) | 原生支持 `mode: 'queue' | 'steer'` 及 `admitSend` / `confirmSessionFlushed` 幂等入队与落盘确认 | 网关直接复用原生排队、插话与落盘屏障语义 |
| [src/host/mobile.js](../../src/host/mobile.js#L786-L884) / [src/host/parts.js](../../src/host/parts.js#L8871) | 群聊 `roomChat` 已有增量快路径；单聊 `chatPage` 目前仅有向历史翻页的 `beforeSeq`；`notices` 为未鉴权纯内存 200 条环形缓冲（重启重置） | 门面层需为单聊补轻量的持久化正向增量查询（基于 `<partSessionId>:<seq>`） |
| [src/host/folders.js](../../src/host/folders.js#L148-L156) / [src/host/privacy.js](../../src/host/privacy.js#L7470-L7514) | `folders.js` 禁止 Bot 目录落在 `DSH_HOME` 内（`teamFolder` 例外）；`privacy.js` 强制 `private: true` Bot 的目录必须与 `teamFolder` 及其他 Bot 目录严格互不重叠 | 预留的租户工作区根目录 `~/dsh-edge/tenants/` 必须与 `~/dsh-edge/home/`（`DSH_HOME`）平级为**兄弟目录** |
| [src/host/roster.js](../../src/host/roster.js#L652-L692) | `updateBot` 在 `actorId !== undefined` 时拦住 `permission` / `private` / `agentPreset`，但未拦住 `dshAccess` 与 `workDir` / `extraDirs` | 未来若开放配置接口，必须在网关层做严格字段白名单，禁止透传原始对象 |

### 1.2 阿里云服务器实查档案（2026-12-20 控制台只读核查）

| 项目 | 实查值 |
| :--- | :--- |
| **产品与实例** | 轻量应用服务器（SWAS）`Ubuntu-<suffix>`（运行中） |
| **实例 ID** | `<swas-instance-id>` |
| **地域** | **日本（东京）`ap-northeast-1`**（海外地域，**免 ICP 备案**，直连全球 LLM API 无阻） |
| **IP 地址** | 公网 `203.0.113.10` ｜ 私网 `<vpc-private-ip>` |
| **镜像与规格** | Ubuntu 26.04 ｜ 国际型 **`2 vCPU / 1 GiB 内存 / 30 GiB ESSD / 200 Mbps 峰值带宽`** |
| **到期时间** | **`2027-01-19 23:59:59`** |
| **安全与域名现状** | 上线前须完成 SSH 密钥对绑定、SWAS 防火墙最小白名单配置与域名接入 |
| **本机 Mac 连通实测** | ICMP `203.0.113.10`：RTT `76.5–107.0ms`（平均 `96.7ms`，4 包中 1 包丢包，属普通国际线路常见波动） |
| **本机工具现状** | 未安装 `aliyun` CLI、`tailscale`、`cloudflared`；已具备 `dsh`（`0.3.0-rc.4`）、`/usr/bin/caffeinate`、`/usr/bin/pmset` |

---

## 二、总体架构与模块落位

### 2.1 端到端拓扑图

```text
                [iPhone 快捷指令 (Shortcuts) / Bark / 桌面小组件]
                      (纯交互遥控器，手机端零 Bot、零重状态)
                                     │
                 无状态 HTTPS 443 (Bearer Token + Idempotency-Key)
                 + 接收自持推送 (https://push.<domain>)
                                     │
         ┌───────────────────────────▼───────────────────────────┐
         │  阿里云东京 SWAS (203.0.113.10, 2C1G, 免备案)          │
         │  - Caddy (自动 TLS / 仅放行 /v1/* / 5MB 上限 / 关缓冲) │
         │  - frps (7000/TCP + TLS 强制加密, 映射仅绑回环 17900)  │
         │  - 私有 bark-server (127.0.0.1:8080, 推送 100% 自持)   │
         │  (总常驻内存 ≈ 70MB，1 GiB 内存充裕)                   │
         └───────────────────────────┬───────────────────────────┘
                                     │ TCP + TLS 反向加密隧道 (抗国内 UDP 丢包)
                                     │ (Mac 主动出站，家宽无需公网 IP / 路由器开端口)
                                     │ [备胎: 若蜂窝网直连丢包严重，域名切 Cloudflare / cloudflared]
                                     │
┌────────────────────────────────────▼────────────────────────────────────┐
│  本机 Mac 独立常驻实例 (DSH_HOME=~/dsh-edge/home, launchd + caffeinate)  │
│                                                                         │
│  frpc ──► 127.0.0.1:17900                                               │
│           ┌─────────────────────────────────────┐  ┌─────────────────┐  │
│           │  packages/dk-dsh-edge-gateway       │  │  DSH Web (管理) │  │
│           │  (独立 DSH 插件, 主力桌面零加载)     │  │  127.0.0.1:3180 │  │
│           │  - 仅写锁持有者启动, 禁绑 0.0.0.0    │  │  绝不接公网隧道  │  │
│           │  - Bearer Token / ACL / 限流 / 审计 │  └────────┬────────┘  │
│           │  - Run 协调 (短等 + 异步 runId)     │           │           │
│           │  - 正向游标增量 + Bark / Webhook    │           │           │
│           │  - BotBackend 适配层 (可换多容器)   │           │           │
│           │  - gateway.sqlite (node:sqlite)     │           │           │
│           └──────────────────┬──────────────────┘           │           │
│                              │ ctx.inject(['dkBots'])       │           │
│           ┌──────────────────▼──────────────────────────────▼────────┐  │
│           │  dk-dsh-bots (轻量 Bot 核心)                              │  │
│           │  - 仅新增单文件 src/host/service-facade.js (~200 行)      │  │
│           │    ctx.provide('dkBots', { apiVersion: 1, ... })         │  │
│           │  - 外网 Bot 默认无 Mac 写盘 / Shell 权限                  │  │
│           └──────────────────────────────────────────────────────────┘  │
└─────────────────────────────────────────────────────────────────────────┘
```

### 2.2 模块职责切分

1. **`dk-dsh-bots` 主包极薄门面（仅新增 `src/host/service-facade.js`，约 200 行，零新依赖）**
   - 在 [index.js](../../index.js) 注册，通过 `ctx.provide('dkBots', service)` 暴露进程内版本化领域原语（零 HTTP、零鉴权、零推送、零 UI）；同步更新 [scripts/rt-contract.mjs](../../scripts/rt-contract.mjs) 契约守卫。
   - 对外原语集合：
     - **写锁与状态**：`getHostState()`（`writable`, `readOnlyReason`, `revision`）、`onWriteLeaseChanged(cb)`（桥接 `rt.readOnly` / `rt.onAdopted`）。
     - **Bot 查询与管理原语**（供本地 CLI 或后续阶段调用，Phase 1 不向公网暴露写接口）：`listBots()`、`getBot(botId)`、`listModels()`、`listEfforts(modelRef)`、`createBot(opts)`、`updateBot(botId, safePatch)`、`deleteBot(botId)`。
     - **消息与正向增量**：
       - `sendMessage({ botId, text, images?, requestId, mode? })`（`mode` 默认 `'queue'`，支持 `'steer'`；复用 `bot-tasks.js` 幂等入队与落盘确认）。
       - `stopBot(botId)`（复用 `rt.stopChat`）。
       - `listMessagesAfter(botId, { sessionId?, afterSeq?, limit? })`（基于 `ctx.sessionController.page` + `rt.displayItems` 新增持久化正向增量查询；遇到换段时返回 `sessionChanged: true` 与新段消息）。
     - **待确认预留**（Phase 1 不暴露公网）：`listInbox({ botIds })`、`answerApproval(id, 'allow-once' | 'reject')`、`answerQuestion(...)`。
     - **事件订阅**：`subscribe(listener)`，统一收敛 `turn.started` / `turn.completed` / `turn.failed` / `turn.stopped`、`inbox.added`、`state.saved`。

2. **同仓独立插件 `packages/dk-dsh-edge-gateway/`（延续现有 `packages/` 范式）**
   - 不进入 [package.json](../../package.json#L34-L49) 的 `files` 发布清单；日常主力桌面 DSH 不加载任何一行网关代码，仅独立外网中台 Profile 同时加载 `dk-dsh-bots` 与 `dk-dsh-edge-gateway`。
   - **禁止**相对路径引用主包 `../../src/host/*`，严格只通过 `ctx.inject(['dkBots'])` 通信；日后需要拆独立仓库时可直接整目录迁出。
   - 目录结构：
     - `index.js`：`inject = ['dkBots']`，仅当 `dkBots.getHostState().writable === true` 时监听 `127.0.0.1:17900`（代码硬约束拒绝绑定 `0.0.0.0`）。
     - `src/backend.js`：`BotBackend` 适配层（当前实现 `CordisDkBotsBackend` 进程内直连；未来迁云多容器时可替换为按 `userId` 转发的 `HttpProxyBackend`，上层 `/v1/*` 与快捷指令零改动）。
     - `src/store.js`：Node 24 内置 `node:sqlite`，落盘 `$DSH_HOME/dk-dsh-gateway/gateway.sqlite`（与 `dk-dsh-bots` 内部 `coordination.sqlite` 彻底解耦），包含 6 张表：`users`、`tokens`、`bot_grants`、`runs`、`push_targets`、`audit_logs`。
     - `src/auth.js`：Bearer `dke_live_<32B random>` 哈希存储 + `timingSafeEqual` 校验、按设备签发/吊销、单 IP 连续鉴权失败熔断、单用户频率与每日配额、严禁 URL Query 传 Token、无权限 Bot 统一返回 `404`。
     - `src/runs.js`：`Idempotency-Key` 幂等去重 + 同步短等（`waitMs` 默认 `12000ms`、上限 `25000ms`）+ 超时自动转后台异步 `runId` 状态机。
     - `src/routes.js`：面向 Shortcuts 扁平 JSON 的 Phase 1 纯交互 `/v1/*` 路由。
     - `src/push.js`：异步重试队列 + 5s 超时 + 去重防刷屏；提供 `BarkDriver`（支持私有 Bark、AES 端到端加密、`group`、`level=timeSensitive`、`url=shortcuts://...`）与预留 `WebhookDriver`（`X-DKE-Signature: sha256=...`）。
     - `bin/cli.mjs`：本地管理 CLI（新增成员、签发/吊销 Token、授权 Bot、测试 Bark 推送、查看健康状态、预留默认 Bot 预设导入钩子）。

---

## 三、公网访问与网络加固方案（东京主路径 + Cloudflare 备胎）

### 3.1 域名采购与 DNS
- 购买 **1 个续费透明的域名**（因东京免备案，阿里云或 Cloudflare 购买均可，`.com` / `.cn` / `.xyz` 均可用）。
- 配置两条 `A` 记录指向 `203.0.113.10`：
  - `bot.<domain>` → `203.0.113.10`（数据面 API 入口）
  - `push.<domain>` → `203.0.113.10`（私有 Bark Server 入口）

### 3.2 阿里云东京服务端配置（`Caddy + frps + bark-server`）
- **基础加固**：
  - 在阿里云控制台绑定 SSH 公钥，SSH 配置关闭密码登录与 root 密码登录。
  - SWAS 防火墙**仅放行 4 个端口**：`22/TCP`（建议尽量限制来源 IP）、`80/TCP`、`443/TCP`（Caddy 自动申请/续期 Let's Encrypt 证书与 HTTPS）、`7000/TCP`（`frps` 隧道端口）。其余端口（含 `8080`、`17900`）全部只绑服务器本机回环，不对外开放。
- **参考 `Caddyfile`**（仅暴露 `/v1/*` 白名单，关闭缓存与流式缓冲，限制请求体 5MB）：
  ```caddyfile
  bot.<domain> {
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
    handle {
      respond "Not Found" 404
    }
  }

  push.<domain> {
    request_body {
      max_size 256KB
    }
    reverse_proxy 127.0.0.1:8080
  }
  ```
  > 可按需在 Caddy 层叠加限流插件（或直接在 `dk-dsh-edge-gateway` 内部按 IP + Token 双维度限流）。
- **参考 `frps.toml` / `frpc.toml` 核心安全要点**（TCP + 强制 TLS，规避国内宽带跨国 UDP 丢包）：
  ```toml
  # 服务端 frps.toml（东京）
  bindPort = 7000
  transport.tls.force = true
  auth.method = "token"
  auth.token = "<强随机 32B+ 密钥>"
  allowPorts = [{ single = 17900 }]
  ```
  ```toml
  # 客户端 frpc.toml（Mac）
  serverAddr = "203.0.113.10"
  serverPort = 7000
  transport.protocol = "tcp"
  transport.tls.enable = true
  transport.tcpMux = true
  auth.method = "token"
  auth.token = "<与服务端一致的强随机密钥>"

  [[proxies]]
  name = "dsh-edge-gateway"
  type = "tcp"
  localIP = "127.0.0.1"
  localPort = 17900
  remotePort = 17900
  # 注：若需更严格回环约束，配合服务端 proxyBindAddr = "127.0.0.1" 确保仅本机 Caddy 可达
  ```
  > 部署时务必在 `frps.toml` 显式配置 `proxyBindAddr = "127.0.0.1"`（并确认 SWAS 防火墙不放通 `17900`），双保险杜绝隧道端口直曝公网。
- **私有 `bark-server` 部署要点**：
  - 使用开源单容器或单二进制部署，数据目录持久化，仅监听 `127.0.0.1:8080`，通过 Caddy 暴露为 `https://push.<domain>`。
  - 所有推送内容不经过任何第三方服务器；若成员仍想更严防窥，亦可同时开启 Bark 客户端 AES-128-CBC 端到端加密。

### 3.3 Cloudflare 1 分钟无痛备胎方案
如果后续 iPhone 5G 蜂窝网在晚高峰实测直连东京出现明显丢包或抖动，可将域名 DNS 托管至 Cloudflare（免费版），切换为 Cloudflare 代理或本机 `cloudflared --protocol http2` 指向 `127.0.0.1:17900`（`bot.<domain>` 域名不变，全员快捷指令零修改）。启用 Cloudflare 时须同步配置 3 条免费规则：
1. **Cache Rule**：匹配 `bot.<domain>/v1/*` → **Bypass Cache**。
2. **WAF Custom Rule**：`Hostname == bot.<domain>` 且 `URI Path 不以 /v1/ 开头` → **Block**。
3. **Rate Limiting**：匹配 `bot.<domain>/v1/*`，单 IP 每 10 秒超过 20 次请求 → **Block**。

### 3.4 纵深安全防护清单（5 层防线）
1. **监听边界**：网关硬约束仅绑 `127.0.0.1:17900`；东京 `frps` 代理仅绑 `127.0.0.1:17900`；DSH Web `127.0.0.1:3180` 永不接隧道。
2. **边缘过滤**：Caddy 仅放行 `/v1/*`（其余一律 `404`），请求体上限 `5MB`，禁用缓存与流式缓冲。
3. **身份与防刷**：高熵 Bearer Token（哈希落盘 + `timingSafeEqual`）+ **严禁 URL Query 传 Token** + 单 IP 连续鉴权失败熔断冷却 + 单用户每分钟/每日请求上限 + `audit_logs` 仅记元数据不落明文密钥。
4. **最小接口面**：Phase 1 仅开放纯交互端点（无建/删/改配置、无宿主路径、无永久审批 `always`），无权限 Bot 一律返回 `404`。
5. **宿主隔离**：独立 `~/dsh-edge/home` + 独立限额 LLM 子 API Key；外网 Bot 默认关闭 Mac 写盘与 Shell 权限。

---

## 四、Phase 1 纯交互 API 与推送契约（Shortcut 专属优化）

所有受保护请求携带 `Authorization: Bearer dke_live_...`，响应保持**顶层扁平字段**，方便 iPhone 快捷指令零多层解析直接取用。

### 4.1 端点契约表（7 个端点）

| 方法与路径 | 鉴权 | 核心用途与关键行为 |
| :--- | :--- | :--- |
| `GET /v1/health` | 无 | 极简探活，仅返回 `{"ok": true, "writable": true}`（不暴露版本号、路径或 Bot 列表） |
| `GET /v1/sync?sinceRevision=<n>` | Bearer | 给小组件与快捷指令选 Bot 用：返回当前用户有权对话的 Bot 列表（`id`, `name`, `running`, `lastPreview`, `cursor`） |
| `POST /v1/bots/:botId/turns` | Bearer + `Idempotency-Key` | 核心交互入口：发文字与可选单步截屏图，支持 `mode: "queue" \| "steer"`、`waitMs` 同步短等与超时异步 `runId` |
| `GET /v1/runs/:runId` | Bearer | 查询后台任务状态与结果；**支持 `?format=text`** 直接返回纯文本 `reply`（快捷指令零 JSON 解析） |
| `POST /v1/runs/:runId/cancel` | Bearer | 中止对应 Bot 正在执行的任务 |
| `GET /v1/bots/:botId/messages?after=<cursor>&limit=30` | Bearer | 持久化正向游标增量拉取（内部编码 `{ partSessionId, seq }`，跨重启有效，换段自动返回 `sessionChanged: true`） |
| `PUT /v1/push/target` | Bearer | 绑定或更新当前用户的私有 Bark 地址（及可选加密密钥、隐私档位 `minimal \| preview`） |

### 4.2 核心请求与响应样例（`POST /v1/bots/:botId/turns`）

**请求体：**
```json
{
  "text": "帮我总结这段会议记录",
  "mode": "queue",
  "imageBase64": "(可选，截屏压缩图直接随请求发送，免两步上传)",
  "imageMime": "image/jpeg",
  "waitMs": 12000
}
```
> `waitMs` 默认 `12000`（上限钳在 `25000ms`，低于 iOS 快捷指令约 `30s` 单步超时与 Caddy `40s` 读超时）。

**分支 A — 12 秒内完成（`200 OK`）：**
```json
{
  "status": "completed",
  "runId": "run_8f3a12",
  "botName": "示例助理",
  "reply": "核心结论如下...",
  "cursor": "eyJzIjoiLi4uIiwicSI6NDF9"
}
```

**分支 B — 超过 12 秒仍在执行（`202 Accepted`）：**
```json
{
  "status": "running",
  "runId": "run_8f3a12",
  "botName": "示例助理",
  "message": "正在后台继续处理，完成后会推送通知"
}
```

### 4.3 交互细节与推送策略
- **多用户共享 Bot 署名**：若某 Bot 被授权给多人使用，网关自动在入站用户文本前拼上发言人标识（如 `[Alice] ...`）；个人专属 Bot 不加前缀。
- **Shortcut 使用定位**：Shortcut 本身是秒触发快捷键，短回复直接系统弹窗 / 语音朗读 / 回写剪贴板，**不在 Shortcut 里硬做富文本排版渲染**；长回复由快捷指令顺手写入苹果「备忘录」或回电脑端中台查看。
- **成员分发方式**：使用 iOS 快捷指令自带的「导入问题（Import Questions）」分享链接，预先填好 `https://bot.<domain>`，成员导入时仅需粘贴个人 `dke_live_...` Token。
- **Bark 推送触发规则**：
  - 仅在异步转后台的任务到达 `completed` / `failed`（或未来开启高权限工具时 `waiting_human`）时触发推送；同步短等已直接返回结果的不发冗余推送。
  - 附带 `group`（按 Bot 分组）、`level=timeSensitive`（失败/待确认）以及回调 URL：`shortcuts://run-shortcut?name=看Bot结果&input=<runId>`，点击锁屏通知自动拉起快捷指令获取纯文本结果。
  - 支持按用户配置 `minimal`（仅提醒不带正文）与 `preview`（带前 80 字摘要；在自有私有 Bark Server 下可放心开启，公网 Bark 下配合 AES-128-CBC 密文）；同时在 `push.js` 预留通用 HMAC `WebhookDriver`（`X-DKE-Signature: sha256=...`）。

---

## 五、本机 Mac 隔离部署、常驻防休眠与迁云路径

### 5.1 独立双根目录布局
```text
~/dsh-edge/
├── home/                      ← 独立 DSH_HOME（独占 state.lock、独立限额 API Key、零接触 ~/.dsh）
│   ├── profiles/edge/         ← 精简 Profile：dsh-base + dsh-web-app + dk-dsh-bots + dk-dsh-edge-gateway
│   ├── dk-dsh-bots/           ← state.json / state.lock / coordination.sqlite / memory/ / workspace/
│   └── dk-dsh-gateway/        ← gateway.sqlite
└── tenants/                   ← 与 DSH_HOME 平级的兄弟预留目录（满足 folders.js + privacy.js 双约束）
```

### 5.2 外网 Bot 默认能力边界
- Phase 1 面向外网用户的 Bot **默认关闭 Mac 硬盘写盘与终端（Shell）权限**，仅保留「多轮对话 + 独立长期记忆 + 联网搜索 + 图文分析」，无需构建复杂沙盘或频繁弹审批卡打断快捷指令。

### 5.3 双 `launchd` LaunchAgents 常驻（用户态，无需 `root`）
1. **`~/Library/LaunchAgents/com.example.dsh-edge.plist`**（`KeepAlive: true`）：
   - 使用 `/usr/bin/caffeinate -i -s` 包住 `DSH_HOME=$HOME/dsh-edge/home dsh --profile edge --no-open --host 127.0.0.1 --port 3180`。
   - **供电提醒**：若当前设备为 MacBook，插电时可息屏/合盖不断网，但拔电合盖带出门时系统仍会休眠断网。
2. **`~/Library/LaunchAgents/com.example.dsh-edge-frpc.plist`**（`KeepAlive: true`）：
   - 常驻运行 `frpc -c $HOME/dsh-edge/frp/frpc.toml`，网络闪断后自动退避重连。

### 5.4 平滑迁云路径（对齐 `2027-01-19` 到期节点）
- **当前 1 GiB 阶段**：`Caddy + frps + bark-server` 常驻仅约 70MB 内存，东京 `2C1G` 完全胜任公网入口与私有推送中继。
- **迁中台上云阶段**：在 `2027-01-19` 到期前视实测体验决定是否续费并升配至 **≥ 2 GiB 内存**（推荐 `2C2G` 及以上）。迁云时将 `~/dsh-edge/` 打包同步至云端（例如 `/srv/dsh-edge/`），若存在自定义绝对路径 `workDir` 则跑一次路径前缀重映射脚本，撤掉 `frps/frpc`，改用 `systemd` / Docker 运行并把 Caddy 反代指向本机 `127.0.0.1:17900`——**域名、Token、iPhone 快捷指令与 Bark 全程零改动**。

---

## 六、分阶段实施与验收路线

| 阶段 | 核心任务 | 验收标准 |
| :--- | :--- | :--- |
| **Stage 1：纯公网管道 15 分钟实测** | 1. 购买域名，配置 `bot.<domain>` / `push.<domain>` A 记录 → `203.0.113.10`；<br>2. 东京绑定 SSH 公钥、配置 SWAS 防火墙（`22/80/443/7000`），部署 `Caddy + frps + bark-server`；<br>3. Mac 跑 `frpc` + 10 行临时 echo 服务（`127.0.0.1:17900`）。 | iPhone **关闭 Wi-Fi 走 5G 蜂窝网**：① `GET /v1/health` 正常；② 快捷指令实测 10 次往返延迟、12s 短等、单步截屏图上传均稳定；③ 私有 Bark 推送秒达。若直连丢包明显，当场评估切换 Cloudflare 备胎。 |
| **Stage 2：Phase 0 底座与薄门面** | 1. 在 `dk-dsh-bots` 新增 `src/host/service-facade.js`（`ctx.provide('dkBots', ...)` + 单聊正向游标 `listMessagesAfter`），同步更新 `scripts/rt-contract.mjs` 与单测；<br>2. 初始化 `~/dsh-edge/home` 与精简 `edge` Profile（配独立限额 LLM 子 API Key）。 | `rt-contract` / `build` / `check` / 受影响单测全过；实测与日常主力 `~/.dsh` 并行启动互不干扰、零 `state.lock` 抢占。 |
| **Stage 3：Phase 1 网关上线与快捷指令分发** | 1. 实现 `packages/dk-dsh-edge-gateway/`（`backend.js` / `store.js` / `auth.js` / `runs.js` / `routes.js` / `push.js` / `bin/cli.mjs`）与单测；<br>2. 配置双 `launchd` 常驻，用真网关替换临时 echo 服务；<br>3. 制作并分享「问 Bot / 截屏问」「看 Bot 结果（Bark 回调）」快捷指令（带 Import Questions）。 | iPhone 5G 实测：快任务 `<=12s` 一步直出；慢任务 `202` 优雅转后台、锁屏切走不中断、完成后私有 Bark 提醒并一键拉起结果；非授权 Bot 返 `404`；主机重启后游标增量无缝衔接。 |
| **Stage 4：延后按需演进** | 1. 接入另一会话定稿的默认功能 Bot 预设清单到 CLI 初始化流程；<br>2. 到期前（`2027-01-19`）评估迁云升配（≥2 GiB）；<br>3. 后续有真实需求再设计工作模式模板、成员自建 Bot、沙盘工具或多容器 `HttpProxyBackend`。 | 按实际迭代另立验收标准。 |
