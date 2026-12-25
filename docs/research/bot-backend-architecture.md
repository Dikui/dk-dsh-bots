# 现代 AI Bot 类产品后端架构深度调研

> 调研日期：2026-12-11
> 目标路径：`docs/research/bot-backend-architecture.md`
> 姊妹篇：[proactive-superagent-backend-architecture.md](./proactive-superagent-backend-architecture.md)（聚焦 `dsh-superagent-prototype`、`Always-On Agent`、`OpenAI Dots` / `OpenDots`、`Claude Duet` 与 `Meta Muse`）
> 调研原则：仅采信一手来源（官方 GitHub 仓库源码、官方文档与规范）；对闭源 SaaS 产品明确区分官方公开披露与未公开实现边界。

---

## 1. 调研范围与一手来源声明

现代 AI Bot 类产品已经从早期的“无状态一问一答 Webhook 转发器”，演进为具备**持久身份、多轮异步执行、跨会话记忆、定时/事件主动唤醒、多端/IM 接入、计算机/浏览器操作与权限审批闭环**的常驻型智能体系统（Always-on Agent Runtime）。本次调研选取五类代表性项目/产品作为核心样本：

| 调研对象 | 定位与类型 | 一手来源（官方仓库 / 官方文档） | 核查分支 / 边界说明 |
| :--- | :--- | :--- | :--- |
| **DeepSeek Harness (`dsh`)** | 开源 Agent 运行时底座（Node.js / TypeScript + Cordis 微内核） | [deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness) | `master` 分支；完整源码与 `docs/` 架构文档 |
| **DS-Bot** | 开源长驻多 Bot 团队后端（基于 `dsh` 插件 + Electron + Docker） | [Fei-Craft/DS-Bot](https://github.com/Fei-Craft/DS-Bot) | `main` 分支（v0.4.x / DSH `0.2.2-rc.5`）；完整 `ds-bot/src/host/` 源码与 `docs/` |
| **Grok Bot & Grok Build** | 闭源云托管多 Bot 平台（Grok Bot） + 开源 Rust Agent Harness（`grok-build`） | [docs.x.ai/grok-bot](https://docs.x.ai/grok-bot/skills-routines-and-automations)、[grok.com/product/bot](https://grok.com/product/bot)、[xai-org/grok-build](https://github.com/xai-org/grok-build) | Grok Bot 为闭源 SaaS，仅采信 `docs.x.ai` 与 `grok.com` 公开产品/功能边界，不臆测内部 VM 编排器实现；`grok-build` 核查 `main` 分支源码与用户指南 |
| **OpenClaw** | 开源本地优先单进程 Gateway + 多通道多 Agent 平台（TypeScript） | [openclaw/openclaw](https://github.com/openclaw/openclaw) | `main` 分支；`docs/architecture/`、`docs/gateway/`、`docs/concepts/` |
| **NanoClaw** | 开源“每会话独立容器 + 凭证隔离网关”编排框架（TypeScript + Docker） | [qwibitai/nanoclaw](https://github.com/qwibitai/nanoclaw) | `main` 分支；`docs/` 与源码契约文档 |

---

## 2. Bot 类产品的后端核心问题域

传统 LLM 应用的后端通常是“请求-响应”无状态代理（HTTP API 转发 + 历史截断）；而常驻型 Bot 后端必须同时解决八个工程问题：

1. **进程拓扑与写锁边界**：常驻守护进程（Daemon）、桌面宿主（Electron）与 Web/CLI 如何共享数据目录而不发生状态覆盖竞争。
2. **网关与多通道适配（Ingress / Egress）**：如何把 Web UI、移动端加密链路、本地 API/MCP 与异构 IM（微信、QQ、飞书、Slack、Discord、Telegram 等）折叠为统一会话事件，同时处理各平台迥异的回复窗口、卡片能力与限流。
3. **Turn / Step 循环与中断转向（Steering / Recovery）**：Agent 在多步工具调用中如何安全地接收用户插话（`steer`）、排队（`followup`）、长耗时命令后台化，以及在进程重启或崩溃后恢复未完成轮次。
4. **多 Bot 编排与防失控机制**：多个具名 Bot 在私聊与群聊中如何派活（`delegate_work` / `calls`）、防止循环互 `@` 死循环、追踪有向等待环（wait-cycle）与控制上下文字节预算。
5. **状态存储与长期记忆**：会话日志（Append-only JSONL）、关系调度状态（SQLite）与长期记忆（Markdown 知识库）各自承担什么职责，如何防止提示词注入污染记忆与索引。
6. **主动调度与事件驱动（Routines / Schedules / Heartbeat）**：定时任务、Webhook 触发与后台自检如何以低 Token 成本唤醒空闲或运行中的 Bot。
7. **执行沙箱与计算机/浏览器操作**：Shell、文件系统、浏览器登录态（Cookie/Partition）与 GUI 操作（Computer Use）如何在安全边界内运行。
8. **审批、权限与密钥防泄漏（HITL & Secrets）**：高危工具拦截、人工审批挂起/唤醒、凭证在出站边界注入与输出脱敏。

```text
+-----------------------------------------------------------------------------+
|                        Clients / Channels / Triggers                        |
|   Web/Desktop UI | E2E Phone/Relay | IM Platforms | Local API/MCP | Cron    |
+--------------------------------------+--------------------------------------+
                                       | (WS / HTTP / SSE / IM Long-Poll/Webhook)
+--------------------------------------v--------------------------------------+
|                      Host Control Plane & Gateway Layer                     |
|  - Auth & Pairing   - Single-Writer Lock   - Channel Normalizer             |
|  - Approval Gates   - Idempotency & Routing                                 |
+--------------------------------------+--------------------------------------+
                                       |
+--------------------------------------v--------------------------------------+
|                   Agent Orchestration & Turn/Step Engine                    |
|  - Session Store / Pool       - Turn & Steering Queue   - Subagent/Team     |
|  - Coordination Ledger (DB)   - Compaction / Parts      - Recovery          |
+-------+------------------------------+------------------------------+-------+
        |                              |                              |
+-------v--------+            +--------v-------+             +--------v-------+
| LLM & Inference|            | Memory & State |             | Execution Seam |
| Model Adapter  |            | JSONL / SQLite |             | Host / Docker  |
| Retry / Meter  |            | Markdown / FTS |             | Browser / CUA  |
| Secret Redact  |            | Provenance/Tidy|             | Cred Gateway   |
+----------------+            +----------------+             +----------------+
```

---

## 3. 五大代表架构深度拆解

### 3.1 DeepSeek Harness (`deepseek-ai/deepseek-harness`)

DeepSeek Harness（`dsh`）是底层的可组合 Agent 运行时，核心设计哲学是 **“Everything is a Plugin（万物皆插件）”**，并不存在特权内核，整个后端运行在内嵌的 **Cordis** IoC 容器之上（[docs/architecture.md](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/architecture.md)）。

#### （1）微内核与分层装配（Cordis + Profiles + Bundles）
* **插件与可逆副作用模型**：每个模块是一个 Cordis `Service` 或函数插件，通过 `inject` 声明依赖服务（如 `ctx.llm`、`ctx.tools`、`ctx.sessions`、`ctx.agents`），无需硬编码启动顺序；所有工具、提示词段、事件监听与适配器都通过 `ctx.effect()` / `ctx.on()` 注册，插件卸载或热重载（`dsh-hmr`）时可逆回滚（[docs/cordis-primer.md](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/cordis-primer.md)）。
* **Profile 与 Bundle 叠层**：运行时通过 `--profile <name>`（内置 `web`、`headless`、`sdk`、`sdk-preset`、`sdk-minimal`、`acp`）按顺序叠加 Bundle 与补丁：`dsh-base` 提供底层能力（模型、工具、持久化、沙箱/审批策略、凭证与遥测），上层再挂载 `dsh-web-app`（Web 服务）、`dsh-sdk-app`（JSON-RPC 服务）、`dsh-acp-app`（ACP 自动化服务）或 `dsh-headless`（无服务单次运行）（[docs/architecture.md](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/architecture.md#L13-L40)）。
* **事件驱动三域与调度模式**：Cordis 事件支持 `emit`（异步广播）、`waterfall`（洋葱圈/环绕中间件，需调用 `next()` 委托或短路返回）、`parallel`、`serial`、`bail` 五种契约（[docs/cordis-primer.md](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/cordis-primer.md#L15-L35)）。Harness 将事件分为 **Session 持久事件**（落盘并经 `session/event` 广播）、**Agent 实时控制事件**（`agent/*`）与 **能力策略事件**（`fs/*`、`tools/*`、`telemetry/*`）（[docs/architecture.md](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/architecture.md#L69-L81)）。

#### （2）Turn / Step 状态机与持久化契约
* **Turn 与 Step 的严格边界**：一个 `turn` 包含零个或多个 `step`，每个 `step` 对应一次模型请求及其触发的工具执行流水线（`tool/call` → `tools/pre-execute` → `tools/execute` → `tools/post-execute` → `tool/result`）。`agent/pre-step`（waterfall）允许插件改写、注入或直接 `reject` 本步输入（[docs/agent-lifecycle.md](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/agent-lifecycle.md)）。
* **Model-visible means logged（日志即真相）**：模型看到的上下文由 `deriveMessages()` 直接从 Session 日志投影得出。流式增量通过内存瞬态事件 `agent/assistant-stream` 推给前端，而结算结果（含紧凑带时序的流载荷）原子写入 `assistant/message` 或失败记录 `assistant/attempt`，确保断线恢复与 `fork` 均可重放（[docs/architecture.md](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/architecture.md#L130-L139)）。
* **分代格式迁移**：Session JSONL 采用版本化文件名（`session.jsonl[.zstd]`、`session.vN.jsonl[.zstd]`），写入前先校验并原子发布新一代文件，绝不就地覆盖历史代文件（[docs/architecture.md](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/architecture.md#L134)）。

#### （3）API 网关与能力接缝（Typert + Capability Seams）
* **编译期契约生成型 RPC 网关（Typert）**：后端服务通过 `@Remote` / `@RemoteScope` 装饰器声明远程方法，构建期通过 TypeScript AST 生成 Host 校验描述、Wire 编解码器与 Client 类型声明；运行期通过 `remotes → gateway → connection → webserver` 链路统一鉴权、解析 `Agent`/`Session` 句柄并执行方法（[docs/api-gateway.md](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/api-gateway.md)）。流式输出支持多路复用 WebSocket `/api/remote.mux` 与双向 `RemoteStream<Out, In>`。
* **可替换能力接缝（Seams）**：`ctx.llm`（模型适配）、`ctx.fs` / `ctx.subprocess` / `ctx.shell` / `ctx.execHosts`（支持本地或 SSH 远程执行宿主）、`ctx.sandbox`（进程沙箱）、`ctx.jobs`（后台作业）、`ctx.schedule`（定时任务）与 `ctx.im`（持久 IM 自动化）全部面向接口注册，使整个运行时可平滑从本地切换到远程容器或受限环境（[docs/capability-seams.md](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/capability-seams.md)）。

---

### 3.2 DS-Bot (`Fei-Craft/DS-Bot`)

DS-Bot 是建立在 `dsh` 插件 API 之上的长驻多 Bot 团队系统（支持作为 DSH 插件运行、独立 Electron 桌面端，以及 Docker 容器版）（[README.md](https://github.com/Fei-Craft/DS-Bot/blob/main/README.md)、[AGENTS.md](https://github.com/Fei-Craft/DS-Bot/blob/main/AGENTS.md)）。其后端全量代码位于 `ds-bot/index.js` 与 `ds-bot/src/host/`，按顺序安装约 80 个内聚模块构成完整宿主运行时（[ds-bot/index.js](https://github.com/Fei-Craft/DS-Bot/blob/main/ds-bot/index.js#L104-L143)）。

#### （1）进程拓扑、单写者锁与会话池
* **单写者锁 + 只读降级模式（`home-lock.js` + `store.js`）**：由于 `dsh Web` 与 `dsh Desktop` 可能共享同一 `DSH_HOME`，首个启动的 Host 持有 `<bot-home>/state.lock`（含 `{ pid, host, token, since }` 与 15s 心跳、`60s` 陈旧阈值），并通过系统级进程启动时间探针（Linux `/proc/<pid>/stat` 第 22 字段、macOS `ps -o state=,lstart=`、Windows `koffi` 直调 `kernel32.dll` `GetProcessTimes`）防止 PID 复用误抢锁；第二个进程自动以只读模式（`bot/read-only`）挂载，待持锁者退出后再自动晋升（[home-lock.js](https://github.com/Fei-Craft/DS-Bot/blob/main/ds-bot/src/host/home-lock.js#L1-L150)、[self-maintenance.md](https://github.com/Fei-Craft/DS-Bot/blob/main/docs/self-maintenance.md#L23-L28)）。
* **连续会话与内存池管理（`session-pool.js` + `parts.js` + `steward.js`）**：每个 Bot 在自己私聊和每个群聊中各自维持**单一连续对话**，不暴露 Session 切换列表。休眠的 `AgentHandle` 会在空闲宽限期后从 V8 内存卸载并由磁盘透明恢复，且不通过唤醒 Session 读取元数据（[session-pool.js](https://github.com/Fei-Craft/DS-Bot/blob/main/ds-bot/src/host/session-pool.js#L1-L75)）。当上下文达到阈值（默认 `checkRatio = 0.8`），DS-Bot 绕过 DSH 原生压缩，由 `steward.js` 在轮次末尾决策原地压缩（`compact`，保留最近 `16384` tokens）或无感切换新片段（`switch`，写 `[Handoff · part N]` 交接摘要并自动迁移定时任务），历史片段继续通过 `chat-index.sqlite`（`node:sqlite` FTS5）检索（[self-maintenance.md](https://github.com/Fei-Craft/DS-Bot/blob/main/docs/self-maintenance.md#L164-L195)）。
* **慢命令后台化与即时插话（`steer.js`）**：当用户向正在跑长耗时 Shell 命令的 Bot 发送新消息时，`steer.js` 会缩短命令超时、用独立的 `AbortController` 将其平滑剥离为 DSH 原生后台作业（`tool-jobs`），并取消当前模型请求、把新消息置入队列前端立即触发新轮次（[steer.js](https://github.com/Fei-Craft/DS-Bot/blob/main/ds-bot/src/host/steer.js#L1-L15)）。

#### （2）SQLite 协作账本与多 Bot 防死锁/预算控制
* **协调数据库（`coordination-db.js`）**：DS-Bot 使用 Node 24 内置 `node:sqlite` 维护 `coordination.sqlite`（Unix/macOS 下使用 WAL，Windows 下使用 `DELETE` 模式规避 `-shm`/`-wal` 文件锁冲突）。核心表包含 5 张调度表（[coordination-db.js](https://github.com/Fei-Craft/DS-Bot/blob/main/ds-bot/src/host/coordination-db.js#L281-L446)）：
  * `works`：追踪 `foreground`、`task`、`room_work` 三类工作实体及状态机（`idle` / `queued` / `running` / `waiting` / `paused` / `needs_verification` / `stopping` / `done` / `failed` / `stopped`）与 `stagnation_count` 停滞检测。
  * `calls`：记录跨 Bot 派活关系（通过 SQLite 触发器保证路由字段 `return_address`、`parent_work_id`、`child_work_id` 不可变且单次结算 `trg_calls_single_settlement`）。
  * `inbox`：每个 `work_id` 的有界序号收件箱（`request` / `revise` / `ask` / `answer` / `result` / `note`），带 `dedup_key` 去重。
  * `waits`：显式阻塞屏障（`call` / `ask` / `approval` / `user_question` / `secret`）。
  * `ready`：按 `(priority_rank ASC, enqueued_at ASC)` 驱动调度泵（`dsh-adapter.js`）。
* **群聊三路由协议（`groups.js`）**：严格区分 `visible`（写入群账本但不唤醒任何 Bot，Bot 正文里写 `@Name` 仅作展示不再误触发唤醒）、`invite`（用户发言或 `@Name` 赋予一次发言权，可 `[PASS]`）与 `call`（显式通过 `delegate_work` / `post_to_group(intent='request')` 创建 `coordination.sqlite` 中的 `room_work` + `calls` + `waits`，带**有向等待环检测**和单次结算屏障）（[groups.js](https://github.com/Fei-Craft/DS-Bot/blob/main/ds-bot/src/host/groups.js#L1-L15)）。
* **精确 UTF-8 字节交接预算（`handoff-budget.js`）**：跨 Bot 或跨片段交接历史时，按目标模型窗口动态扣减 `nativeUsedBytes`、`currentTurnBytes`、`attachmentAllowanceBytes` 与 `workReserveBytes`（默认 25% 窗口），按 `earlier → tools → recent` 优先级从旧到新在 UTF-8 码点边界截断，保证当前轮次与附件永不被裁掉（[handoff-budget.js](https://github.com/Fei-Craft/DS-Bot/blob/main/ds-bot/src/host/handoff-budget.js#L1-L185)）。

#### （3）多通道接入：Web/UI、本地 API/MCP、端到端加密手机端与 IM
* **内部宿主通道（`channel.js`）**：注册 `/api/bot`（含上传与媒体路由），并通过 SSE `feed.js` 推送实时状态；所有审批/表单/交互统一抽象为前端 `ViewCard` 契约（[AGENTS.md](https://github.com/Fei-Craft/DS-Bot/blob/main/AGENTS.md#L27)、[channel.js](https://github.com/Fei-Craft/DS-Bot/blob/main/ds-bot/src/host/channel.js#L3280-L3300)）。
* **统一本地对外网关（`api/index.js`）**：默认关闭，仅由持有 `state.lock` 的宿主在 `127.0.0.1:17830` 监听，写入 `<home>/api-endpoint.json`（`0o600`）供本地客户端自动发现；同一端口同时提供 `/v1/*` REST + SSE、`/mcp` Streamable HTTP 与 `/compat/openai/v1/*` 兼容接口，使用加盐哈希的 scoped Bearer Token（支持目标白名单、私人 Bot 隔离与 SSE 租约上限）（[api/index.js](https://github.com/Fei-Craft/DS-Bot/blob/main/ds-bot/src/host/api/index.js#L1-L140)、[SECURITY_MODEL.md](https://github.com/Fei-Craft/DS-Bot/blob/main/SECURITY_MODEL.md#L42)）。
* **端到端加密远程控制（`link/` + `mobile/` + `phone.js`）**：宿主主动出站连接中继服务器（默认 `wss://relay.dsbot.app/v1/link`），无需公网 IP 或开端口；采用 X25519 扫码配对与 Noise IK 端到端加密，Relay 仅转发密文帧（[README.md](https://github.com/Fei-Craft/DS-Bot/blob/main/README.md#L71-L75)、[SECURITY_MODEL.md](https://github.com/Fei-Craft/DS-Bot/blob/main/SECURITY_MODEL.md#L41)）。
* **IM 适配器集群（`im/index.js` + `im/platforms/`）**：内建微信（iLink `getupdates` 长轮询 + `context_token`）、QQ 开放平台、飞书、钉钉、企业微信、Telegram、Discord、Slack 适配器；仅持锁宿主启动适配器，无按钮平台自动降级为纯数字回复（如 `1` 允许、`2` 拒绝）结算审批与提问卡，且禁止在 IM 中提交密钥卡（[im/index.js](https://github.com/Fei-Craft/DS-Bot/blob/main/ds-bot/src/host/im/index.js#L1-L120)、[self-maintenance.md](https://github.com/Fei-Craft/DS-Bot/blob/main/docs/self-maintenance.md#L183-L188)）。

#### （4）记忆、安全边界、插件治理与 Local Agent 托管
* **Markdown 记忆与信任边界审校（`memory.js` + `memory-review.js`）**：按 `bots/<id>`、`groups/<id>`、`team` 分作用域存储为 Agent Memory Repo 规范的 Markdown（`MEMORY.md` + `[[topic]]` + 变更日志 `journal.jsonl`）。每个 Session 首次渲染时**冻结记忆快照（`snapshots/<id>.md`）**，避免改写系统前缀破坏模型 KV/Prefix Cache。尤为关键的是信任边界隔离：**来自未完全核验身份的渠道（配对 IM 发送者 `im:*` 与本地 API Token `api:*`）的对话行绝不进入空闲记忆审校转录文本**，防止提示词注入被“洗白”写入长期记忆；引文使用动态长度围栏转义（[memory.js](https://github.com/Fei-Craft/DS-Bot/blob/main/ds-bot/src/host/memory.js#L1-L26)、[memory-review.js](https://github.com/Fei-Craft/DS-Bot/blob/main/ds-bot/src/host/memory-review.js#L8-L14)、[SECURITY_MODEL.md](https://github.com/Fei-Craft/DS-Bot/blob/main/SECURITY_MODEL.md#L62)）。
* **密钥与回环连接器网关（`secrets-crypto.js` + `connectors/gateway.js`）**：`secrets.json`（`0o600`）支持 `scrypt` + `AES-256-GCM` 静态加密；Shell 执行仅对命令行字面静态引用的 `$DSH_SECRET_*` 注入环境变量，并在 `tools/execute` 与 `llm/stream` 阶段将明文/JSON/URL 编码形式替换为 `[secret:<NAME>]`；团队级 OAuth/API 连接器由本地回环代理 `http://127.0.0.1:<port>/c/<id>` 托管真实 Token，防止凭证写入 `dsh-mcp-client` 配置（[secrets-crypto.js](https://github.com/Fei-Craft/DS-Bot/blob/main/ds-bot/src/host/secrets-crypto.js#L1-L24)、[plugin-development.md](https://github.com/Fei-Craft/DS-Bot/blob/main/docs/plugin-development.md#L133-L148)）。
* **第三方插件内容哈希与熔断器（`plugins/`）**：通过服务端计算的同意指纹（含能力 tier、入口与完整目录树 SHA-256，防符号链接逃逸）和离线优先 `kill-list` 熔断器阻止漂移代码加载；同时坦诚标注目前 `data`/`declarative`/`sandboxed-ui` 尚未实现独立沙箱隔离，激活后仍具备宿主级信任（[SECURITY_MODEL.md](https://github.com/Fei-Craft/DS-Bot/blob/main/SECURITY_MODEL.md#L71-L80)）。
* **异构本地 Agent CLI 接管（`local-agents/`）**：可将 Claude Code、Codex CLI、Cursor CLI、OpenCode、Antigravity 等本地 CLI 包装为团队 Bot，通过受保护的回环 MCP（`LoopbackMcp` + 32 字节 Bearer Token + 20s SSE 保活）保留团队协作工具，并统一纳入 `approvals.js` 的工具审批与证据漂移复核（[self-maintenance.md](https://github.com/Fei-Craft/DS-Bot/blob/main/docs/self-maintenance.md#L188-L193)、[approvals.js](https://github.com/Fei-Craft/DS-Bot/blob/main/ds-bot/src/host/approvals.js#L28-L78)）。

---

### 3.3 Grok Bot（xAI 官方文档）与 Grok Build (`xai-org/grok-build`)

#### （1）Grok Bot 闭源云端托管架构（严格基于官方公开文档）
xAI 的 **Grok Bot** 是典型的**全托管云端共享电脑（Shared Cloud Computer）**路线，将执行环境彻底搬上云端，使用户关闭本地电脑后任务仍可持续运行（[grok.com/product/bot](https://grok.com/product/bot)）：

* **每账号共享云电脑 + 每 Bot 独立虚拟屏幕**：每个账号分配一台由 xAI 托管的持久运行云端计算机，包含共享文件系统、终端（CLI）与完整浏览器。同一账号下的所有具名 Bot（如统筹全局的“Chief of Staff”与专项执行 Bot）**共享同一台云电脑上的文件、终端凭据与浏览器登录态**，但各自拥有独立的虚拟屏幕并行执行操作。官方安全文档明确警示：**不要将不同 Bot 视为彼此之间的安全隔离边界**（*"Do not use separate Bots as a security boundary"*）（[docs.x.ai/grok-bot/team-bots](https://docs.x.ai/grok-bot/team-bots)、[docs.x.ai/grok-bot/chat-and-collaboration](https://docs.x.ai/grok-bot/chat-and-collaboration)）。
* **浏览器原生态登录与人类审批卡点**：用户直接在云电脑的浏览器中登录 Gmail、CRM、供应商后台等 SaaS，OAuth/Cookie/2FA 状态留存在云端浏览器会话中，避免把原始密码暴露给模型；针对发邮件、修改生产数据、支付等高风险动作，平台提供显式的人工审批策略（Approval Boundaries）挂起等待确认（[docs.x.ai/grok-bot/faq](https://docs.x.ai/grok-bot/faq)）。
* **“手工验证 → Skill → Routine”自动化闭环**：
  * **Skill（技能）**：可复用的结构化指令包（含触发条件、输入、步骤、校验规则与审批边界），支持“Teach a task”演示录制（最长 10 分钟操作录制转草稿），私钥共享给账号内全部 Bot（[docs.x.ai/grok-bot/skills-routines-and-automations](https://docs.x.ai/grok-bot/skills-routines-and-automations)）。
  * **Routine（例程）**：将 Skill 绑定到定时调度（Cron/日历周期）或外部应用事件（Slack、Teams、邮件、GitHub、Linear、Sentry 等），每次 Routine 触发在独立消息线程中运行，不污染主对话（[docs.x.ai/grok-bot/skills-routines-and-automations](https://docs.x.ai/grok-bot/skills-routines-and-automations)）。
* **闭源未公开部分（信息边界说明）**：xAI 未公开 Grok Bot 云电脑的底层虚拟化/容器调度器（如 MicroVM/Container 方案）、多租户快照休眠与唤醒机制、内部消息总线以及长期记忆向量/文件存储的底层实现。

#### （2）Grok Build (`xai-org/grok-build`) 开源 Agent Harness 架构
xAI 开源了其本地/服务器编码 Agent 运行时 `grok-build`（Rust 编写，二进制 `xai-grok-pager` / `grok`），揭示了 xAI 在 Agent Harness 工程层面的底层做法（[README.md](https://github.com/xai-org/grok-build/blob/main/README.md)、[Cargo.toml](https://github.com/xai-org/grok-build/blob/main/Cargo.toml)）：

* **Rust 多 Crate 模块化工作区**：核心拆分为 `xai-grok-shell`（Agent 运行时与 leader/stdio/headless 入口）、`xai-grok-agent` / `xai-agent-lifecycle`、独立的 `xai-grok-workspace-daemon` / `client`（工作区守护进程）、`xai-grok-egress-proxy`（出站代理）、`xai-sqlite-journal`（SQLite 日志）与 `xai-acp-lib`（ACP 协议库）（[Cargo.toml](https://github.com/xai-org/grok-build/blob/main/Cargo.toml#L8-L116)）。
* **四种运行形态与 ACP/Relay 后端模式**：除全屏 TUI 外，支持无头模式（`grok -p` 输出 `plain`/`json`/`streaming-messages-json`）以及 **ACP（Agent Client Protocol）长驻服务端**：`grok agent stdio`（本地 JSON-RPC）、`grok agent serve --bind ... --secret ...`（WebSocket 服务保持客户端断线重连状态），以及 `grok agent headless --grok-ws-url wss://...`（主动连接公网 Relay，注意使用 `--sandbox` 时强制关闭 `--leader` 以保证工具留在本进程沙箱内）（[14-headless-mode.md](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/docs/user-guide/14-headless-mode.md)、[15-agent-mode.md](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/docs/user-guide/15-agent-mode.md#L1-L95)）。
* **会话全量目录与可回退检查点**：会话落盘在 `~/.grok/sessions/<encoded-cwd>/<session-id>/`，分离 `updates.jsonl`（权威 ACP 事件流）、`chat_history.jsonl`、`system_prompt.txt`、`rewind_points.jsonl`（`/rewind` 撤回点）与 `compaction_checkpoints/`（[17-sessions.md](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/docs/user-guide/17-sessions.md#L22-L43)）。
* **内核原语级沙箱（Landlock / Seatbelt + bwrap）**：`--sandbox` 支持 `off` / `workspace` / `devbox` / `read-only` / `strict` 及自定义 TOML profile，在 macOS 使用 Seatbelt、Linux 使用 Landlock + `bubblewrap` + `seccomp` 对子进程网络和敏感路径（如 `deny = ["**/.env", "**/*.pem"]`）施加内核级读写与重命名禁令，并把 `~/.grok/hooks/` 与 `config.toml` 设为内核只读防止 Agent 自我提权（[18-sandbox.md](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/docs/user-guide/18-sandbox.md#L1-L120)）。
* **双作用域分层记忆（`memory-v2`）**：按 Global 与 Workspace（同一 Git 仓库的 clone/worktree 共享）分离，将每轮观测写入 `observations/_inbox/`，再由异步巩固（`/dream`）折叠为 `topics/` 下的 Markdown 主题文件（[13-memory.md](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/docs/user-guide/13-memory.md#L18-L96)）。

---

### 3.4 OpenClaw (`openclaw/openclaw`)

OpenClaw 是开源个人/团队常驻 Agent 后端的标杆之一，采用 **“单进程本地优先 WebSocket 控制面（Gateway）+ 可插拔通道与沙箱 + 基于来源信任边界的 Markdown/SQLite 记忆”** 架构（[docs/concepts/architecture.md](https://github.com/openclaw/openclaw/blob/main/docs/concepts/architecture.md)）。

#### （1）单进程 Gateway 控制面与混合协议端口
* **单一常驻守护进程（默认端口 `18789`）**：一台主机只运行一个 Gateway 进程，独占维护所有 IM 通道长连接（如 WhatsApp Baileys 会话、Telegram grammY、Slack、Discord、Signal、iMessage 等），同时复用同一端口对外暴露：**WebSocket 控制平面**、**OpenAI 兼容 HTTP API**（`/v1/models`、`/v1/chat/completions`、`/v1/responses`、`/v1/embeddings`）、`/tools/invoke` 单工具直调路由与 Control UI（[docs/gateway/index.md](https://github.com/openclaw/openclaw/blob/main/docs/gateway/index.md#L67-L141)）。
* **强契约 WebSocket 协议与设备配对**：协议由 TypeBox Schema 生成 JSON Schema 与 Swift 模型。首帧必须为 `connect` 握手包并携带设备身份与签名 `connect.challenge` nonce；之后通过 `{type:"req", id, method, params}` / `{type:"res", ...}` 与 `{type:"event", ...}` 通信；所有变更类 RPC（`send`、`agent`）强制带幂等键；移动/桌面/远端节点以 `role: node` 接入，暴露 `camera.*`、`screen.record` 等端侧命令（[docs/concepts/architecture.md](https://github.com/openclaw/openclaw/blob/main/docs/concepts/architecture.md#L38-L124)、[docs/gateway/protocol.md](https://github.com/openclaw/openclaw/blob/main/docs/gateway/protocol.md)）。

#### （2）Agent 运行时、计算池隔离与 Steering 队列
* **不可变模型代际快照与 `WorkerTaskPool`**：每次启动或配置/凭证发布构建原子代际快照，运行中任务绑定到准入时的代际，避免热重载撕裂状态；文件 diff 规划、代码执行与压缩规划下沉至受 CPU 限流（`max(1, parallelism - 1)`）与内存限流（256 MiB / 128 队列）的 `WorkerTaskPool`，SQLite 写入多路复用到独立的 writer isolate，防止重计算阻塞 Gateway 主事件循环；另配主线程 5 分钟卡死看门狗自杀恢复（[docs/agent-runtime-architecture.md](https://github.com/openclaw/openclaw/blob/main/docs/agent-runtime-architecture.md#L64-L145)、[docs/gateway/restart-recovery.md](https://github.com/openclaw/openclaw/blob/main/docs/gateway/restart-recovery.md#L193-L200)）。
* **四模式 Steering 队列（`steer` / `followup` / `collect` / `interrupt`）**：在默认 `steer` 模式下，新消息到达时不会粗暴中断已启动的普通工具，而是结束背景等待（`exec` / `process` / `agents_wait`）、在并行工具批启动前退化为串行并跳过尚未开始的后续工具（填充合成结果 `Skipped to process an incoming message.` 以保持消息结构配对），随后把转向输入喂给下一轮模型决策（[docs/concepts/queue-steering.md](https://github.com/openclaw/openclaw/blob/main/docs/concepts/queue-steering.md#L19-L130)）。
* **单进程多 Agent 与崩溃重启恢复**：单个 Gateway 内通过 `<agentDir>/openclaw-agent.sqlite` 与独立工作区隔离多个 Agent，支持 `bindings` 将不同通道账号路由到不同 Agent 及内置 `coordinator` 小队模板（[docs/concepts/multi-agent.md](https://github.com/openclaw/openclaw/blob/main/docs/concepts/multi-agent.md#L9-L176)）。优雅停机保存重启标记并验证原请求者权限后恢复，异常 `SIGKILL` 崩溃则通过 SQLite boot ledger 识别孤儿运行态，并内置 5 分钟内 3 次非正常启动的重启断路器（[docs/gateway/restart-recovery.md](https://github.com/openclaw/openclaw/blob/main/docs/gateway/restart-recovery.md#L94-L127)）。

#### （3）记忆来源信任门禁（Provenance）与“做梦”整合（Dreaming）
OpenClaw 将“写路径”视为记忆系统最核心的安全边界，而非检索路径（[docs/concepts/memory-architecture.md](https://github.com/openclaw/openclaw/blob/main/docs/concepts/memory-architecture.md#L28-L51)）：
* **五层记忆面与后台巩固**：工作区文本仅包括人工编写的 `AGENTS.md`、精炼核心 `MEMORY.md`/`USER.md`（启动注入）、每日情节笔记 `memory/YYYY-MM-DD.md`（检索召回）、前瞻性 `standing intents` 与 `DREAMS.md` 审计日志。写路径完全脱离热回复路径，由后台定时“做梦”（Light / REM / Deep 三阶段）完成聚类、去重、旧事实覆盖（supersession key）与晋升。
* **结构化来源染色（Taint）与晋升隔离**：每条索引记录携带模型不可改写的 `origin_class`（`owner` / `agent` / `untrusted` / `system`）与 `session_kind`。**只要单轮内接触过带网络标记的工具输出或错误，该轮后续产出即被染色为 `untrusted`；Cron、Heartbeat 与子 Agent 会话产出的内容同样被结构性禁止晋升到 `MEMORY.md`**，同时通过结构标记防止“回忆反馈循环”（同一事实被召回 100 次仍只算 1 条）。

#### （4）正交安全面：沙箱 vs 工具策略 vs 提权逃生 + 云端 Worker
* **三层正交控制**：**Sandbox**（`off` / `non-main` / `all`，后端可选 Docker、Podman、SSH、OpenShell、Crabbox）控制“工具在哪跑”，**Tool Policy**（5 层 allow/deny 叠加）控制“哪些工具存在”，**Elevated**（`/elevated on|full`）作为受发送者白名单约束的仅限 `exec` 的逃生通道（但无法绕过创建者角色强制的 `sandbox: "required"`）（[docs/gateway/sandboxing.md](https://github.com/openclaw/openclaw/blob/main/docs/gateway/sandboxing.md)、[docs/gateway/sandbox-vs-tool-policy-vs-elevated.md](https://github.com/openclaw/openclaw/blob/main/docs/gateway/sandbox-vs-tool-policy-vs-elevated.md#L8-L122)）。
* **SecretRefs 与出站代理**：凭证在配置中以引用形式存在，运行期通过 Secret Egress Proxy 在出站时替换占位符；支持通过 **Crabbox** 把无状态一次性云虚拟机作为 Cloud Worker 接入，容器仅通过出站 TLS WebSocket 连接 Gateway，密钥和会话记录始终留在 Gateway（[docs/gateway/secrets.md](https://github.com/openclaw/openclaw/blob/main/docs/gateway/secrets.md)、[docs/gateway/cloud-workers.md](https://github.com/openclaw/openclaw/blob/main/docs/gateway/cloud-workers.md#L61-L96)）。
* **定时调度演化**：原独立 `HEARTBEAT.md` 轮询已统一迁移至由单一 `GatewayScheduler` 驱动的常规自动化任务（`openclaw automations`），支持 `activeHours` 与 `idleOnly`（前台优先）（[docs/gateway/heartbeat.md](https://github.com/openclaw/openclaw/blob/main/docs/gateway/heartbeat.md#L12-L193)）。

---

### 3.5 NanoClaw (`qwibitai/nanoclaw`)

NanoClaw 代表了 **“极端容器强隔离 + 极简可信宿主”** 的架构路线：不把复杂的应用层权限拦截当主防线，而是让每个活跃会话跑在独立的非特权 Docker 容器中，并在容器外用独立凭证网关锁死密钥与出站流量（[docs/architecture.md](https://github.com/qwibitai/nanoclaw/blob/main/docs/architecture.md)、[docs/SECURITY.md](https://github.com/qwibitai/nanoclaw/blob/main/docs/SECURITY.md)）。

#### （1）“每会话双 SQLite 邮箱”跨边界通信机制
NanoClaw 彻底抛弃了复杂的 stdin 管道、Socket 或散落 IPC 文件，宿主与容器之间**唯一的 IO 契约是挂载到容器 `/workspace` 下的两个 SQLite 文件**（[docs/db.md](https://github.com/qwibitai/nanoclaw/blob/main/docs/db.md#L12-L93)）：
* **单写者分离（避免跨挂载锁竞争）**：
  * **`inbound.db`**：仅宿主写入（且严格采用 `open-write-close` 模式刷新页缓存），容器以 `readonly: true` 打开读取；包含 `messages_in`、由中央库 `v2.db` 投影过来的 `destinations`（即 ACL）与 `session_routing`、`delivered`。
  * **`outbound.db`**：仅容器写入，宿主轮询读取；包含 `messages_out`、`processing_ack`、`session_state`、`container_state`。
* **强制 `journal_mode = DELETE`（反直觉的底层细节）**：文档明确指出禁止在此使用 WAL 模式，因为 `-shm` 内存映射在 macOS VirtioFS 等宿主机↔容器挂载边界上无法可靠传播页可见性，会导致容器长期读到冻结的旧快照；`DELETE` 模式配合短连接写完即关才能保证跨边界立即可见（[docs/db.md](https://github.com/qwibitai/nanoclaw/blob/main/docs/db.md#L71-L78)）。
* **奇偶序号命名空间 & 带外心跳**：宿主写偶数 `seq`、容器写奇数 `seq`，实现跨两库无冲突全局消息引用；容器存活心跳通过 `touch(2)` `.heartbeat` 文件 mtime 完成，不写 SQLite 以免阻塞写锁。

#### （2）Harness 无关的容器内 Runner 与通道三级隔离
* **`AgentProvider` 抽象接管多种 Coding Agent**：容器内 `agent-runner` 分为 core（消息轮询、格式化、DB 读写、MCP 工具、媒体处理）与可插拔的 `AgentProvider`（支持 Claude Agent SDK、Codex、OpenCode 等），仅保留一个不透明的 `continuation` token 用于会话恢复或按策略轮转（[docs/agent-runner-details.md](https://github.com/qwibitai/nanoclaw/blob/main/docs/agent-runner-details.md#L5-L103)）。
* **通道与 Agent 组解耦的三级隔离**：通过中央库 `agent_groups ↔ messaging_groups` 多对多映射实现（[docs/isolation-model.md](https://github.com/qwibitai/nanoclaw/blob/main/docs/isolation-model.md)）：
  1. `agent-shared`（共享会话）：多平台（如 GitHub Webhook + Slack 讨论）汇入同一上下文。
  2. `shared` / `per-thread`（同 Agent 分会话）：共享记忆与工作目录，各自独立聊天窗口。
  3. 独立 `agent_group`（完全隔离）：独立容器、独立记忆目录、独立 DB 对，防止跨人群信息泄露。

#### （3）纵深防御：Credential Gateway + Egress Lockdown + `AnchoredDir`
* **凭证零入容器与强制出口封锁**：真实 API Key 与 OAuth 密钥**永远不进入容器环境变量或挂载目录**，而是托管在遵循 `GatewayProviderDefinition` 接缝的独立凭证网关（如 OneCLI）；所有容器出站 HTTPS 流量经过网关 MITM 代理匹配 Host/Path 后在边界注入真实凭证。启用 `NANOCLAW_EGRESS_LOCKDOWN=true` 后，Agent 容器被放进 Docker `--internal` 无外网路由网络（`nanoclaw-egress`），唯一可达跳点就是网关容器，从而从网络层堵死绕过 `HTTPS_PROXY` 的直连（[docs/gateway-seam.md](https://github.com/qwibitai/nanoclaw/blob/main/docs/gateway-seam.md)、[docs/SECURITY.md](https://github.com/qwibitai/nanoclaw/blob/main/docs/SECURITY.md#L128-L243)）。
* **防容器内 Symlink TOCTOU 攻击（`AnchoredDir`）**：由于 `/workspace` 与 `/workspace/agent` 对容器是可写的，恶意代码可能在宿主机检查与读写之间替换符号链接窃取宿主机文件。因此宿主机读写附件、`outbox/` 与配置文件时一律通过基于文件描述符 + `O_NOFOLLOW` 的 `AnchoredDir` 逐级锚定打开，拒绝一切符号链接；额外宿主目录挂载则受项目根目录之外的 `~/.config/nanoclaw/mount-allowlist.json` 白名单和敏感模式（`.ssh`、`.aws`、`.env` 等）过滤（[docs/SECURITY.md](https://github.com/qwibitai/nanoclaw/blob/main/docs/SECURITY.md#L65-L117)）。
* **低成本脚本门控调度（Script Gates）与便携记忆（OKF）**：定时任务（`ncl tasks`）允许前置执行 30s 超时 Bash 脚本，仅当标准输出尾行返回 `{"wakeAgent": true, "data": ...}` 时才唤醒容器和调用模型，无脚本高频轮询（24h 内超 4 次）会被默认拒绝以防烧光 Token；记忆采用无向量库、可跨模型迁移的 OKF v0.1 文本树（每次新窗口只注入上限 16k 字符的 `memory/index.md` 与 `system/definition.md`）（[docs/scheduled-tasks.md](https://github.com/qwibitai/nanoclaw/blob/main/docs/scheduled-tasks.md#L78-L160)、[docs/memory.md](https://github.com/qwibitai/nanoclaw/blob/main/docs/memory.md#L1-L71)）。

---

## 4. 跨产品后端架构对比矩阵

| 工程维度 | DeepSeek Harness (`dsh`) | DS-Bot | Grok Bot（官方） + `grok-build` | OpenClaw | NanoClaw |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **核心定位** | 可插拔 Agent 运行时底座 | 长驻多 Bot 团队工作台 | 云端共享 PC 团队（SaaS）+ Rust 编码 Harness | 本地优先全通道个人/团队控制面 | 容器强隔离自主 Agent 编排器 |
| **技术栈** | Node.js / TypeScript + Cordis | Node.js / JS + Electron + `node:sqlite` | Grok Bot 闭源云环境；`grok-build` 为 Rust | Node.js / TypeScript + TypeBox + SQLite | TypeScript + Docker + SQLite (`DELETE`) |
| **进程与隔离拓扑** | Profile 组合插件树；支持 Local / SSH ExecHost | 单写者锁（`state.lock`）+ 副宿主自动降级只读；进程内多 Bot 共享宿主（Docker 版整体容器化） | 每用户共享一台持久化云电脑，每 Bot 独立屏幕（Bot 间不构成安全边界）；`grok-build` 支持 Landlock/Seatbelt 内核沙箱 | 单进程 WS Gateway + `WorkerTaskPool` 计算隔离；工具可选 Docker/Podman/SSH/Crabbox 云机 | **每活跃会话一个独立非特权容器**，宿主机只做路由、调度与投递编排 |
| **内部/客户端通信** | Typert `@Remote` 编译期生成 RPC + `/api/remote.mux` WS 流 | 宿主内 `/api/bot` + SSE；本地 `/v1/*` + `/mcp` + OpenAI 兼容网关；Noise IK 端到端加密手机端 | Grok Bot 为云端 Web/桌面/Slack/Teams；`grok-build` 支持 TUI、Headless JSON、ACP stdio / WS Serve / Relay | 单端口复用 WebSocket 控制面（JSON Schema 校验 + 设备挑战签名）+ `/v1/*` OpenAI API + Node RPC | 宿主↔容器**零网络/管道 IPC**，全靠单写者双 SQLite（`inbound.db` / `outbound.db`） |
| **多 Bot / 多 Agent 协作** | `ctx.subagent` + `agent-team` 共享任务板 | 群聊 3 路由协议（`visible` / `invite` / `call`）+ `coordination.sqlite` 状态机 + `handoff-budget` + 私人 Bot 隔离 | Chief of Staff + 专项 Bot 共享云电脑文件与浏览器，共用 `Skills` 与 `Routines` | `bindings` 路由到独立 `agentDir`；`coordinator` 小队模板 + `allowAgents` 派生控制 | `agent_groups ↔ messaging_groups` 多对多映射（共享/分会话/完全隔离三模式） |
| **对话与上下文机制** | Append-only 分代 JSONL 日志 + `deriveMessages()` 重放 | 每 Bot 单一连续对话，达阈值后原地 checkpoint 或自动切分 `part`（带交接摘要与迁移定时任务） | Grok Bot 中 Routine 在独立线程跑；`grok-build` 用 `updates.jsonl` + `rewind_points.jsonl` | 每 Agent 独立 `openclaw-agent.sqlite`；支持 4 种 Steering 队列模式与原子重启恢复 | 容器内 `AgentProvider` 封装 Claude/Codex/OpenCode 原生续接 Token，空闲销毁容器 |
| **长期记忆与防投毒** | 通过 Session 投影与插件扩展 | AgentMemoryRepo Markdown + `journal.jsonl`；**IM/API 非车主输入不进记忆审校转录**，渲染期冻结快照保 Prefix Cache | Grok Bot 持久化角色记忆；`grok-build` 用 `observations/_inbox` + `/dream` 折叠到 `topics/` | 5 层记忆面；**SQLite Provenance 染色**，外部结果/`untrusted`/Cron/子 Agent 永不晋升 `MEMORY.md`；后台 Dreaming | OKF v0.1 纯文本目录树，新窗口只注入有限字符 `index.md` + `definition.md`，无向量库 |
| **定时与主动唤醒** | `ctx.schedule` 服务 | `schedules.js` + `script-schedules.js`（对相同调度变更做防风暴去重合并） | Routines（定时 Cron + Slack/GitHub/Linear/邮件事件触发 + Teach a task） | 统一 `GatewayScheduler` 驱动 `automations`（支持 `activeHours` 与 `idleOnly`） | Cron / 一次性任务 + **Bash Script Gate**（返回 `wakeAgent: false` 不醒模型） |
| **密钥与执行安全** | `ctx.sandbox` + `ctx.tools` 拦截事件 | `scrypt+AES-256-GCM` 静态加密；回环连接器网关；出站/工具脱敏；静态 Shell 变量扫描（非硬沙箱） | 云端浏览器直接登录 SaaS（不交原始密码给模型）+ 显式人工审批卡点 | `SecretRefs` + Secret Egress Proxy 出站替换；Sandbox / Tool Policy / Elevated 三层正交门禁 | **真实凭证零入容器**，Credential Gateway MITM 注入 + `--internal` 网络封锁 + `AnchoredDir` |

---

## 5. 自建 Bot 后端的架构启示（面向 `dsh` / `dk-dsh-bot` 路线）

综合上述五套系统的工程实践与踩坑记录，构建以 DeepSeek Harness（`dsh`）为底座的 Bot 类产品后端时，有五条已被一线代码验证的核心架构启示：

### 5.1 选型定位：四种主流路线的权衡
* **插件宿主型（DSH + DS-Bot）**：开发迭代最快，天然共享桌面/Web 生态与本地文件/浏览器态，适合个人工作台与多 Bot 团队桌面产品；短板是默认同进程互信，必须额外解决单机多实例写锁、凭证泄漏与提示词注入横向移动。
* **云端共享 PC 型（Grok Bot）**：零运维、24/7 在线且天然通过云端浏览器保有 SaaS 登录态，最适合商业化 SaaS 交付；代价是极高的云端 VM 成本与状态维护复杂度。
* **单进程本地网关型（OpenClaw）**：多端多通道（WS + HTTP + IM + 手机节点）协议最规整，且记忆染色（Provenance）和崩溃恢复设计极为成熟；自研工作量主要在通道适配与调度器健壮性。
* **每会话独立容器型（NanoClaw）**：安全边界最强（凭证不进容器、网络层封锁），适合执行不可信第三方输入或高权限自主任务；代价是依赖 Docker 且无法直接利用宿主机桌面 GUI 与本地浏览器登录态。

### 5.2 面向 `dsh` 生态的最小可行后端闭环（MVP）与演进路径
若依托 `dsh`（`deepseek-harness`）构建自研 Bot 后端，**切忌修改或魔改 DSH 内部实现**，应严格通过 Cordis Service / Waterfall Hook / `@Remote` 扩展（参照 [DS-Bot AGENTS.md](https://github.com/Fei-Craft/DS-Bot/blob/main/AGENTS.md#L22)）：
1. **MVP 最小闭环（单 Bot + 可恢复执行）**：
   * 使用 `home-lock` 单写者锁保护配置/状态目录，避免多窗口或 Web+Desktop 并发写坏 JSON/SQLite。
   * 基于 `ctx.sessions` / `ctx.agents` 建立按 Bot 映射的持久主会话，配合上下文阈值自动 `compact` 或切换 `part`（保留 FTS5 检索）。
   * 接入 `tools/pre-execute` 与 `approval/request` waterfall 实现人工审批拦截，并在 `llm/stream` 与 `tools/execute` 挂载密钥占位符注入与出站脱敏。
2. **多 Bot 协同与多端接入（V2 演进）**：
   * **不要依赖模型文本 `@Name` 解析来路由任务**：DS-Bot 在 v0.4.3 明确将正文 `@Name` 降级为纯展示，强制用结构化工具（`delegate_work`）+ SQLite 状态机（`works` / `calls` / `waits` / `inbox`）做单次结算与环路检测（[groups.js](https://github.com/Fei-Craft/DS-Bot/blob/main/ds-bot/src/host/groups.js#L6-L14)）。
   * **异构通道语义降级**：将 WebSocket/SSE 富交互卡片与微信/QQ/钉钉等“无按钮、短回复窗口、限流”平台隔离在 Adapter 层，用编号应答统一结算底层 `wait_id`（[im/index.js](https://github.com/Fei-Craft/DS-Bot/blob/main/ds-bot/src/host/im/index.js)）。

### 5.3 五个高价值工程细节（避坑清单）
1. **记忆写入信任边界（Prompt Injection 防线）**：借鉴 DS-Bot 与 OpenClaw 的共同结论——**决不让未核验的外部消息（IM 群成员、第三方网页抓取、Webhook、定时任务自言自语）直接进入自动提炼长期记忆的转录/晋升路径**；同时在会话期间冻结系统提示词中的记忆快照以保住模型 Prefix Cache。
2. **后台定时唤醒的成本熔断**：借鉴 NanoClaw 的 **Bash Script Gate** 与 OpenClaw 的 `idleOnly` / `activeHours`——高频监控优先由本地无模型脚本做前置过滤，无异常直接退出，不唤醒 LLM。
3. **跨进程/跨容器 SQLite 兼容性**：仅在同机单写者下使用 WAL（Windows 上需退回 `DELETE` 模式）；若存在容器挂载共享文件（VirtioFS），务必禁用 WAL 并采用单写者分离 + `DELETE` 模式 + 短连接刷新（[NanoClaw db.md](https://github.com/qwibitai/nanoclaw/blob/main/docs/db.md#L71-L78)）。
4. **OAuth / MCP 密钥“不进子进程、不进模型”**：学习 DS-Bot 回环网关（`127.0.0.1:<port>/c/<id>`）与 NanoClaw Credential Gateway 模式——把真实 Token 留在宿主或代理层，在 HTTP 出站边界注入，同时清洗 MCP 子进程的危险环境变量（`SSH_AUTH_SOCK`、`LD_PRELOAD`、`DYLD_INSERT_LIBRARIES` 等）。
5. **非正常退出与并发转向的可观测恢复**：记录进程启动世代/运行中标记（`inflight` / boot ledger），区分“用户主动取消”“正常重启恢复”与“连续崩溃熔断”，并在 `steer` 跳过尚未执行工具时补齐成对合成 `tool/result`，避免破坏模型消息序列结构。
