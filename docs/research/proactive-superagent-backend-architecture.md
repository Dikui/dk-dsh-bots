# 主动式 Superagent 与 Always-On Agent 后端架构深度调研

> 调研日期：2026-12-12
> 目标路径：`docs/research/proactive-superagent-backend-architecture.md`
> 承接文档：本文是 [bot-backend-architecture.md](./bot-backend-architecture.md)（`DSH` / `DS-Bot` / `Grok Bot` / `OpenClaw` / `NanoClaw`）的姊妹篇，聚焦 2026 年下半年兴起的 **Superagent** 与 **Always-On / Proactive Agent** 新一代产品与开源后端架构。
> 调研原则：仅采信一手来源（官方 GitHub 仓库源码/文档与官方产品/帮助中心文档）；对闭源云托管产品严格区分“官方公开披露”与“未公开内部实现”。

---

## 1. 调研范围与一手来源声明

| 调研对象 | 类别与定位 | 一手来源（官方仓库 / 官方文档） | 核查边界说明 |
| :--- | :--- | :--- | :--- |
| **`dsh-superagent-prototype`** | 开源主动式编码 Superagent 原型（基于 DeepSeek Harness） | [deepseek-ai/dsh-superagent-prototype](https://github.com/deepseek-ai/dsh-superagent-prototype) | `main` 分支；完整核查 `docs/000–007`、`cordis.patch.yml`、`SETUP.md`、`src/` |
| **DeerFlow 2.0** | 开源 Python/LangGraph 长程 SuperAgent Harness | [bytedance/deer-flow](https://github.com/bytedance/deer-flow) | `main` 分支；核查 `docs/ARCHITECTURE.md`、`docs/task-continuity.md` |
| **Anthropic Always-On 蓝图** | 官方 Always-On Agent 五原语架构指南 | [claude.com/resources/articles/building-always-on-agents](https://claude.com/resources/articles/building-always-on-agents) | 官方工程架构文章；提出“默认休眠”与五原语模型 |
| **Waku Agent** | 开源 Always-On Agent 参考实现（Python + SQLite + 托管网关） | [ShenSeanChen/waku-agent](https://github.com/ShenSeanChen/waku-agent) | `main` 分支；核查 `docs/architecture.md`、`waku/alwayson/`、`sql/init_supabase.sql` |
| **LoopX** | 开源 24/7 控制面与 Effect 解释器 | [loopx-project/loopx](https://github.com/loopx-project/loopx) | `main` 分支；核查 `docs/architecture.md`、`loopx/` |
| **GCP Always-On Memory Agent** | Google ADK + Gemini 后台记忆巩固 Agent 参考实现 | [GoogleCloudPlatform/generative-ai (always-on-memory-agent)](https://github.com/GoogleCloudPlatform/generative-ai/tree/main/gemini/agents/always-on-memory-agent) | `main` 分支；核查 `README.md` 与 `agent.py` |
| **OpenAI Dots（含 Dotmail）** | 闭源主动式云端个人/企业 Agent | [openai.com/index/bringing-dots-to-more-people-in-chatgpt](https://openai.com/index/bringing-dots-to-more-people-in-chatgpt/)、[help.openai.com (Dots FAQ / Dotmail)](https://help.openai.com/en/articles/20001529-dots-privacy-security-and-safety-faqs)、[learn.chatgpt.com/docs/dots](https://learn.chatgpt.com/docs/dots/getting-started) | 闭源 SaaS；仅采信官方公开说明的云端电脑、Dotmail、安全边界；内部调度/VM 编排器未公开 |
| **CopilotKit OpenDots** | 开源 Dots 风格多端（文本/通话/Slack）Agent 模板 | [CopilotKit/OpenDots](https://github.com/CopilotKit/OpenDots) | `main` 分支（仓库标注已并入 `CopilotKit/OpenBot`）；核查 `README.md`、`docs/COMPUTERS.md`、`docs/CONNECTIONS.md`、`src/server/` |
| **Anthropic Claude Duet** | 闭源主动式云端 Agent（早报/跨工具监控/审批） | [claude.com/product/claude-duet](https://claude.com/product/claude-duet)、[claude.com/resources/articles/claude-duet](https://claude.com/resources/articles/claude-duet)、[support.claude.com/en/articles/17631495](https://support.claude.com/en/articles/17631495-get-started-with-claude-duet) | 闭源 SaaS；仅采信官方公开的云 VM、浏览器接管、连接器与审批卡点；内部队列与存储实现未公开 |
| **Meta Muse** | 闭源主动式个人 Agent（Secure VM + Confidential VM） | [ai.meta.com/muse](https://ai.meta.com/muse/)、[meta.com/help/superintelligence/947796291517569](https://www.meta.com/help/superintelligence/947796291517569/)、[1047255454427887](https://www.meta.com/help/superintelligence/1047255454427887/) | 闭源 SaaS；仅采信官方公开的 Secure VM、Confidential VM（TEE）、凭证隔离存储与审批机制；内部细节未公开 |

---

## 2. 范式跃迁：从“响应型 Bot 宿主”到“主动式 Superagent / Always-On 架构”

相比于上一代围绕 IM 群聊与多角色协同设计的 Bot 宿主（如 `DS-Bot`、`OpenClaw`、`NanoClaw`），`superagent`、`always-on-agent`、`Dots`、`Claude Duet` 与 `Meta Muse` 所代表的新一代后端架构出现了四个显著的工程转向：

1. **“默认休眠（Asleep by Default）”的事件驱动运行时**：Always-On 并不是让大模型循环 24/7 空转烧 Token，而是让 **Agent 绝大多数时间处于休眠状态**，仅由外部 Webhook、定时调度或内部延迟触发器写入持久化事件收件箱后短时唤醒执行一次 `Run`，持久化状态并重新休眠（[Anthropic Building Always-On Agents](https://claude.com/resources/articles/building-always-on-agents)）。
2. **注意力经济与两级降噪调度（Decider / Eval）**：当 Agent 主动监听全量 GitHub 仓库或企业 IM 群时，核心瓶颈从“算力”转移为“人类注意力过载”。因此后端不再把所有事件直接丢给执行器，而是引入 **主控路由/评估层（Router / Eval）** 先做确定性白名单闸门（Gate）与语义研判（Assessment），决定“忽略 / 仅记录 / 合并批处理 / 建单派工”（[dsh-superagent 000-philosophy.md](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/main/docs/000-philosophy.md)、[001-domain.md](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/main/docs/001-domain.md)）。
3. **跨表面/独立地址入口与“无会话”连续实体**：从“每个聊天窗口开一个 Session”转向单一连续实体跨 Web、Slack、语音通话（`OpenDots`）甚至专属邮箱（`Dotmail` `@dotmail.com`）接收异步委派（[help.openai.com Dotmail](https://help.openai.com/en/articles/20001732-set-up-and-use-your-dots-email)、[OpenDots README](https://github.com/CopilotKit/OpenDots/blob/main/README.md)）。
4. **只读自主 vs 变更挂起（Deferred Tool Calls / Credential Proxy）**：主动型后台运行极易受间接提示词注入影响，主流后端在架构上将“只读/调研”与“写/支付/外发”彻底切分——高危工具调用不阻塞进程，而是持久化待批状态并结束当前运行，等人类批准后再用原存储参数重放执行（[Anthropic Building Always-On Agents](https://claude.com/resources/articles/building-always-on-agents)、[OpenDots CONNECTIONS.md](https://github.com/CopilotKit/OpenDots/blob/main/docs/CONNECTIONS.md#L13-L22)）。

```text
  [ GitHub / Feishu / Slack / Cron / Email(Dotmail) / Voice ]
                              │
                              ▼ (Webhook / Poll / Gateway Ingress)
┌─────────────────────────────────────────────────────────────────────┐
│                1. Durable Event Inbox & Dedup Gate                  │
│   - 幂等去重 (external_id / Trigger)   - 确定性准入白名单 (Gate)       │
└─────────────────────────────┬───────────────────────────────────────┘
                              │
                              ▼ (Batch / Wakeup Timer)
┌─────────────────────────────────────────────────────────────────────┐
│          2. Router / Eval / Control Plane (主控评估与调度层)         │
│   - 决定: Ignore / Observe("would accept") / Accept(Mandate+Ticket)  │
│   - 维护: Slot 配额、Work 租约、中断恢复标记                          │
└──────────────┬──────────────────────────────────────┬───────────────┘
               │ (派工 Assignment / Subagent)          │ (持久化状态)
               ▼                                      ▼
┌──────────────────────────────┐        ┌─────────────────────────────┐
│ 3. Isolated Executor / VM    │        │ 4. Memory & Outbox / Gates  │
│  - 独立 Session + 目录/容器   │◄──────►│  - 分层记忆 + 后台巩固       │
│  - 5s 慢命令自动后台化        │        │  - 延迟审批挂起 (Deferred)   │
│  - 无凭证/代理注入执行        │        │  - Outbox 幂等串行投递       │
└──────────────────────────────┘        └─────────────────────────────┘
```

---

## 3. 分系统深度拆解

### 3.1 Superagent 路线：`dsh-superagent-prototype` 与 `DeerFlow 2.0`

#### （1）DeepSeek `dsh-superagent-prototype`：面向注意力的领域状态机 + DSH Bundle
`deepseek-ai/dsh-superagent-prototype` 是 DeepSeek 团队内部实践脱敏公开的**主动式编码 Superagent 研究原型**，以 Bundle 形式运行在 [DeepSeek Harness (`dsh`)](https://github.com/deepseek-ai/deepseek-harness) 之上，设计核心第一条即是：**“尽可能少占用人类注意力，同时交付最大价值”**（[README.md](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/main/README.md)、[docs/000-philosophy.md](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/main/docs/000-philosophy.md)）。

* **严格的领域对象流转（`src/core/` 纯逻辑零 I/O）**：
  系统抽象出 `Source → Trigger → Thread → Eval → Mandate → Ticket → Assignment → Subscription` 模型（[docs/001-domain.md](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/main/docs/001-domain.md)、[docs/007-architecture.md](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/main/docs/007-architecture.md#L44-L110)）：
  * **`Source` 与 `Thread`**：GitHub（通知、订阅 Issue/PR、CI、合入/关闭）与飞书（实时事件、历史补漏、订阅话题轮询）将外部载荷转换为不可变 `Trigger`，归入时间序 `Thread`；每个 `Thread` 同时最多运行一个 `Eval`，期间新到的 `Trigger` 自动合并进下一批。
  * **两层评估 `Eval`（确定性 Gate + 模型 Assessment）**：Gate 根据来源白名单与二维准入表（Admission Table）把消息判定为 `explicit`（显式请求）、`inferred`（推断候选）或 `not admitted`；`acceptMode` 支持 `off` / `observe`（**默认开启观察模式**：模型照常研判但只记录 `"would accept"` 不建单，极大降低团队初期噪音）/ `auto`（[docs/002-authorization.md](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/main/docs/002-authorization.md#L46-L105)）。
  * **`Mandate` 与版本化 `Policy`**：每次接单生成不可变授权 `Mandate`（记录 `policy_version`、范围、强度与匹配规则）；若规则变更导致策略版本更新，旧 `Eval` 自动作废重排，已结束工单被人类唤醒前必须先重检 `Mandate`（Revalidation）。
  * **`Subscription` 扇出与 Follow-up 归属**：工单订阅的 `Thread` 收到新消息时**直接扇出为工单 `Input` 绕过 `Eval`**；若人类在工单线程下继续追问，该消息所有权归当前 `Executor` 处理，若超出范围则调用 `orchestrator_trigger_handback` 退回重新进入 `Eval`（[docs/002-authorization.md](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/main/docs/002-authorization.md#L18-L45)）。
* **双 Preset 隔离与 5 秒前台让路机制（`cordis.patch.yml`）**：
  通过 `cordis.patch.yml` 注册两个专用 Preset（[cordis.patch.yml](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/main/cordis.patch.yml#L13-L193)）：
  * **Main Session（`dsh-superagent-router`）**：只配备 14 个调度/评估/读取工具，禁用文件写与子 Agent，且对 `bash` 施加 `noWait` 护栏（禁止 `sleep`、禁止 >30s 超时、禁止 >5s `job_output` 等待），确保路由主脑永不阻塞在慢命令上（[docs/007-architecture.md](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/main/docs/007-architecture.md#L490-L515)）。
  * **Executor Session（`dsh-superagent-worker`）**：每张工单独占 `worker-<ticketId>` Session 与独立目录（通常 `git worktree` 准备），前台 Shell 命令与作业等待阈值设为 **5 秒**——超过 5 秒自动转入 DSH 后台作业，从而在下一步立刻响应人类新输入；回合结束时若仍有后台作业或子 Agent，保持占槽工作状态最多 30 分钟等待完成唤醒（[docs/003-execution.md](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/main/docs/003-execution.md#L23-L61)）。
* **事务后置副作用队列与串行 Outbox（`orchestrator.sqlite`）**：
  单一 SQLite 文件（含生成列索引活跃行）承载领域状态、`effect` 队列与 `outbox` 回执。`Engine` 在数据库事务内同步写入状态并 `enqueue` 副作用（`assessment` / `launch` / `delivery` / `relay` / `notice` / `reply`），提交后才由 `Passes` 每 2 秒执行；Outbox 对同一工单同一会话的出站消息严格串行保序（确保“接单确认”一定早于“PR 结果”发出）（[docs/003-execution.md](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/main/docs/003-execution.md#L153-L191)、[docs/007-architecture.md](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/main/docs/007-architecture.md#L164-L182)）。

#### （2）ByteDance `DeerFlow 2.0`：Python / LangGraph 长程 SuperAgent Harness
与 DeepSeek 的事件驱动单仓库架构不同，字节跳动开源的 `bytedance/deer-flow`（v2.0）代表了面向研究、编码与产物交付的 **Python 线程隔离型 SuperAgent Harness**（[README.md](https://github.com/bytedance/deer-flow/blob/main/README.md)、[docs/ARCHITECTURE.md](https://github.com/bytedance/deer-flow/blob/main/docs/ARCHITECTURE.md)）：

* **严格单向依赖的分层拓扑**：`Nginx (2026)` 作为唯一回环暴露入口，转发至 `FastAPI Gateway (8001)` + `Next.js (3000)` + 可选 K8s `Provisioner (8002)`。后端代码强制拆为可发布的 `deerflow` Harness 包与不可逆引用的 `app`（Gateway + 飞书/Slack/Telegram/Discord/钉钉适配器），由 CI 测试强守边界（[docs/ARCHITECTURE.md](https://github.com/bytedance/deer-flow/blob/main/docs/ARCHITECTURE.md#L26-L66)）。
* **Lead Agent 中间件链与长任务连续性**：`make_lead_agent()` 串联 `ThreadData → Uploads → Sandbox → Summarization → Title → TodoList → ViewImage → Clarification` 八段中间件，将 `SubagentExecutor`、长期 MCP 租约（`McpTaskService`）及定时任务统一走同一 Gateway 生命周期；在上下文压缩连续性上，采用 `task_note`（每线程限 8 条）+ 独立于沙箱之外的 SQLite FTS5 `history.sqlite`（`history_search` / `history_read`）替代向量检索，实验验证其零向量依赖即可精确溯源被压缩掉的上下文（[docs/ARCHITECTURE.md](https://github.com/bytedance/deer-flow/blob/main/docs/ARCHITECTURE.md#L71-L165)、[docs/task-continuity.md](https://github.com/bytedance/deer-flow/blob/main/docs/task-continuity.md)）。
* **双面运行上下文信任边界**：客户端可写 `body.context` 与 `body.config`，Gateway 在入站时强制清洗敏感标志（如 `non_interactive`、`disable_clarification`、`github_token` 仅内部调度器/IM 策略可赋予），防止前端伪造绕过澄清或权限（[docs/ARCHITECTURE.md](https://github.com/bytedance/deer-flow/blob/main/docs/ARCHITECTURE.md#L177-L182)）。

---

### 3.2 Always-On Agent 路线：Anthropic 五原语与开源参考实现

#### （1）Anthropic 官方架构蓝图：Building Always-On Agents
Anthropic 在《Building always-on agents》中系统阐述了“让 Agent 看起来永远在线、实则大部分时间处于休眠”的五原语后端设计（[claude.com/resources/articles/building-always-on-agents](https://claude.com/resources/articles/building-always-on-agents)）：
1. **Event Inbox**：持久化事件队列（数据库表），按会话分配 Worker 顺序消费 Webhook、定时触发与后台结果，确保休眠期间事件零丢失。
2. **Timers**：允许 Agent 为自己设定未来跟进提醒或周期性检查，到点自动向 Inbox 投递唤醒事件。
3. **Memory**：跨独立 `Run` 与 `Session` 持久化指令、笔记与任务进展。
4. **Permissions（核心差异点）**：采用**凭证注入代理（Credential-Injecting Proxies）**与**延迟工具调用（Deferred Tool Calls）**——当 Hook 拦截到需审批的高危操作时，直接保存会话状态并结束当前运行释放计算资源，待人类确认后再恢复执行。
5. **Outbox**：独立的出站表与分发器，控制发送节奏、格式降级与幂等投递，同时允许无动作时保持静默。

#### （2）开源实现 1：`ShenSeanChen/waku-agent`（几乎一对一落地五原语）
`waku-agent` 在单文件 SQLite `state.db`（WAL 模式）之上用清晰的 Python 代码完整落地了上述五原语，并额外给出了 **自托管单机 (`waku serve`)** 与 **多租户按需拉起容器 (`WAKU_HOSTED=1`)** 两套后端形态（[docs/architecture.md](https://github.com/ShenSeanChen/waku-agent/blob/main/docs/architecture.md#L82-L250)）：
* **收件箱去重与批合并**：`events` 表利用 `UNIQUE(source, external_id)`（如 Telegram `update_id`、Slack `event_id`、GitHub `X-GitHub-Delivery`）丢弃重复投递；Worker 领走最老的 `pending` 行后**故意等待 3 秒合并同一会话的其他待处理事件**，减少碎片化 LLM 调用；重启时把所有 `claimed` 行重置为 `pending` 实现零丢失恢复。
* **外部驱动的周期 Timer**：`schedule_task` 写入 `timers` 表；对 `repeat`（`daily` / `weekdays`）定时器，由宿主机循环而非模型自身负责推进 `due_at`（用 `timer:<id>:<date>` 幂等键），停机超过 12 小时仅补跑最近一次错过的触发，防止模型出错导致系列中断。
* **幂等 Outbox 与静默约定**：每轮 `Run` 只生成一条带 `UNIQUE(idempotency_key)` 的 `outbox` 行（GitHub 评论尾部附带隐藏标记防崩溃后重复发帖）；模型输出空或 `SILENT` 时不写 `outbox`。
* **托管网关隔离容器（`WAKU_HOSTED=1`）**：常驻网关（`control.db`）接收 Slack/Webhook 并将租户容器无 token 休眠 15 分钟后销毁，有事件时拉起容器并通过 `POST /api/events` 投递；容器内工具调用 Slack/Gmail/Notion 均打向网关代理（如 `/connect/notion/mcp`），**租户容器内不存任何第三方 OAuth Token**，网关硬性拦截写操作（[docs/architecture.md](https://github.com/ShenSeanChen/waku-agent/blob/main/docs/architecture.md#L159-L229)）。

#### （3）开源实现 2：`loopx-project/loopx`（24/7 Goal 控制面与 Effect 解释器）
`loopx` 把 Always-On 控制面形式化为 **Effect Interpreter（`model → effect request → harness interprets effect → observation → model`）**（[docs/architecture.md](https://github.com/loopx-project/loopx/blob/main/docs/architecture.md#L80-L189)）：
* 将系统分为 6 个持久控制面层：**Registry**（目标与仓库及可选 `authority_sources` 的字节级 `sha256` 完整性锚定）、**Goal State**、**Run Log**、**Run History**、**Status / Attention Queue**（首屏聚合待人类处理项）与 **Compute Quota**（按目标限流自动计算配额）。
* 支持挂载只读 `next_probe` 外部探测命令做心跳前置观察，并将 Turn 结算严格类型化（`TurnResultKind` 区分 `validated_progress`、`validated_completion` 与 `terminal_closeout_failed`——后者在已扣减配额和落盘写回后仅重试收尾，绝不重跑副作用）。

#### （4）开源实现 3：Google Cloud `always-on-memory-agent`（无向量库的后台记忆巩固层）
Google Cloud 官方 ADK 示例展示了 **“轻量廉价模型 24/7 后台记忆巩固”** 模式（[README.md](https://github.com/GoogleCloudPlatform/generative-ai/blob/main/gemini/agents/always-on-memory-agent/README.md)、[agent.py](https://github.com/GoogleCloudPlatform/generative-ai/blob/main/gemini/agents/always-on-memory-agent/agent.py#L80-L150)）：
* 放弃传统 Vector DB + Embedding，只用一个 SQLite `memory.db`（`memories`、`consolidations`、`processed_files` 三张表）配合 `Gemini 3.1 Flash-Lite` 低成本运行三个协同 Agent：`IngestAgent`（监听 `./inbox` 目录与 `POST /ingest`，提取摘要/实体/主题/重要性）、`ConsolidateAgent`（默认每 30 分钟模拟睡眠巩固，跨未巩固记忆建立关联与高维洞见）与 `QueryAgent`（带记忆引用回答检索）。

---

### 3.3 OpenAI Dots 与 `CopilotKit/OpenDots`

#### （1）OpenAI Dots（闭源 SaaS，基于官方公告与 Help Center 文档）
OpenAI 在 2026 年底全面推广 **Dots**，将其定位为“在聊天间隙持续工作的常驻自主个人助手”（[OpenAI 公告](https://openai.com/index/bringing-dots-to-more-people-in-chatgpt/)、[learn.chatgpt.com/docs/dots](https://learn.chatgpt.com/docs/dots/getting-started)）：
* **官方公开的后端能力与入口设计**：
  * **专用云端电脑与浏览器**：每个 Dot 拥有独立的云端计算环境与浏览器，可在用户离线后异步执行研究、比价、监控、文件整理，并通过连接器集成日历、文档与消息工具（[help.openai.com/en/articles/20001530](https://help.openai.com/en/articles/20001530-getting-started-with-your-dot)）。
  * **Dotmail（专属异步邮箱入口）**：OpenAI 为每个 Dot 分配独立邮箱地址（如 `handle@dotmail.com`），使用户无需把整个 Gmail/Outlook 收件箱授权给 Agent，只需在邮件中转发或 CC 该 Dot 即可触发异步处理（[help.openai.com/en/articles/20001732](https://help.openai.com/en/articles/20001732-set-up-and-use-your-dots-email)）。这是比全量 OAuth 授权收窄得多的高安全异步触发面。
  * **安全与权限边界**：官方文档明确了人工审批控制、随时暂停/停止能力，以及针对网页/邮件/文档中**间接提示词注入（Prompt Injection）**的指令与外部数据隔离及自动审查机制（[help.openai.com/en/articles/20001529](https://help.openai.com/en/articles/20001529-dots-privacy-security-and-safety-faqs)）。
* **闭源未公开部分**：OpenAI 未公开 Dots 云端 VM 的虚拟化底座、休眠唤醒调度队列、Dotmail 邮件解析流水线及记忆存储底层架构。

#### （2）`CopilotKit/OpenDots`：开源版“每 Dot 一台容器电脑 + 多表面协同”后端
`CopilotKit/OpenDots`（现已作为皮肤并入 `CopilotKit/OpenBot`）完整开源了类似 Dots 的后端架构，支撑同一 Specialist Dot 在 **Web 富交互聊天、WebRTC 实时语音通话、Slack 线程与后台定时任务** 之间无缝流转（[README.md](https://github.com/CopilotKit/OpenDots/blob/main/README.md)、[src/server/index.ts](https://github.com/CopilotKit/OpenDots/blob/main/src/server/index.ts)）：

* **AG-UI 协议与“语音实时面 + 后台计算面”双轨分离**：
  Web 前端通过 AG-UI 协议连接 Hono + CopilotKit Runtime + TanStack AI；在语音通话（`voice.ts`）场景下，系统并不让实时语音模型亲自慢吞吞调用浏览器或代码工具，而是由**低延迟实时语音链路桥接后台 Compute Agent（`DotAgent`）**，两者共享线程上下文与权限约束，使对话在执行耗时任务时不卡顿（[README.md](https://github.com/CopilotKit/OpenDots/blob/main/README.md#L126-L186)）。
* **每 Dot 独立容器电脑与最小权限派生令牌（`computer-service.ts` + `compose.computers.yml`）**：
  * `computer-supervisor` 是唯一挂载 `/var/run/docker.sock` 的独立控制网络容器，负责按 Dot ID 动态拉起各自的 `opendots-computer` 容器并挂载独立的持久卷（保留浏览器 Cookie 与工作区文件）（[docs/COMPUTERS.md](https://github.com/CopilotKit/OpenDots/blob/main/docs/COMPUTERS.md#L1-L55)、[compose.computers.yml](https://github.com/CopilotKit/OpenDots/blob/main/compose.computers.yml)）。
  * 应用服务端用主密钥 `COMPUTER_TOKEN` 通过 `HMAC-SHA256("opendots-computer:" + dotId)` 为每个 Dot 派生隔离凭据，并在响应流中强制剔除基础设施密钥（`split(secret).join('[redacted]')`）；支持浏览器**人类接管锁（`holder: 'bot' | 'human'`）**，人类接管期间 Agent 收到 `HTTP 409` 并被要求交还后重新抓取快照（[src/server/computer-service.ts](https://github.com/CopilotKit/OpenDots/blob/main/src/server/computer-service.ts#L41-L117)）。
* **存储审批与防参数篡改重放（`docs/CONNECTIONS.md` + `runner.ts`）**：
  * 远程 MCP 连接器默认以 `readOnlyHint` 区分读写；任何非只读工具调用由服务端将**完整的 `{connection, tool, arguments}` 冻结存库并挂起**，待用户在 Web 端点击 `Approve & run` 时**直接执行服务端原存参数**（绝不信任审批请求携带的修改参数），并设置 1 小时过期与单次执行防重放；在 Slack 或定时任务中遇到需审批工具时直接要求用户回到 Web 端处理（[docs/CONNECTIONS.md](https://github.com/CopilotKit/OpenDots/blob/main/docs/CONNECTIONS.md#L13-L24)）。
  * 后台调度器 `Runner`（`runner.ts`）每 1 秒抢占带租约（`lease`）的任务，运行期每 `100ms` 轮询检查权限/租约是否被撤销（`store.owns(claim)`），若服务重启则将运行中任务标为 `Interrupted` 等待人工复核后重试（[src/server/runner.ts](https://github.com/CopilotKit/OpenDots/blob/main/src/server/runner.ts#L29-L95)）。

---

### 3.4 Anthropic Claude Duet 与 Meta Muse（闭源主动型云端 Agent）

两者均为 2026 年秋发布的闭源托管云端主动型 Agent，官方公开资料清晰勾勒了其产品级后端架构边界，同时保留了内部调度实现的黑盒边界：

#### （1）Anthropic Claude Duet（面向个人与小微企业的主动型副驾驶）
* **官方公开架构边界**（[claude.com/product/claude-duet](https://claude.com/product/claude-duet)、[claude.com/resources/articles/claude-duet](https://claude.com/resources/articles/claude-duet)、[support.claude.com/en/articles/17631495](https://support.claude.com/en/articles/17631495-get-started-with-claude-duet)）：
  * **专属云 VM + 云端浏览器**：每位用户后台运行在独立的云端虚拟机与浏览器中，支持离线续作与在遇验证码/人工登录时由用户接管浏览器。
  * **账户上下文共享 + 高频连接器轮询**：直接继承用户现有 Claude 账户的 Memory、Skills 与授权 Connectors（如 Gmail、Calendar、Slack、Stripe、QuickBooks、HubSpot），每数小时主动扫描更新与停滞线程，在每日开端推送聚合优先级和草拟回复的 **Morning Brief**。
  * **明确的人机审批闸门**：敏感动作（发消息/邮件、付款、签署、删数据）强制停在待审核状态（如产出草稿队列），必须人工确认后才对外生效。
* **闭源未公开部分**：内部定时扫描频率调度器、连接器凭据代理细节、VM 冷热池调度及记忆存储后端未公开。

#### （2）Meta Muse（面向消费场景 + 硬件级隐私隔离的个人 Agent）
* **官方公开架构边界**（[ai.meta.com/muse](https://ai.meta.com/muse/)、[meta.com/help/superintelligence/947796291517569](https://www.meta.com/help/superintelligence/947796291517569/)、[1047255454427887](https://www.meta.com/help/superintelligence/1047255454427887/)）：
  * **Secure VM + 独立安全凭证库（Secure Credentials Store）**：为每位用户分配独立隔离的云端虚拟机与浏览器，支持接入日常个人/商业应用及 WhatsApp / Instagram / Messenger / Mac 多端入口；账号密码、Token 与支付方式保存在与 AI 模型隔离的 **Secure Credentials Store** 中，模型无法直接读取原始密码。
  * **Confidential VM（基于硬件 TEE 的高隐私层级）**：Meta 官方文档披露了可选的 **Confidential VM** 模式——借助硬件可信执行环境与用户密钥加密，用户的对话、记忆与文件对 Meta 自身不可见且不用于模型训练，后台仅保留运行所必需的最小系统遥测元数据（在线时长、Token 计数、错误日志与基础计费指标），以及用户显式授权的、必须经由 Meta 路由的非机密连接器。
  * **权限审批提示**：敏感操作（外发消息、支付、预订等）触发显式用户确认（同时提供受争议的细粒度授权/自动允许选项管理）。
* **闭源未公开部分**：内部任务编排图、跨消息通道路由器与安全拦截代理的具体实现代码未公开。

---

## 4. 横向架构对比矩阵（Superagent / Always-On / 前篇 Bot 体系）

| 工程维度 | `dsh-superagent-prototype` | `DeerFlow 2.0` | `Waku Agent`（Always-On 参考） | `OpenAI Dots` / `CopilotKit OpenDots` | `Claude Duet` / `Meta Muse` | `DS-Bot`（前篇对照） |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **核心抽象** | 单一团队智能体：`Trigger → Eval → Mandate → Ticket` | 线程级 Lead Agent + Subagents | 休眠待命的五原语单实体（Inbox/Timers/Memory/Permissions/Outbox） | 具备独立电脑的跨表面 Specialist Dot | 用户独占云电脑的个人主动式副驾驶 | 多具名 Bot 组成的私聊 + 群聊协作团队 |
| **唤醒与输入来源** | GitHub 轮询/通知 + 飞书长连接事件 | Web UI + 定时任务 + IM 通道（飞书/Slack/TG 等） | Webhook + Cron `timers` + IM；3s 批合并 | Dots: 聊天 + **Dotmail** + 定时；OpenDots: Web/Slack/WebRTC 语音/定时 | 日历/邮件/SaaS 连接器周期扫描 + 对话；Muse 含 WhatsApp/IG/Messenger | 用户直聊 + 8 大 IM + 本地 API/MCP + 手机加密链路 + 定时任务 |
| **降噪与准入控制** | **强**：Gate 白名单二维表 + `observe` 模式只记不做 | 依赖 `Clarification` 与运行时上下文清洗 | `SILENT` 静默约定 + 外部事件幂等去重 | Dots 具指令/外部数据隔离；OpenDots 含 Slack 白名单 | Duet 晨报聚合过滤；Muse 含敏感动作拦截 | `visible` 0 唤醒 + `steward`/后台审校 |
| **执行隔离环境** | 每 Ticket 独立 DSH Session + 独立工作目录（`worktree`） | Docker `AioSandboxProvider`（生产）/ 本地（开发） | 单机 `state.db` 或 `WAKU_HOSTED=1` 无 Token 休眠租户容器 | Dots: 云 VM+浏览器；OpenDots: Docker Supervisor **每 Dot 一容器** + HMAC 派生 Token | **每用户独占云 VM + 浏览器**（Muse 额外提供硬件 TEE Confidential VM） | 共享宿主进程（Docker 版整体容器隔离）+ 私人 Bot 逻辑隔离 |
| **审批与防注入机制** | `Mandate` 不可变授权 + `Assignment` 只读策略边界；默认非管理员无写权限 | Gateway 清洗前端伪造标志 + `ask_clarification` | 危险调用挂起进等待态；托管网关代理 Token 且硬拒写工具 | OpenDots: **服务端冻存原参数**，仅在 Web 端单次重放（1h 过期） | 敏感写/支付前挂起确认；Muse 凭证存 `Secure Credentials Store` | `approvals.js` 证据漂移复核 + `privacy.js` + IM/API 隔离出记忆审校 |
| **后台长任务策略** | **5s 阈值转后台作业**，不堵主路由；最多保留 30m 槽位 | `SubagentExecutor` + `McpTaskService` 租约 | 阻塞审批直接结束当前 Run 释放内存，审批后新 Run 继续 | OpenDots: `Runner` 租约 + 每 100ms 检权；语音与计算分离 | 云端离线异步执行；网页验证码/登录支持人工接管浏览器 | `steer.js` 5s/插话时自动剥离命令进 DSH `tool-jobs` 后台运行 |
| **记忆与连续性** | 工单跟随 Thread 订阅扇出，结单后人类留言凭 Mandate 唤醒 | `ThreadState` + `task_note` + 无向量 SQLite FTS5 `history.sqlite` | `state.db`（Semantic/Episodic）+ 检索门控 + 周期巩固 | Dots: 账户持久化；OpenDots: Space 文档 + 容器持久卷 | Duet: 继承 Claude 账户记忆/Skills；Muse: Confidential VM 加密记忆 | AgentMemoryRepo Markdown + 冻结快照保 Prefix Cache + `chat-index.sqlite` FTS5 |

---

## 5. 专题对比：`DS-Bot` vs `dsh-superagent-prototype`（同出 DSH 底座的两种后端哲学）

由于两者均建立在 `deepseek-ai/deepseek-harness`（`dsh`）之上，直接对照它们的架构取舍，对构建自研 DSH Bot 后端（如 `dk-dsh-bot`）具有极高的参考价值：

| 对比维度 | `Fei-Craft/DS-Bot` | `deepseek-ai/dsh-superagent-prototype` |
| :--- | :--- | :--- |
| **定位与交互范式** | **多 Bot 团队协作工作台**（用户像管理者一样在私聊/群聊里与 Chief、Coder、Writer 等多个具名 Bot 交互） | **单实体主动式工程代理**（嵌入团队 GitHub / 飞书协作流，尽量不额外开独立聊天界面，极力节省人类注意力） |
| **会话与上下文组织** | 每个 Bot 在私聊与每个群里维持**单一连续对话**，靠 `steward.js` 切分 `part` 并带摘要交接 | **按工作单元隔离**：`Main Session (router)` 永不写代码只管路由；每个 `Ticket` 独占 `worker-<id>` Session 与工作目录 |
| **多任务 / 并发方式** | 靠“多个不同 Bot 并行” + `coordination.sqlite`（`works`/`calls`/`waits`）做群聊派活与防环路 | 靠“同一套 Executor 并发槽位（`WorkerSlots`）”同时推进多张 Ticket，且永远预留 +1 应急槽位给人类消息插队 |
| **外部事件准入策略** | 配对 IM / API Token 校验后直接投递到对应 Bot 或群聊，依靠 Bot 指令与权限预设控制行为 | **强前置两层闸门**：先过 `Source` 确定性 `Admission Table`，再由 Router 模型用 `orchestrator_eval` 研判；默认 `observe` 模式先验证准确率 |
| **长命令与响应式交互** | `steer.js` 在用户插话时将慢 Shell 剥离进后台；支持多端（Electron / 端到端加密手机 / 8 种 IM）卡片审批 | `cordis.patch.yml` **硬编码 5 秒前台超时**转后台作业，Router 禁用 `sleep` 与长等待，保证候选事件秒级响应 |
| **持久化与副作用** | `state.json`（单写者 `state.lock`）+ `coordination.sqlite` + `ledger/*.jsonl` + `memory/` Markdown | 单一 `orchestrator.sqlite`（`trigger` / `thread` / `ticket` / `decision` / `effect` / `outbox` / `kv`）+ 事务后置 `Effects` 队列 |

### 对自建 `dk-dsh-bot` 后端的融合设计建议
如果要在 DSH 底座上打造既具备 `DS-Bot` 多端交互能力、又具备 `Superagent / Always-On` 主动性与低打扰特性的后端，建议采取以下融合设计：

1. **采用“双 Preset 角色隔离 + 5 秒后台让路”**：借鉴 `dsh-superagent-prototype` 的 `cordis.patch.yml`，把“负责接单/路由/评估的主控 Session”与“负责干重活的执行器 Session”从工具集和超时策略上拆开，主控禁用长阻塞等待，执行器短超时自动转入 DSH `ctx.jobs`。
2. **用 `Event Inbox + 事务后置 Outbox` 替代直接内存转发**：借鉴 `waku-agent` 的 `UNIQUE(source, external_id)` 去重、3 秒同会话批合并，以及 `dsh-superagent` 的“事务提交后再执行外部副作用”队列，彻底杜绝主机重启或网络抖动导致的漏单或重复回复。
3. **建立“观察期 (`observe`) → 渐进授权 (`Mandate`) → 延迟审批 (`Deferred`)”三段安全网**：主动型规则上线默认只记录 `"would accept"`；高危工具调用参考 `OpenDots` / Anthropic 蓝图，**在服务端冻结待批参数并结束当前计算轮次**，人类确认后再以原存储参数恢复执行，不空耗长连接与内存。
4. **收窄异步入口与凭证隔离**：学习 OpenAI `Dotmail`（只给专属邮箱地址而非整个收件箱权限）与 `waku-agent` / `DS-Bot` 回环网关模式——第三方 OAuth/API 密钥留在宿主机网关边界注入，容器/子进程/模型本体不触碰明文凭证。
5. **用无向量轻量机制兜底长程上下文与记忆巩固**：参考 `DeerFlow 2.0` 的 `task_note` + SQLite FTS5 `history.sqlite`，以及 `Google always-on-memory-agent` / `DS-Bot` 的后台空闲巩固，既可低成本跑通 24/7 记忆整理，又严格把未核验外部输入隔绝在长期核心记忆之外。
