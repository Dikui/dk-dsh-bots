# 对外无头入口路由 Bot（Exposed Headless Router Bot）成熟方案深度调研

> 调研日期：2026-12-22
> 目标路径：`docs/research/exposed-router-bot-architecture.md`
> 姊妹篇：[bot-backend-architecture.md](./bot-backend-architecture.md)（聚焦常驻型 Bot 后端底座与五大代表架构对比）
> 调研原则：仅采信一手来源（协议官方规范、官方 GitHub 仓库源码与官方文档）；明确区分已发布规范、实验扩展与产品特定边界，不引用二手博客解读。

---

## 1. 调研问题与一手来源声明

### 1.1 背景与核心问题定义

`dk-dsh-bots` 此前通过 [`packages/dk-dsh-edge-gateway/`](../../packages/dk-dsh-edge-gateway/) 走「公网飞书网页应用 + 移动 PWA + 成员管理与 OAuth 登录」路线对外暴露能力，维护成本持续膨胀（前端 UI、设置页同步、成员授权、CSRF/Cookie 会话与桌面端双端追平）。

新思路将其收敛为**单一无头（Headless）对外入口 Bot**：

- 成员继续使用各自顺手的**工作台（Workbench）、Personal Agent 或各类 Agent Harness（Claude Code、Codex、DSH、Cursor 等）**；
- 外部调用方统一向这 **1 个入口 Bot** 发送消息（不再直接维护面向终用户的 Web App 或暴露内部 Bot 列表）；
- 该入口 Bot 根据消息内容与权限边界，在内部**路由直转或编排协同**多个专业 Bot 完成执行，并返回最终结果（含长任务异步回传与追问续聊）。

本次调研聚焦回答四个工程问题：

1. **协议面**：工作台、Personal Agent 与各类 Harness 今天原生支持哪些远程接入协议？
2. **异步与状态**：如何处理多轮会话隔离（`contextId` / `thread_id`）、长耗时任务异步状态机、断线恢复与中途追问（`input-required`）？
3. **内部路由范式**：成熟多 Agent 系统如何权衡「规则直达 / Handoff 直转 / Orchestrator-Workers 总控编排 / 不透明门面」？
4. **安全与落位**：如何在对外暴露单一入口的同时隐藏内部拓扑、收紧最小权限并防范提示词注入污染长期记忆？

### 1.2 一手来源矩阵

| 调研类别 | 对象 / 规范 | 一手来源（官方规范 / 仓库 / 文档） | 核查范围与边界 |
| :--- | :--- | :--- | :--- |
| **Agent 间互通协议** | **A2A Protocol (Agent2Agent)**（Linux Foundation / Agentic AI Foundation） | [a2a-protocol.org 规范](https://a2a-protocol.org/latest/specification/)、[A2A 与 MCP 边界说明](https://a2a-protocol.org/latest/topics/a2a-and-mcp/)、[a2aproject/A2A](https://github.com/a2aproject/A2A) | Agent Card、Opacity 原则、Task 状态机、`contextId`、SSE 与 Webhook 推送；注：IBM Research 的 BeeAI ACP 已在 Linux Foundation 下并入 A2A |
| **工具与远程连接协议** | **MCP (Model Context Protocol)**（Anthropic / AAIF） | [modelcontextprotocol.io 规范](https://modelcontextprotocol.io/specification/)、[modelcontextprotocol/modelcontextprotocol](https://github.com/modelcontextprotocol/modelcontextprotocol) | Streamable HTTP、OAuth 2.1 / Bearer 鉴权栈、Elicitation（Form / URL 模式）、异步长任务 `SEP-1686` → `io.modelcontextprotocol/tasks` 扩展 |
| **异步有状态模型/Agent API** | **OpenAI Responses API & OpenResponses** | [OpenAI Background Mode 指南](https://platform.openai.com/docs/guides/background)、[Responses API 参考](https://platform.openai.com/docs/api-reference/responses)、[openresponses.org](https://www.openresponses.org/) | `background: true`、`previous_response_id`、Standard Webhooks 签名回调 |
| **Agent 服务化协议** | **LangChain Agent Protocol & LangGraph** | [langchain-ai/agent-protocol](https://github.com/langchain-ai/agent-protocol)、[langchain-ai/langgraph-supervisor-py](https://github.com/langchain-ai/langgraph-supervisor-py)、[docs.langchain.com](https://docs.langchain.com/) | `Threads` / `Runs` / `Store`、`POST /runs/stream`、Webhook 回调、`supervisor` 与 `Command` 交接 |
| **编辑器 ↔ 编码 Agent 协议** | **ACP (Agent Client Protocol)** | [agentclientprotocol.com](https://agentclientprotocol.com/)、[agentclientprotocol/agent-client-protocol](https://github.com/agentclientprotocol/agent-client-protocol) | JSON-RPC 2.0 本地子进程 `stdio` 与远程传输、`session/prompt`、`session/update`、`fs/*`、`terminal/*` |
| **Harness 原生远程客户端** | **Claude Code / Codex / DeepSeek Harness (`dsh`)** | [Claude Code MCP 文档](https://code.claude.com/docs/en/mcp)、[openai/codex](https://github.com/openai/codex)、[deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness) | Streamable HTTP 远程 MCP 接入语法、Bearer Token 配置及 `dsh --profile acp` |
| **多 Agent 路由范式** | **Anthropic / OpenAI Agents SDK / Google ADK** | [Building Effective Agents](https://www.anthropic.com/engineering/building-effective-agents)、[OpenAI Agents SDK (Python)](https://openai.github.io/openai-agents-python/)、[OpenAI Agents SDK (JS)](https://openai.github.io/openai-agents-js/)、[Google ADK 文档](https://google.github.io/adk-docs/)、[google/adk-python](https://github.com/google/adk-python) | Routing、Orchestrator-Workers、`handoffs` vs `as_tool()`、`transfer_to_agent` / `AgentTool` / `to_a2a()` |
| **生产级网关与参考系统** | **Agentgateway / OpenClaw / DS-Bot** | [agentgateway.dev](https://agentgateway.dev/)、[agentgateway/agentgateway](https://github.com/agentgateway/agentgateway)、[docs.openclaw.ai](https://docs.openclaw.ai/)、[openclaw/openclaw](https://github.com/openclaw/openclaw)、[Fei-Craft/DS-Bot](https://github.com/Fei-Craft/DS-Bot) | 单端口多协议复用、MCP/A2A 协议感知路由、CEL/Cedar RBAC 自动过滤、Bearer 权限爆炸半径、记忆防投毒 |
| **无界面纯 IM 机器人通道** | **飞书 `WSClient` / Slack AI Apps + Socket Mode** | [larksuite/node-sdk](https://github.com/larksuite/node-sdk)、[飞书开放平台文档](https://open.feishu.cn/document/)、[docs.slack.dev](https://docs.slack.dev/)、[api.slack.com](https://api.slack.com/) | 出站长连接收发消息（无网页应用、无公网回调域名）、3 秒 ACK 约束、Slack `assistant_thread_started` 与 `thread_ts` 隔离 |

---

## 2. 调用方生态盘点：工作台、Personal Agent 与 Harness 实际支持什么协议

要把同一个入口 Bot 透给异构调用方，必须先看清调用方**开箱即用**支持哪些协议，而不是自造私有 REST 格式要求每个成员写胶水脚本。

| 调用方类型 | 典型代表 | 今天开箱即用的远程接入协议 | 关键接入细节（一手证据） | 协议盲区与限制 |
| :--- | :--- | :--- | :--- | :--- |
| **Coding / Agent Harness** | Claude Code、OpenAI Codex、DeepSeek Harness (`dsh`) | **Remote MCP（Streamable HTTP + Bearer Token）** | - Claude Code：`claude mcp add --transport http <name> <url> --header "Authorization: Bearer <token>"`（或 `.mcp.json` 中 `"type": "http"`）[来源](https://code.claude.com/docs/en/mcp)<br>- Codex：`~/.codex/config.toml` 配置 `url` + `bearer_token_env_var`（注入 `Authorization: Bearer`）或 `env_http_headers`[来源](https://github.com/openai/codex)<br>- `dsh`：`@deepseek-ai/dsh-mcp-client` 配置 `transport: streamable-http`、`url`、`headers`，工具自动映射为 `mcp__<serverName>__<rawName>`[来源](https://github.com/deepseek-ai/deepseek-harness) | 编码 Harness 普遍**不内置** A2A 客户端；ACP（如 `dsh --profile acp`）面向「IDE 控制本地/远端编码会话的 `fs/*` 与 `terminal/*`」，不是用来对接黑盒团队 Bot 的 |
| **Personal Agent / 多 Agent 编排器** | OpenClaw、Google ADK、OpenAI Agents SDK、LangGraph、自建 Personal Chief | **Remote MCP**（作工具调用）+ **A2A**（不透明对等委托）+ **OpenResponses / OpenAI 兼容 HTTP** | - Google ADK 原生提供 `RemoteA2aAgent` 消费远端 A2A 入口，并用 `to_a2a()` / `adk api_server --a2a` 暴露服务[来源](https://google.github.io/adk-docs/)<br>- OpenClaw、LangGraph 等可同时作为 MCP Client 或 HTTP/Responses 调用方 | 纯工具调用模式下（无 A2A Task/MCP Tasks）容易被长耗时任务打断或阻塞主对话超时 |
| **工作台 / 聊天客户端 / 轻量化触发器** | 通用 AI 工作台、自建看板、iOS Shortcuts、团队 IM | **OpenAI 兼容接口（`/v1/chat/completions`、`/v1/responses`）** + **REST/SSE/Webhook** + **无 UI 纯 IM 长连接机器人** | - OpenAI Responses API 原生支持 `background: true` + `previous_response_id` + Standard Webhooks 回调[来源](https://platform.openai.com/docs/guides/background)<br>- 飞书 `@larksuiteoapi/node-sdk` 的 `WSClient` 与 Slack Socket Mode 仅需出站 WebSocket 即可收发纯聊消息，零网页应用/零公网入站域名[来源](https://github.com/larksuite/node-sdk)[来源](https://docs.slack.dev/) | `/v1/chat/completions` 偏向无状态单次对话，缺少标准的异步任务取消、多轮 `taskId` 与 `input-required` 恢复语义 |

**生态盘点结论**：今天**不存在某一个单一协议**能零胶水通吃上述三类调用方。因此成熟生产系统的共识不是选一个协议押注，而是：

> **「1 个无头不透明入口 Bot 内核 + 2–3 个极薄协议适配器（共享同一套鉴权、会话隔离与任务状态机）」**。

---

## 3. 对外协议层成熟标准拆解

### 3.1 A2A（Agent2Agent）：不透明入口 Bot 的行业标准契约

A2A 由 Linux Foundation 旗下的 Agentic AI Foundation 托管，IBM Research 的 BeeAI ACP（Agent Communication Protocol）已在 Linux Foundation 治理下正式并入 A2A，避免标准碎片化（[a2aproject/A2A](https://github.com/a2aproject/A2A)）。

其核心设计与「对外只透出一个入口路由 Bot、隐藏内部多个 Bot」的需求**高度同构**：

1. **Agent Card 自动发现（`/.well-known/agent-card.json`）**
   - 声明 `supportedInterfaces`（支持 JSON-RPC、gRPC、HTTP+JSON 等绑定）、`capabilities`（`streaming`、`pushNotifications`）、`skills`（可对外宣传的能力领域）与 `securitySchemes` / `securityRequirements`（[a2a-protocol.org 规范](https://a2a-protocol.org/latest/specification/)）。
2. **Opacity（不透明）核心原则**
   - 协议明文规定交互双方保持不透明：外部调用方只看到契约对象（Agent Card、Message、Task、Artifact），**无需也不应看到内部记忆、提示词、工具列表、或内部有多少个专业 Bot**（[a2a-protocol.org 规范](https://a2a-protocol.org/latest/specification/)）。
3. **Task 生命周期与 `input-required` 中断恢复**
   - 支持跨分钟/小时/天的长任务状态机：`submitted` → `working` → 终态（`completed` / `failed` / `canceled` / `rejected`）；以及**中断非终态** `input-required`（缺少关键信息或需澄清）与 `auth-required`（需要人工授权）。调用方携带同一 `taskId` 与 `contextId` 续发消息即可无缝恢复执行（[a2a-protocol.org 规范](https://a2a-protocol.org/latest/specification/)）。
4. **不透明 `contextId` 会话分组**
   - 服务端生成并由客户端原样回传的不透明 `contextId`，用于将多轮对话与同一会话下的并行多个 `Task` 归组隔离（[a2a-protocol.org 规范](https://a2a-protocol.org/latest/specification/)）。
5. **三档结果交付模式**
   - **同步返回**：适合快任务；
   - **SSE 实时流（`message/stream` / `POST /v1/message:stream`）**：推送 `StreamResponse` 事件，含 `task`、`message`、`statusUpdate`、`artifactUpdate`；
   - **异步 Push Notification Webhook**：调用方通过 `TaskPushNotificationConfig`（如 `POST /v1/tasks/{id}/pushNotificationConfigs`）登记 HTTPS 回调与签名校验参数，在任务到达终态、`input-required` 或 `auth-required` 时主动推送（[a2a-protocol.org 规范](https://a2a-protocol.org/latest/specification/)）。
6. **官方 A2A 与 MCP 分工边界**
   - 官方定位为互补关系：**“A2A gives an agent system its reach（水平跨代理协作，不透明对等委托），MCP gives each individual agent its depth（垂直连接工具与数据源）”**（[A2A 与 MCP 边界说明](https://a2a-protocol.org/latest/topics/a2a-and-mcp/)）。

### 3.2 MCP（Model Context Protocol）：今天 Harness 生态的零胶水直连通路

对于 Claude Code、Codex、`dsh`、Cursor 等 Harness，**Remote MCP（Streamable HTTP）** 是当下覆盖率最高、改造成本最低的接入协议（[modelcontextprotocol.io 规范](https://modelcontextprotocol.io/specification/)）：

- **Streamable HTTP 传输**：
  - 暴露单一 HTTP `POST` 端点（如 `POST /mcp`），每条 JSON-RPC 请求可按需返回单个 JSON 对象或请求级 scoped SSE 流，替代了早期复杂的双端点 HTTP+SSE；
  - 规范强制要求校验 `Origin` 请求头（防范 DNS Rebinding），且本地部署应严格绑定 `127.0.0.1`（[modelcontextprotocol.io 规范](https://modelcontextprotocol.io/specification/)）。
- **标准化鉴权栈**：
  - 传输层基于 OAuth 2.1 子集（RFC 6750 Bearer Token、RFC 8414 Metadata、RFC 7591 Dynamic Client Registration、RFC 8707 Resource Indicators、RFC 9728 Protected Resource Metadata）；面向小团队内部接入时，所有主流 Harness 均已支持静态或环境变量注入的 `Authorization: Bearer <token>`（[modelcontextprotocol.io 规范](https://modelcontextprotocol.io/specification/)、[Claude Code MCP 文档](https://code.claude.com/docs/en/mcp)、[openai/codex](https://github.com/openai/codex)）。
- **Elicitation（运行期补问）**：
  - `Form Mode`：按 JSON Schema 请求结构化补充信息（规范明令**禁止**收集密码或 API Key 等敏感凭证）；
  - `URL Mode`（`2025-11-25` 引入）：将 OAuth 登录、敏感授权或带外交互导向外部 URL，凭证绝不经过 MCP Client 进程（[modelcontextprotocol.io 规范](https://modelcontextprotocol.io/specification/)）。
- **异步长任务扩展（`SEP-1686` → `io.modelcontextprotocol/tasks`）**：
  - 为解决 MCP 早期工具调用纯同步易超时的痛点，`SEP-1686` 引入了持久任务原语（"call-now, fetch-later"），定义 `working`、`input_required`、`completed`、`failed`、`cancelled` 状态与 `tasks/get`、`tasks/cancel` 轮询/取消原语；后续演进已从核心规范剥离为独立扩展命名空间 `io.modelcontextprotocol/tasks`（[modelcontextprotocol/modelcontextprotocol](https://github.com/modelcontextprotocol/modelcontextprotocol)）。
  - **工程实践提示**：由于并非所有 Harness 客户端都已实装最新 `tasks` 扩展，**暴露 3–4 个极简语义工具（如 `ask_team_bot`、`get_task`、`reply_task`、`cancel_task`）** 配合服务端短等 + 异步 `taskId` 返回，可在当下所有 MCP 客户端 100% 稳定运行。

### 3.3 OpenAI Responses API / OpenResponses 与 LangChain Agent Protocol

面向自建工作台与异步编排脚本，两套 REST 范式已高度趋同于 **「Threads / Previous Response + Runs + Background + Signed Webhooks」**：

- **OpenAI Responses API & OpenResponses**：
  - `background: true` 提交即返回 `queued` / `in_progress` 及稳定 `id`（与 `stream: true` 互斥），需配合 `store: true` 开启服务端状态持久化（[OpenAI Background Mode 指南](https://platform.openai.com/docs/guides/background)、[openresponses.org](https://www.openresponses.org/)）；
  - 多轮上下文通过 `previous_response_id` 在服务端按增量续接，免去客户端反复上传完整历史（[Responses API 参考](https://platform.openai.com/docs/api-reference/responses)）；
  - 完成后通过符合 **Standard Webhooks** 规范的 HTTP `POST` 回调（`webhook-id`、`webhook-timestamp`、`webhook-signature` HMAC-SHA256）通知 `response.completed` / `response.failed`（[OpenAI Background Mode 指南](https://platform.openai.com/docs/guides/background)）。
- **LangChain Agent Protocol**：
  - 以 **Runs**（一次执行实例）、**Threads**（多轮检查点会话）、**Store**（长期记忆）三大原语抽象框架无关的 Agent 服务；提供带类型信封与频道（`messages` / `values` / `tools`）的 SSE 流（如 `POST /runs/stream`）以及建任务时的 `webhook` 回调参数（[langchain-ai/agent-protocol](https://github.com/langchain-ai/agent-protocol)、[docs.langchain.com](https://docs.langchain.com/)）。

### 3.4 ACP（Agent Client Protocol）：职责边界澄清

由编辑器生态（如 Zed / JetBrains 等）推动的 ACP 基于 JSON-RPC 2.0（严格要求非 `null` 请求 ID、禁用 batching、支持双向独立 ID 空间），核心原语是 `initialize` → `session/new` / `session/load` → `session/prompt` / `session/update` / `session/cancel`，并包含强绑定编辑器的 `fs/read_text_file`、`terminal/*`、`session/request_permission`（[agentclientprotocol.com](https://agentclientprotocol.com/)、[agentclientprotocol/agent-client-protocol](https://github.com/agentclientprotocol/agent-client-protocol)）。

`dsh` 已内置 `dsh --profile acp`（[deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness)）。但 **ACP 的定位是「IDE 驱动编码 Agent 读写当前工作区」**，并非跨团队/跨个人的不透明入口 Bot 路由协议；除非未来要让外部编辑器直接挂载某个内部编码 Bot 操作本地仓库，否则不应将 ACP 作为对外主入口。

### 3.5 无头纯 IM 机器人长连接（可选的人类聊天薄壳）

如果成员仍希望在聊天软件里直接 `@入口Bot` 沟通，但**不想再维护网页应用、OAuth 跳转页面与公网入站域名**，成熟的替代方案是仅开启**出站长连接纯机器人**：

- **飞书 `WSClient`（`@larksuiteoapi/node-sdk`）**：
  - 主动出站建立 WebSocket 长连接监听 `im.message.receive_v1`，无需公网 IP、无需内网穿透、无需网页应用与 OAuth 重定向页（[larksuite/node-sdk](https://github.com/larksuite/node-sdk)、[飞书开放平台文档](https://open.feishu.cn/document/)）；
  - **两个官方硬约束**：① 事件回调必须在 **3 秒内**返回（否则触发服务端超时重推），因此必须「先入队返回、再异步执行回复」；② 同一 `App ID` 多个客户端连入时为**集群单活随机派发**（非广播），与 `dk-dsh-bots` 单写者持锁启动模型天然匹配；
  - 权限收敛为单聊/群聊接收范围（`im:message.p2p_msg` / `im:message.group_msg` 等）与发消息权限（[飞书开放平台文档](https://open.feishu.cn/document/)）。
- **Slack AI Apps + Socket Mode**：
  - 原生为 Agent 交互抽象了 `assistant_thread_started`、`assistant_thread_context_changed`、`assistant.threads.setStatus`（动态“思考中”状态）与 `setSuggestedPrompts`，并以 `thread_ts` 作为天然多轮会话隔离键（[docs.slack.dev](https://docs.slack.dev/)、[api.slack.com](https://api.slack.com/)）；
  - 通过 Socket Mode（`xapp-` App-Level Token，`connections:write`）走纯出站 WebSocket，无需暴露公网 Webhook URL（[docs.slack.dev](https://docs.slack.dev/)）。

### 3.6 横向协议对比矩阵

| 维度 | A2A | Remote MCP (Streamable HTTP) | OpenAI Chat / Responses | Agent Protocol | ACP | 纯 IM 长连接机器人（飞书 / Slack） |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **核心定位** | 跨系统不透明 Agent 水平协作 | Agent 垂直挂载工具与外部能力 | 通用模型 / 有状态对话 HTTP API | 框架无关 Agent 服务化 | IDE ↔ 编码 Agent 会话控制 | 人类日常零前端聊天入口 |
| **主要适用调用方** | Personal Agent、多 Agent 编排器 | **全部主流 Harness**（Claude / Codex / `dsh`） | 通用工作台、脚本、快捷指令 | LangGraph / 自研前端工作台 | 代码编辑器 / IDE 插件 | 手机端与桌面端人类成员 |
| **多轮会话键** | 服务端不透明 `contextId` | 需由工具参数显式传 `context_id` / `thread_id` | `previous_response_id`（Chat 无状态） | `thread_id` | `sessionId` | `chat_id` / `thread_ts` |
| **长耗时异步支持** | 原生 `Task` + 轮询 + SSE + Webhook | 协议层靠 `io.modelcontextprotocol/tasks`（推荐同时提供工具对兜底） | Responses `background: true` + Webhook | 原生 `Runs` + `POST /runs/stream` + Webhook | `session/update` 流式通知 | 3s ACK 后异步回发 / 改卡片 |
| **运行期补问 / 人工介入** | 原生 `input-required` / `auth-required` | Elicitation（Form / URL 模式） | 需上层自行建模状态 | 依赖 interrupt / state 检查点 | `session/request_permission` | 聊天追问 / 线程续聊 |
| **Harness 零胶水接入** | 较低（需特定适配器） | **极高（开箱即用）** | 中等（多用于模型槽位而非工具） | 较低 | 仅限 IDE 宿主 | 无（面向人） |
| **长期维护成本** | 低（一次建模长期稳定） | **极低（无前端、无 UI）** | 低 | 低–中 | 中（需模拟工作区语义） | **极低（远低于飞书网页应用）** |

---

## 4. 内部路由与多 Bot 编排的四大成熟范式

消息进入唯一入口 Bot 后，内部如何分发给多个专业 Bot？业界一手资料（Anthropic、OpenAI Agents SDK、Google ADK、LangGraph、OpenClaw、Agentgateway）已收敛出四层清晰范式：

### 4.1 范式一：确定性 / 粘性路由（Deterministic / Sticky Routing）

- **机制**：不调用大模型，直接依据请求元数据（调用方身份、来源通道、显式指定标签）或会话当前绑定的 `active_agent` 直接投递。
- **一手案例**：
  - OpenClaw Gateway 使用确定性优先级匹配规则（`bindings`，按 channel account、peer ID、group ID 等特异度依次回退）将入站消息直接分发至对应独立 `agentDir`（[docs.openclaw.ai](https://docs.openclaw.ai/)）；
  - LangGraph 通过持久化状态字段 `active_agent` 记录多轮对话中当前接管会话的专家（[docs.langchain.com](https://docs.langchain.com/)）。
- **价值**：零额外模型延迟、零 Token 成本、多轮续聊绝不会在相邻两轮之间被误路由给另一个 Bot。

### 4.2 范式二：直转交接（Handoff / Transfer）

- **机制**：轻量分类器或分诊（Triage）入口 Bot 判断目标专业 Bot 后，将**当前轮次及回复所有权直接移交给目标 Bot**；目标 Bot 直接产出最终回复返回给外部调用方，入口 Bot 不再二次加工汇总。
- **一手案例**：
  - **OpenAI Agents SDK** `handoffs`：把目标 Agent 包装成路由工具（默认读取 `handoff_description`），并支持通过 `handoff()` 配合 `input_filter` 清洗/裁剪传递给专家的上下文历史（[OpenAI Agents SDK (Python)](https://openai.github.io/openai-agents-python/)、[OpenAI Agents SDK (JS)](https://openai.github.io/openai-agents-js/)）；
  - **Google ADK** `transfer_to_agent`：在事件动作中记录转移意图，切换后续执行上下文给子 Agent（[Google ADK 文档](https://google.github.io/adk-docs/)）；
  - **LangGraph** `Command(update={...}, goto="target_agent")`：无中心二次拦截的接力棒转移（[docs.langchain.com](https://docs.langchain.com/)）；
  - **Anthropic Routing**：强调分类后直入专属 Prompt / 专属模型档位，做到职责分离（Separation of Concerns），避免大杂烩系统提示词相互干扰（[Building Effective Agents](https://www.anthropic.com/engineering/building-effective-agents)）。
- **价值**：省掉回程的一次汇总 LLM 调用，**延迟更低、成本更省、无二次转述失真**（特别适合代码输出、精确查询、格式化结果）。

### 4.3 范式三：总控编排 / Agent-as-Tool（Supervisor / Orchestrator-Workers）

- **机制**：入口 Bot 始终持有对外对话所有权，将内部专业 Bot 视作可调用的工具（可并行或串行调用多个），每个专业 Bot 在**隔离的子上下文**中完成子任务并回传结果，最终由入口 Bot 统一聚合、校对并向外部输出。
- **一手案例**：
  - **Anthropic Orchestrator-Workers**：适用于子任务数量和拆分方式无法预先写死的开放式复杂任务（如跨文件改造、多源深度调研）（[Building Effective Agents](https://www.anthropic.com/engineering/building-effective-agents)）；
  - **OpenAI Agents SDK** `Agent.as_tool()` / `asTool()`（[OpenAI Agents SDK (Python)](https://openai.github.io/openai-agents-python/)、[OpenAI Agents SDK (JS)](https://openai.github.io/openai-agents-js/)）；
  - **Google ADK** `AgentTool`：把完整子 Agent 封装成无状态隔离工具，只把最终输出返回父 Agent（[Google ADK 文档](https://google.github.io/adk-docs/)）；
  - **LangGraph** `create_supervisor`（[`langchain-ai/langgraph-supervisor-py`](https://github.com/langchain-ai/langgraph-supervisor-py)）。
- **价值**：天然支持跨 Bot 协同、多视角汇总与统一对外口径；代价是多出一跳规划与汇总的延迟及 Token 消耗。

### 4.4 范式四：不透明门面 + 协议感知网关（Opaque Facade + Protocol-Aware Gateway）

- **机制**：在执行核心前放置协议感知网关（解析 JSON-RPC / MCP `tools/list`、`tools/call` 与 A2A Task/Context），统一做鉴权、策略过滤、限流与路由，对外仅展现一个不透明门面。
- **一手案例**：
  - **Google ADK** `to_a2a(root_agent)` / `adk api_server --a2a`：直接将编排根 Agent 包装为带 Agent Card 的单一 A2A 服务端点（[Google ADK 文档](https://google.github.io/adk-docs/)）；
  - **Agentgateway**（Rust）：原生解析 MCP 与 A2A，支持将多个后端聚合为单一虚拟端点，并通过 **`mcpAuthorization`（CEL / Cedar 细粒度 RBAC）** 对策略判定无权访问的工具或目标**自动从 `tools/list` 响应中剔除**——调用方甚至无法枚举未授权内部能力的存在（[agentgateway.dev](https://agentgateway.dev/)、[agentgateway/agentgateway](https://github.com/agentgateway/agentgateway)）。

### 4.5 四种路由范式对比

| 路由范式 | 额外延迟 / Token | 输出保真度 | 跨 Bot 协同与汇总 | 最佳适用场景 |
| :--- | :--- | :--- | :--- | :--- |
| **确定性 / 粘性路由** | **0** | **100%（原样）** | 不支持 | 多轮续聊锁定、显式指名、固定调用方专享通道 |
| **Handoff 直转** | 1 次轻量分类 | **高（无回程转述）** | 仅单跳（或接力链） | 单一专业 Bot 可闭环的问答、查数、写代码 |
| **Orchestrator-Workers** | 规划 + 汇总（≥2 跳） | 中（经总控压缩汇总） | **强（并行拆分与综合）** | 跨多个专业领域、需汇总裁决或对比的复杂任务 |
| **不透明门面 + 策略过滤** | 极低（网关层无 LLM） | 原样透传 | 配合前三种使用 | 多成员/多 Harness 隔离授权、隐藏内部 Bot 拓扑 |

**工程共识**：生产环境最优解不是二选一，而是**三段式混合路由**：
`Tier 0 粘性/规则直达` → `Tier 1 单 Bot 可完成则 Handoff 直转` → `Tier 2 跨 Bot 复杂任务走 Orchestrator-Workers 编排汇总`。

---

## 5. 生产级落地案例横评：单端口复用、权限边界与隔离设计

| 对比维度 | Agentgateway | OpenClaw | DS-Bot | Google ADK A2A |
| :--- | :--- | :--- | :--- | :--- |
| **单端口 / 多协议暴露** | 独立 Rust 代理同时承接 MCP（`stdio`/HTTP/SSE/Streamable HTTP）与 A2A，保留会话与任务态（[github.com/agentgateway/agentgateway](https://github.com/agentgateway/agentgateway)） | 同一 Gateway 端口复用 WS 控制面、`/v1/chat/completions` 与 `/v1/responses`（默认均关闭）（[docs.openclaw.ai](https://docs.openclaw.ai/)） | 本地网关（`127.0.0.1:17830`）同端口提供 `/v1/*` REST+SSE、`/mcp` Streamable HTTP 与 `/compat/openai/v1/*`，并原子写 `api-endpoint.json`（不含密钥）（[Fei-Craft/DS-Bot](https://github.com/Fei-Craft/DS-Bot)） | `to_a2a(root_agent)` 或 `adk api_server --a2a` 暴露 A2A + `/.well-known/agent-card.json`（[google.github.io/adk-docs](https://google.github.io/adk-docs/)） |
| **鉴权与爆炸半径** | 前端/路由/后端三层 AuthZ + CEL/Cedar 按 `mcp.tool.target` 粒度控制；**自动剔除无权工具/目标**（[agentgateway.dev](https://agentgateway.dev/)） | ⚠️ **反面警示**：官方文档明确指出其 HTTP Bearer Token **等同完整 Operator 权限（绕过细粒度 scope）**，强烈建议仅限回环/Tailnet，勿直曝公网（[docs.openclaw.ai](https://docs.openclaw.ai/)） | 加盐哈希的 **scoped Bearer Token**，按目标 Bot 白名单授权，且隔离私人 Bot 与 SSE 租约上限（[Fei-Craft/DS-Bot](https://github.com/Fei-Craft/DS-Bot)） | Agent Card 声明 `securitySchemes`，具体 RBAC 需结合前置网关实现 |
| **多调用方会话隔离** | 透传并维持协议级会话/上下文标识 | 每 Agent 独立 `openclaw-agent.sqlite` 与 `agentDir`；`sessions_send` 跨会话通信（注意避免覆盖外部回复路由）（[github.com/openclaw/openclaw](https://github.com/openclaw/openclaw)） | 区分内部连续对话与外部 API Run；对外统一以 `api:*` 身份标记隔离 | A2A `contextId` 归组多轮对话与并行 `Task`；`AgentTool` 运行在无状态隔离上下文 |
| **防提示词注入与记忆卫生** | 网关层策略拦截、工具级最小可见面 | SQLite Provenance 染色（外部来源不晋升 `MEMORY.md`，详见[姊妹篇](./bot-backend-architecture.md)） | **明确将 `im:*` 与 `api:*` 对话行排除出自动长期记忆审校转录**，避免外部注入污染核心记忆（[Fei-Craft/DS-Bot](https://github.com/Fei-Craft/DS-Bot)） | 通过不透明边界隔离内外部工具与内部记忆状态 |

> **关键警示（来自 OpenClaw 官方文档）**：公网暴露无头入口 Bot 时，**绝不能**把等同于宿主管理员权限的全局 Token 直接下发给成员的工作台或 Harness。必须参照 Agentgateway / DS-Bot 实现 **Scoped Token + 路由目标白名单 + 未授权目标不可见过滤**。

---

## 6. 面向 `dk-dsh-bots` 的融合架构建议与现网代码缺口分析

### 6.1 目标参考架构

```text
+---------------------------------------------------------------------------------+
|                             External Callers (Zero UI)                          |
|  Harnesses (Claude/Codex/dsh) | Personal Agents | Workbenches | (Opt.) Feishu WS|
+---------------+---------------+--------+--------+------+------+--------+--------+
                | Streamable HTTP        | A2A /         | REST /        | Outbound
                | /mcp (Bearer)          | Agent Card    | OpenResponses | WSClient
+---------------v------------------------v---------------v---------------v--------+
|               Thin Multi-Protocol Facade (127.0.0.1:17900 via Tunnel)           |
|  - /mcp                  : ask_team_bot / get_task / reply_task / cancel_task   |
|  - /.well-known/agent-card.json & /a2a : A2A Task / contextId / SSE / Webhook   |
|  - /v1/chat/completions & /v1/responses : 工作台兼容 + background + Webhook      |
|  - (Optional Phase 2) Feishu WSClient : 纯消息收发（3s ACK -> 异步回复）          |
+----------------------------------------+----------------------------------------+
                                         |
+----------------------------------------v----------------------------------------+
|                Control Plane (Auth / Policy / Isolation / Audit)                |
|  - Scoped Bearer Token (Hash + timingSafeEqual, 禁全局 Admin Token 下发)         |
|  - Per-Caller Routing ACL (仅注入允许路由的内部 Bot, 未授权不可见)                |
|  - Session Key = (callerId, contextId/threadId) 并发不串台                       |
|  - Rate Limit / Daily Quota / Idempotency-Key / Audit Metadata                  |
+----------------------------------------+----------------------------------------+
                                         |
+----------------------------------------v----------------------------------------+
|               Opaque Front-Door Router Core (Three-Tier Hybrid)                 |
|  Tier 0: Sticky / Rule Direct  -> 续聊锁定 activeBot 或显式规则（0 LLM 跳）      |
|  Tier 1: Handoff Direct        -> 单 Bot 可闭环则直转并原样回传（省一跳失真）      |
|  Tier 2: Orchestrator-Workers  -> 跨 Bot 复杂任务委派并汇总终态                   |
+----------------------------------------+----------------------------------------+
                                         | ctx.inject(['dkBots'])
+----------------------------------------v----------------------------------------+
|                  dk-dsh-bots Host Core & Specialist Bots                        |
|  - bots-service.js (dkBots 门面) + coordination-db.js (works / calls / waits)   |
|  - Specialist Bots (默认禁宿主写盘/Shell, 外部来源标记不进自动长期记忆审校)        |
+---------------------------------------------------------------------------------+
```

### 6.2 现有资产复用 vs 可下线包袱

| 分类 | 仓库模块 / 路径 | 处置建议 | 依据 |
| :--- | :--- | :--- | :--- |
| **直接复用** | [`bin/edge-addon.mjs`](../../bin/edge-addon.mjs) | 保留选配热加载/热重载/卸载机制 | 已实现无需重启 DSH 挂载至 `$DSH_HOME/dk-dsh-gateway/addon/` |
| **直接复用** | [`src/host/bots-service.js`](../../src/host/bots-service.js) | 保留 `dkBots` Cordis 门面并增量扩展 | 干净隔离主包与外置网关，无需把网关代码塞回核心 |
| **直接复用** | [`packages/dk-dsh-edge-gateway/src/store.js`](../../packages/dk-dsh-edge-gateway/src/store.js)、[`src/runs.js`](../../packages/dk-dsh-edge-gateway/src/runs.js) | 保留 SQLite 账本、幂等、配额、同步短等与异步 `runId` 状态机 | 核心异步协调与限流骨架已就绪，可直接映射到 MCP/A2A/Responses |
| **直接复用** | [`src/host/coordination-db.js`](../../src/host/coordination-db.js) | 复用 `works` / `calls` / `waits` 工作树 | 已自带 `root_work_id`、`parent_work_id` 以及 `api_run_id` / `api_idempotency_key` / `api_meta_json` 字段（见下方缺口 1） |
| **建议下线** | [`packages/dk-dsh-edge-gateway/src/web/`](../../packages/dk-dsh-edge-gateway/src/web/) | 移除全部 PWA 与管理前端静态页 | 不再维护移动网页 UI 与桌面端功能追平 |
| **建议下线** | [`packages/dk-dsh-edge-gateway/src/routes.js`](../../packages/dk-dsh-edge-gateway/src/routes.js) 中飞书网页 OAuth / Cookie / CSRF / 远端建删改 Bot 接口 | 下线网页应用鉴权与远端管理面 | 彻底甩掉 OAuth 重定向、自动准入、成员共享与网页管理负担；如仍需飞书聊天，改用独立极薄 `WSClient` 纯机器人适配器 |

### 6.3 当前 `dk-dsh-bots` 必须补齐的 4 个核心技术缺口

对照当前仓库源码，要让单一无头入口路由 Bot 真正跑稳，需要解决以下 4 个具体问题：

1. **异步委派终态绑定（最关键）**
   - **已核实现状**：[`src/host/bots-service.js`](../../src/host/bots-service.js#L365-L394) 在监听到单轮 `turn/end` 时即刻发出 `turn.completed`；而 [`src/host/tools.js`](../../src/host/tools.js#L1059-L1085) 的 `delegate_work` 经 [`dispatchDelegation`](../../src/host/tools.js#L724-L735) 将任务异步投递进 [`src/host/coordination-db.js`](../../src/host/coordination-db.js#L377-L448) 的 `works` / `calls` 表。
   - **问题后果**：如果入口 Bot 异步委派了内部 Bot，外部调用方会在入口 Bot 第一轮说出“已转交某某处理”时就收到 `completed`，**拿不到真正执行结果**。
   - **补齐方向**：利用 [`coordination-db.js`](../../src/host/coordination-db.js#L377-L397) 中已预留的 `api_run_id`、`api_idempotency_key`、`api_meta_json` 列与 `root_work_id` 索引，将外部 `Task` / `Run` 的终态绑定到**整棵工作树（或直转子 `work`）的结案状态**；同时将内部的 `ask_back` / `ask_user` 等待态映射为外部协议的 `input-required`。

2. **多调用方并发与上下文隔离**
   - **已核实现状**：[`src/host/bots-service.js`](../../src/host/bots-service.js#L417-L455) 的 `sendMessage` 直接打进目标 Bot 的唯一前台会话（`rt.chatOf(id)`）。
   - **问题后果**：多名成员的工作台、Personal Agent 和 Harness 同时发消息给同一入口 Bot 时，会全部挤进一条前台队列串行阻塞，并且历史上下文互相串台。
   - **补齐方向**：以 `(callerId, contextId/threadId)` 为隔离键创建/复用独立任务会话（对应 A2A `contextId`、Agent Protocol `thread_id`、Slack `thread_ts`），避免污染桌面端主聊天流；内部专业 Bot 若仅做无状态协查，可按 `AgentTool` 语义在隔离上下文运行（直转续聊则绑定 `activeBotId` 粘性映射）。

3. **最小权限与可路由目标可见性过滤**
   - **借鉴标准**：Agentgateway 的自动发现过滤与 DS-Bot 的 Scoped Token 白名单。
   - **补齐方向**：在网关控制面为每个外部 `callerId` / Token 配置允许路由的内部 Bot 白名单（未授权 Bot 既**不进入路由 Bot 提示词候选集**，也不在任何发现接口中暴露名称）；外部可达 Bot 默认关闭宿主写盘与 Shell 权限，并明确高危工具策略为直接拒绝或挂起 `auth-required`（绝不静默放行）。

4. **外部消息记忆防投毒**
   - **借鉴标准**：DS-Bot 与 OpenClaw 的共同安全结论（见[姊妹篇 §5.3](./bot-backend-architecture.md)）。
   - **补齐方向**：经外部入口路由进入内部 Bot 的回合统一打上不可信来源标签（如 `external` / `api:<callerId>`），默认**不进入自动提炼长期核心记忆的审校转录链路**，防止外部提示词注入被持久化到内部团队记忆中。

---

## 7. 分阶段落地建议与一手来源索引

### 7.1 推荐分阶段路线（MVP → V2）

| 阶段 | 核心交付 | 解锁调用方与收益 |
| :--- | :--- | :--- |
| **Phase 1：无头双协议 MVP** | 1. 剥离 `dk-dsh-edge-gateway` 中的 PWA 与飞书网页 OAuth/管理 UI；<br>2. 补齐主包「工作树终态绑定」与 `(callerId, contextId)` 会话隔离；<br>3. 同端口暴露 **Remote MCP（`POST /mcp`，Streamable HTTP：`ask_team_bot` / `get_task` / `reply_task` / `cancel_task`）** + **轻量 HTTP/SSE + OpenAI 兼容端点（`/v1/chat/completions`、`/v1/responses` 子集）**；<br>4. 启用三段式混合路由（粘性直达 → Handoff 直转 → Orchestrator-Workers）与按 Token 白名单隐藏过滤。 | 零前端维护包袱，立刻打通 Claude Code、Codex、`dsh`、自建工作台与 Personal Agent 的真实业务调用；异步委派结果准确回传、并发不串台。 |
| **Phase 2：完整 A2A 互操作与纯 IM 薄壳** | 1. 补齐标准 A2A 端点与 `/.well-known/agent-card.json`（含 `input-required` 多轮续聊与 Standard Webhooks / JWT 签名 Push Notification）；<br>2. 如团队仍需要聊天软件入口，新增极薄飞书 `WSClient` 长连接纯机器人适配器（3s ACK 入队、零网页应用、零公网入站要求）。 | 与 Google ADK 等原生 A2A 编排生态标准互通；同时兼顾人类在飞书内的纯文本极简触达。 |

### 7.2 全部一手参考来源

- A2A Protocol Specification: https://a2a-protocol.org/latest/specification/
- A2A and MCP Topic Guide: https://a2a-protocol.org/latest/topics/a2a-and-mcp/
- A2A Protocol Repository (Linux Foundation / `a2aproject`): https://github.com/a2aproject/A2A
- Model Context Protocol Specification: https://modelcontextprotocol.io/specification/
- Model Context Protocol Repository & SEPs (`SEP-1686`): https://github.com/modelcontextprotocol/modelcontextprotocol
- OpenAI Responses API Reference: https://platform.openai.com/docs/api-reference/responses
- OpenAI Background Mode Guide: https://platform.openai.com/docs/guides/background
- Open Responses Specification: https://www.openresponses.org/
- LangChain Agent Protocol: https://github.com/langchain-ai/agent-protocol
- LangGraph Supervisor: https://github.com/langchain-ai/langgraph-supervisor-py
- LangChain / LangGraph Official Docs: https://docs.langchain.com/
- Agent Client Protocol (ACP): https://agentclientprotocol.com/
- Agent Client Protocol Repository: https://github.com/agentclientprotocol/agent-client-protocol
- Claude Code MCP Docs: https://code.claude.com/docs/en/mcp
- OpenAI Codex Repository: https://github.com/openai/codex
- DeepSeek Harness (`dsh`) Repository: https://github.com/deepseek-ai/deepseek-harness
- Anthropic — Building Effective Agents: https://www.anthropic.com/engineering/building-effective-agents
- OpenAI Agents SDK (Python): https://openai.github.io/openai-agents-python/
- OpenAI Agents SDK (JS/TS): https://openai.github.io/openai-agents-js/
- Google ADK Docs: https://google.github.io/adk-docs/
- Google ADK Python Repository: https://github.com/google/adk-python
- Agentgateway Docs: https://agentgateway.dev/
- Agentgateway Repository: https://github.com/agentgateway/agentgateway
- OpenClaw Docs: https://docs.openclaw.ai/
- OpenClaw Repository: https://github.com/openclaw/openclaw
- DS-Bot Repository: https://github.com/Fei-Craft/DS-Bot
- Lark/Feishu Node SDK (`WSClient`): https://github.com/larksuite/node-sdk
- Feishu Open Platform Documentation: https://open.feishu.cn/document/
- Slack Developer Docs: https://docs.slack.dev/
- Slack API Reference: https://api.slack.com/
