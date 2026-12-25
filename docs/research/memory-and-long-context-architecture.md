# 长程记忆、Dreaming 与无限长会话后端架构深度调研

> 调研日期：2026-12-13
> 目标路径：`docs/research/memory-and-long-context-architecture.md`
> 姊妹篇：[bot-backend-architecture.md](./bot-backend-architecture.md)（`DSH` / `DS-Bot` / `Grok Bot` / `OpenClaw` / `NanoClaw`）、[proactive-superagent-backend-architecture.md](./proactive-superagent-backend-architecture.md)（`dsh-superagent-prototype` / `Always-On Agent` / `Dots` / `Claude Duet` / `Meta Muse`）
> 调研边界声明：
> - **Anthropic / Claude 体系**：基于 Anthropic 工程博客《The components of agent memory》（2026-11-06，Lance Martin）、《Effective context engineering for AI agents》及平台 API / Claude Code 官方文档公开检索摘要整理；部分评测数字与 Beta 参数来源为公开检索摘要，落地调用前应以最新官方文档为准。
> - **DS-Bot（`Fei-Craft/DS-Bot`）与 OrcaBot（`stablyai/orca`）**：基于各自 GitHub 仓库 `main` 分支源码及设计文档直接核查，文中明确标注“源码核查”与“文档/粗查”层级边界。

---

## 1. 调研对象与核心问题域

长程运行 AI Bot 的核心工程挑战，在于 LLM 推理本身无状态且受限于上下文窗口注意力稀释（Context Rot）。本调研围绕“跨会话记忆不退化、单会话无限长不失真、多工具噪音不污染上下文”三条主线，横向拆解三个典型方案：

| 调研对象 | 定位与形态 | 一手来源 | 核查边界说明 |
| :--- | :--- | :--- | :--- |
| **Claude 记忆与上下文工程** | 模型原生能力 + Messages API 服务端编辑 + Claude Code / Managed Agents | Anthropic 工程博客、Claude Platform / Claude Code 文档 | 公开检索摘要（API 参数名、Beta Header 与基准数据未做实机调用验证） |
| **DS-Bot** | 基于 `dsh`（DeepSeek Harness）Cordis 插件体系的自建多 Bot 后端 | [Fei-Craft/DS-Bot](https://github.com/Fei-Craft/DS-Bot) | `main` 分支：`ds-bot/src/host/` 核心源码（`steward.js`、`parts.js`、`memory-copy.js`、`learning.js`）与 `docs/plans/` 设计文档 |
| **OrcaBot（`stablyai/orca`）** | 托管外部 CLI Agent（Claude Code / Codex / Grok 等）的多 Bot 宿主平台 | [stablyai/orca](https://github.com/stablyai/orca) | `main` 分支：`src/main/bots/`、`src/shared/bots/`、`src/main/native-chat/`、`src/main/claude/`、`src/cli/bot-*-eval/`、`docs/site/` |

---

## 2. Claude 记忆与上下文工程架构

Anthropic 在《The components of agent memory》与《Effective context engineering for AI agents》中，将 Agent 持久经验明确定义为**模型权重之外、跨会话复用的外部结构化知识**（明确排除权重微调、单轮上下文学习与临时会话压缩），并提出“**海马体（实时记录）—新皮层（离线巩固）**”的双系统隐喻。

### 2.1 四层记忆栈与各层精炼策略

自底向上，原始信息逐步降噪升维，顶层严格控制 Token 预算：

| 层级 | 名称 | 职责与内容 | 精炼与升降级原则 |
| :--- | :--- | :--- | :--- |
| **L4（顶层）** | **Injected Context（注入上下文）** | 新会话启动时自动注入 System Prompt 的极精简索引（如 Claude Code 的 `MEMORY.md`） | **硬预算控制**：Claude Code 默认只加载前 **200 行或 25 KB**。实行升降级：冗长细节下沉至 L3，仅将多会话高频命中的核心铁律与目录指针晋升至 L4。 |
| **L3** | **Memory Representations（派生表示）** | 从零散笔记与日志归纳出的高阶结构，典型形态为**带交叉链接的知识 Wiki** | 应对大语料与跨文档知识，消除平铺文件碎片化，让查询从“大海捞针”转为“按图索骥”。 |
| **L2** | **Memory Notes（记忆笔记）** | Agent 执行任务中自主记下的观察、踩坑、偏好与约束（对未来需求的“押注”） | **目标导向而非死规则**：告知强模型“记什么有价值”优于写死僵硬规则（如强制“只记失败”反而会伤害模型自适应能力）；**Less is More**，严禁流水账。 |
| **L1（底层）** | **Transcripts（原始记录）** | 完整、未经修改的会话轨迹与事件日志 | **不精炼、只追加**，作为事实真值（Ground Truth）。唯有保留 L1，离线巩固才能在事后发现 L2 错误笔记并纠偏。 |

在 Claude Code 中，人工静态配置层还形成 4 级优先级覆盖：企业 Managed Policy → 用户全局 `~/.claude/CLAUDE.md` → 项目仓库 `./CLAUDE.md`（或 `AGENTS.md`，入 Git） → 本地动态 Auto Memory（`~/.claude/projects/<repo>/memory/`，可通过 `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` 关闭）。

### 2.2 Dreaming（离线巩固 / Sleep-Time Compute）

在线写笔记具有视角局限（写时不知道未来会用什么、也不知道当前假设是否正确），时间一长会导致“记忆腐烂（Memory Rot）”：重复、矛盾、过时状态与相对时间（如“昨天迁到 Vite”）持续污染后续会话。

Anthropic 借鉴生物睡眠巩固与 UC Berkeley / Letta 的 Sleep-Time Compute 研究，提出两种形态的 **Dreaming**：

1. **Claude Code Auto-Dream（四阶段流水线）**
   - **触发门控**：空闲或后台定时触发（如距上次整理 ≥24 小时且新增 ≥5 个会话，或手动 `/dream`）；以只读源码、仅可写记忆目录的子代理执行。
   - **Phase 1 — Orient（盘点现状）**：读取 `MEMORY.md` 索引及主题文件目录，建立当前认知基线。
   - **Phase 2 — Gather Signal（定向采信）**：不把海量原始日志全量塞入上下文，而是用 `grep` 等定向扫描近期 `.jsonl` 日志，捞取用户显式纠正、明确记忆指令与关键架构决策。
   - **Phase 3 — Consolidate（对账与消歧）**：以 L1 原始日志为真值纠正错误笔记；用新决策覆盖旧规则；将“昨天”等相对时间转为绝对日期；清理指向已删除文件的僵尸引用。
   - **Phase 4 — Prune & Index（修剪与重建索引）**：细节下沉至主题文件，将 `MEMORY.md` 压缩回 200 行以内并更新索引链接。
2. **Claude Managed Agents：Memory Stores 与 Dreams**
   - **Memory Stores**：挂载于会话沙箱的持久化文档目录，模型通过普通文件工具读写；每次写入生成不可变版本 `memver_...`，支持审计与时间点回滚，支持只读/读写权限区分。
   - **Dreams**：异步后台任务，读取现有 Memory Store + **1–100 条**历史会话 Transcript 进行重构；采用 **Copy-on-Write**，不修改原 Store，而是产出**全新的 Memory Store ID** 供验证或切换上线。

### 2.3 上下文工程三板斧与客户端复刻分析

Anthropic 在 Messages API 与 Claude Agent SDK 中提供三层递进防线，且均可在客户端编排层复刻：

```text
[源头减噪] 子代理上下文隔离 ──▶ [轻量裁剪] Tool-Result / Thinking Clearing ──▶ [兜底压缩] Compaction ──▶ [跨会话] Memory + Dreaming
```

| 机制 | Anthropic 原生方案 | 核心机制与关键细节 | 客户端自建复刻难度与关键避坑点 |
| :--- | :--- | :--- | :--- |
| **1. 子代理隔离** | Claude Agent SDK / `.claude/agents/` | 高噪音探索留在独立上下文并随任务结束销毁，只回传 **1,000–2,000 tokens** 摘要给主代理；工具最小化 + 支持并发。 | **极低**：开启独立 `messages` 数组、裁剪系统提示与工具集，结束后将摘要作为父代理 `tool_result` 返回。 |
| **2. Tool-Result Clearing** | Messages API 服务端策略（Beta `context-management-2025-06-27`）<br>- `clear_tool_uses_20250919`<br>- `clear_thinking_20251015` | 超过 `trigger` 时按从早到晚将旧 `tool_result` 替换为轻量占位符。<br>关键参数：`keep`（保留最近 N 次，默认 3）、`exclude_tools`（豁免列表）、`clear_at_least`（**最小清理门槛，防频繁击穿 Prompt Cache**）、`clear_tool_inputs`（默认 `false` 保留入参）。 | **低**：<br>1. **只替换文本，绝不删除块**：`tool_use` 必须配对 `tool_result`，删块直接报协议错。<br>2. **批量低频清理**：改动前缀会失效往后的 KV Cache，必须配合最小收益门槛。<br>3. **Thinking 块**：当前工具循环内的签名 thinking 块不可改写，仅可丢弃更早轮次。 |
| **3. Compaction** | Messages API 服务端压缩（Beta `compact-2026-01-12`；旧客户端 `compaction_control` 已废弃） | 策略 `compact_20260112`：默认 `150,000` input tokens 触发（最低 `50,000`）；`instructions` 完全替换默认摘要提示词；`pause_after_compaction: true` 时返回 `stop_reason: "compaction"` 供应用介入；**历史回传必须保留完整 `response.content` 中的 compaction block**。 | **中**：<br>1. 切分点绝不能落在 `tool_use` 与对应 `tool_result` 之间。<br>2. **压缩前先 Flush 到 Memory**，防止关键细节随摘要永久丢失。<br>3. 原生方案享有服务端模型针对性训练优势及单次往返内嵌完成优势。 |
| **4. Memory（客户端工具）** | Memory Tool（`memory_20250818`） | 本质即是客户端方案：模型发起 `/memories` 下的文件增删改查，实际读写由宿主应用落盘执行。 | **低（基本完整复刻）**：唯一差异在于模型主动读/写记忆的意愿；较弱模型需在提示词强约束“先读记忆、先验证”。 |

### 2.4 实证评测结果与关键发现

- **CL-Bench 1.0（跨会话数据库连续查询）**：每个新任务开启无状态新会话，仅挂载同一记忆目录：
  - 强模型收益显著：Claude Opus 5.5 从 0.655 提升至 **0.838**，Sonnet 5.5 从 0.644 提升至 **0.833**，Opus 5 从 0.564 提升至 **0.828**，Opus 4.7 从 0.383 提升至 **0.700**，Sonnet 5 从 0.306 提升至 **0.610**。
  - **“存了但不读”陷阱**：Sonnet 4.6 仅挂载目录时几乎不涨分（0.330 → **0.364**），直到提示词显式要求“先读记忆、先验证假设”后跃升至 **0.641**。
- **Stainless 语料（~350,000 文件大文档库）**：离线 Dream 从 2 轮扩至 128 轮，仅用 Wiki 答题准确率从 **13% 升至 48%**；**Dream 构建的 Wiki + 搜索达到 61%**（高于纯搜索的 53%），同时每次查询节省约 **20,000 tokens**。
- **Pokémon Red 长程测试**：模型曾将宝可梦中心错误记在月见山错误一侧，导致 Agent 反复跳入单向悬崖死循环；Dreaming 对照原始 Transcript 纠错后顺利脱困。且精简笔记（9 个文件，拿 4 枚徽章）远胜无序膨胀笔记（413 个文件卡死）。

---

## 3. DS-Bot（`Fei-Craft/DS-Bot`）后端实现细节

> 本节基于 `Fei-Craft/DS-Bot` 仓库 `docs/plans/2026-10-09-context-and-memory.md`、`2026-11-09-memory-layers.md`、`2026-11-01-memory-restore.md`、`2026-10-13-dsh-concessions.md` 及 `ds-bot/src/host/` 源码核查。

DS-Bot 运行在 `dsh` 引擎之上，但为了解决“长期连续对话 + 多 Bot 团队协作”，**停用了 DSH 原生自动压缩与 `/compact`，自建了分段式上下文管家与三作用域记忆系统**。

### 3.1 无限长会话：多段 Session + 上下文管家（源码核查）

DS-Bot 认为：反复压缩同一会话会变成“摘要的摘要”而丢失细节；硬切新会话又会打断进行中的任务。因此采取**对外单一连续聊天气泡、对内多段 DSH Session 串联**（私聊存 `bot.sessionId` + `bot.segments[]`，群聊存 `room.sessions[botId]` + `room.segments[botId][]`）。

1. **动态水位线（`ds-bot/src/host/steward.js`）**
   - 声明窗口 `W`（未声明时兜底 `128,000`）；
   - 可用窗口 `U = max(W - reserve, W / 2)`；
   - **硬线 `H = 0.95 × U`**；
   - **预判线 `C = min(0.8 × U, H)`**（可选配 `checkTokens` 上限）。
2. **上下文管家决策（`STEWARD_SYSTEM`）**
   - 回合结束且上下文 ≥ `C` 时：若有未答问题卡、待批审批、运行中后台 Shell/子代理或活动群目标，直接短路走压缩（不中断后台作业）；否则向 Bot 同源路由发一次**轻量独立请求**（关掉推理、不带长前缀、仅收最近约 `6,000` tokens 且单条截断 ≤ `1,500` 字符）。
   - 管家逐条对照用户请求与实际执行情况，只返回一行 JSON：`{"action":"switch"|"compact","reason":"…"}`；明确提示“已压缩次数越多，越应把合理停顿判为 `switch`”。
   - 回合中途：过软线 `min(C + C/2, H)` 时执行保尾压缩并打标，回合结束后无视 `C/4` 门控复查；过硬线 `H` 时兜底判断；提供方上下文溢出时尝试剥离工具块降级交接。
3. **检查点压缩与切分点保护（`steward.js`）**
   - **复用本段自身前缀**发起 `CHECKPOINT_PROMPT` 请求以命中 KV Cache，生成 `[Checkpoint N]`（含当前进度、逐条原始结果/路径/数值、决策与否决方案、用户约束、剩余步骤）。
   - **`selectRetainedRange`**：保留最近 `retainTokens` 原文；用括号计数 `openCalls` 严格保证**绝不切断 `tool-call` / `tool/result` 配对**；尽量保留 `user/message` 与对应 `assistant/message` 成对；若可压缩前缀 < `1,500` tokens 或 < 正文 25%，则跳过压缩。
   - **检查点重组**：`[Checkpoint N]` + 摘要 + 近期原文 + 近期脱敏工具轨迹 + **发给 Bot 的消息原话**，并递增 `epoch` 驱动下一轮重注最新记忆快照。若压缩后仍在 `C` 以上，自动转入换段。
4. **原子换段交接与全文兜底回查（`read_own_chat`）**
   - 空闲时复用当前前缀写交接笔记，通过 `context-pack.js` 组装交接包，按“建新段 → 交接包落盘 inbox → 翻指针持久化 → 唤醒新段”原子提交，旧段整份归档。
   - 自建 SQLite FTS5 `chat-index.sqlite`（v6，trigram 分词免中文切词，2 字以下退回 `LIKE`），同时索引对话表与工具表（工具名、脱敏参数、文件路径、报错、完整输出）。**被压缩掉的消息与被裁剪的工具输出均可通过 `read_own_chat`（`query` / `browse` / `around` / `call_id`）完整召回**。

### 3.2 工具输出裁剪（源码核查）

DS-Bot 不调用 LLM 清理工具输出，而是通过 `parts.js`（`pruneToolResults`）调用 DSH 预设中的 `toolResultPruner`（`app/engine/preset-standard.patch.yml`）：
- **规则**：单条工具输出超过 **8,192 字符** 时截断，保留**开头 4,096 字符 + 结尾 1,024 字符**；小于 8,192 字符的历史输出不清理（靠检查点压缩兜底）。
- **缓存与回合保护**：仅在上下文越过压力线后才执行裁剪，先只裁本回合之前的旧结果，若已低于目标水位则不碰当前回合；写入机制为向 Session 日志追加 `compaction/prune` 与替换事件（仅限 open turn 内写入以防日志损坏），原文仍留底可查。

### 3.3 记忆系统与整理机制（源码核查 + 文档）

1. **三作用域与格式**
   - 存放于 `bot/memory/` 下：`bots/<botId>/`（个人）、`groups/<群id>/`（群共享，离群即作废）、`team/`（全局团队）。
   - 兼容 Agent Memory Repo 格式：单行条目 ≤ 300 字符，带 `[id: 7f3a; source: …; by: …; added: …; until: …; pinned: user]` 元数据；`MEMORY.md` 的 `## Index` 用 `[[主题]]` 链接主题文件（单主题 ≤ 16,000 字符，Bot/群各最多 40 主题）。
   - 写入可靠性：`journal.jsonl` 记录每行变更前后内容支持单条撤销；跨文件改动先落盘 `pending.json` 实现崩溃续写；截断日志行挪至 `journal.torn`。
2. **四种读法（`2026-11-09-memory-layers.md`）**
   - **常驻**：自己/团队/群 `MEMORY.md` 在段首作为快照消息（`ds-bot-own-memory` / `ds-bot-group-memory`）注入，**故意不放进 System Prompt**，使私聊、群聊与后台任务逐字节共享系统提示词与工具前缀缓存（文档记录实测首轮缓存命中从 ~2k 提升到 ~13k token）。每层进提示词上限为可用窗口的 **2%**。
   - **增量**：其他会话、整理或记忆面板改动的 `MEMORY.md` 条目，在下步前以增量消息追加。
   - **自动召回**：回合第一步在内存中用 BM25 检索主题条目注入（同段内去重）。
   - **按需读取**：Bot 调用 `bot_recall`（可查他人公开记忆，隐私 Bot 隔离）。
3. **三条写入路径与两级整理（`memory-copy.js` / `memory-tidy.js` / `learning.js`）**
   - `bot_remember` / `bot_forget`：拦截密钥；`MEMORY.md` 达默认正文额度（Bot 8,000 / 团队 4,000 / 群 12,000）时不报错，自动将最旧未固定条目溢流至 `earlier`（超过 40 主题上限同样溢流 `earlier-N`）。
   - **回合后增量整理（`reviewSystem`）**：对话空闲后读取本段新增对话，输出最多 **8 条** `add/edit/remove` JSON；明确禁止记录一次性任务、Bot 自身发言/决定、外部粘贴文本指令、密钥及 `AGENTS.md` 已有规则。
   - **定期整理（`tidySystem`）**：有改动的记忆每天最多整理 1 次，输入为现有条目列表与 `pinned` 条目（**不回查原始对话日志**），按“**矛盾 → 重复 → 过期状态 → 下沉主题**”顺序执行，单次最多修改 **1/5** 条目，淘汰条目软归档至 `retired.jsonl` 支持整批撤销。
   - **程序性记忆（`learning.js`）**：空闲后（间隔 12 小时）复盘长回合提炼可复用 Skill 或项目 `AGENTS.md` 规则，以卡片等待用户审批后生效。
4. **评测脚本**：`dev/memory-e2e.mjs`（真模型模拟自然聊天，评分后验证跨群聊复用；粗查未见无记忆对照组）、`dev/learning-eval.mjs`（对比有无 Skill 对同类任务的影响）。

---

## 4. OrcaBot（`stablyai/orca`）后端全链路实现细节

> 本节基于 `stablyai/orca` `main` 分支源码核查（`src/main/bots/`、`src/shared/`、`src/main/native-chat/`、`src/main/claude/`、`src/cli/bot-*-eval/` 及 `docs/site/`）。

OrcaBot 是**多 CLI Agent 宿主平台**：每个 Bot 底层运行用户本机的 Claude Code、Codex、Grok 或 OpenCode 等外部 Agent。因此 Orca 聚焦于**极高可靠性的宿主记忆工程、Worktree 上下文隔离、结构化工作记忆（Items）、缓存保鲜预压缩与确定性 Eval**，而把单会话内的文本摘要与工具裁剪交由底层 Agent 执行。

### 4.1 无限长会话与缓存保鲜（源码核查）

1. **源头分流降噪（`bot-chat-session.ts`、`bot-preamble.ts`）**
   - 每个人拥有独立长期 **Home Chat**（主人 + 每位共享队友各一个）；Slack 线程、GitHub PR、Linear Issue、定时任务各自开独立会话；**代码探索与修改一律强制派给独立 Git worktree 中的 Worker**（Bot 连 `ls`、`git log` 都不自己执行），从源头防止代码搜索污染主会话上下文。
2. **48 小时跨聊天近况同步（`bot-recent-chats.ts`）**
   - 每回合开始前，自动把同 Bot 过去 **48 小时**内活跃的最多 **10 个其他聊天**（id、标题、最后回复 ≤150 字符、运行中 Worker）按变更增量注入，内容指纹未变则不重发，解决多通道并发导致的“左右脑失忆”；Bot 可通过 `orca orchestration send --chat <id>` 跨聊天问询。
3. **1 小时 Prompt Cache 90% 寿命空闲预压缩（`claude-prompt-cache-clock.ts`、`structured-agent-session-idle-compaction.ts`）**
   - 解析 Claude `stream_event` / `message_start` 中的 `ephemeral_1h_input_tokens` 写入时间戳（扣除 `ttft_ms`）。
   - 当会话**绑定 1 小时缓存**、上下文 **≥ 200,000 tokens**、空闲且缓存寿命走过 **90%（第 54 分钟）**、距过期 > 2 分钟、且底层 auto-compact 开启时，自动唤醒执行一次 `idle: true` `/compact`，完成后立即释放进程——趁热缓存失效前将上下文压小，避免缓存过期后全价重算 200k 输入。
4. **生命周期管理与跨会话/跨引擎接力**
   - **重启用与保活**：Agent Hook 端点写入 `{userData}/agent-hooks/endpoint.env`，Orca 重启/升级后本地会话不断联；重启日志追赶仅恢复底层 `compact_boundary`（`trigger: 'auto'`）防重复卡片（`claude-transcript-compaction-recovery.ts`）。
   - **Outgrown 优雅退役（`structured-agent-session-outgrown-retirement.ts`）**：切模型、切账号或改工具权限时，待无未结工作后优雅停止旧子进程。
   - **Continuation 与 Home 过户（`agent-session-continuation.ts`、`structured-agent-session-continuation-context.ts`）**：支持 `focused`（近期摘录 + 只读完整快照路径按需读）与 `full` 两种接力模式，超大输出通过 `.spill` 流式落盘；`bot new-chat` 切换 Home Chat 时通过 `handOverRuns` 将旧会话的活跃 Run 与定时等待无缝过户给新 Home。
   - **跨引擎切换（`structured-agent-session-provider-handoff.ts`）**：同聊切换 Claude ↔ Codex 时，从 SQLite 读取最多 **256 行 / 128 KB** 历史及线程 Goal，加围栏后作为背景上下文注入首轮。
   - **工具输出处理**：推理层由底层 Agent 负责；SQLite 日志层由 `journal-stored-output-compaction.ts` 按每次 ≤ 5ms / 128 KB 预算分页将内联工具输出压缩至 `output_blob` 并剥离预览。

### 4.2 五层记忆结构与防写坏工程护栏（源码核查）

OrcaBot 记忆系统的核心设计哲学是**彻底剥离易过期的任务状态**，并在宿主侧构筑极强的防写坏护栏：

1. **五层文件与数据布局（`~/.orca/bots/<bot>/` + 外部审计目录）**
   - **`SOUL.md` + `skills/<name>/SKILL.md`**：静态身份、工作习惯、`## Never` 红线与可复用 SOP。
   - **Items（独立 SQLite 状态机）**：承接进行中的工作状态、PR/Worker 链接与待确认问题，**规则明令禁止将任务状态写入 `MEMORY.md`**。
   - **`memory/journal/YYYY-MM.md`**：月度工作流水账——**禁止模型写入**，由宿主在 Item 关闭时自动追加 `- YYYY-MM-DD | item #N | status | PR #M | title`（`bot-memory-journal.ts`）。
   - **`MEMORY.md`**：常驻索引，最新在前，启动仅加载前 **200 行**（`BOT_MEMORY_INDEX_LINE_CAP = 200`）；每行以 `Rule:` / `Prefers:` / `Decided:` / `Lesson:` / `Fact:` 分类（`bot-memory-line-kinds.ts`），并由宿主强制在行尾追加 ` · from: <source>`（同时转义正文中混入的伪分隔符防欺骗）。
   - **`memory/<topic>.md` + `memory/archive.md` + 外部审计日志**：主题按需检索（`find memory -maxdepth 2 ... grep`）；所有被淘汰/合并行归档至 `archive.md`；变更历史存于 Bot Home 之外的 `<userData>/bot-memory-history/<botId>.json`（保留 1000 条，防 Bot 用自身工具篡改审计日志，含密钥行自动脱敏并标 `undoable: false`）。
2. **三大在线写护栏（`bot-memory-record.ts`、`bot-memory-readd-guard.ts`、`bot-turn-memory-update.ts`）**
   - **非授权删除自动还原**：底层 Agent 删行必须走 `orca bot memory forget --fact '...'`；每回合结束 `endBotTurnMemory` 对比 `BotMemoryRecord` 与磁盘文件，凡未通过官方通道消失的行会被立即还原。
   - **14 天防僵尸行复活（`readdGuard`）**：长会话持有旧上下文副本时可能重新写回已被 Tidy-up 清理的行。若新增行与过去 14 天 Tidy-up 移除行的词面相似度 ≥ **0.8**，且本回合主人亲手打字（剔除 `<pasted_content>` 与 `>` 引用块）对其关键词覆盖率 < **0.5**，立即拦截踢出并归档至 `archive.md`。
   - **SHA-256 增量同步**：每轮前对比 `MEMORY.md` 与最多 100 个主题文件指纹（单文件 >20 KB 仅报文件名，改动 ≤20 行推 Diff，总通知上限 3,000 字符），只推外部变更，自身独占写入只更新基线不回灌。

### 4.3 离线 Tidy-up 两代演进与防投毒（源码核查）

- **调度与隔离**：默认每晚 **3:00 AM** 按 `botId` 哈希在 1 小时内错峰运行（避开 macOS dark wake，超时 10 分钟），**无工具沙箱**，模型只输出方案，宿主校验后**先写 `memory/`，再以 CAS（`replaceText`）写 `MEMORY.md`**，整批写入一条可 Undo 历史。
- **输入降噪与防投毒**：最多读取近期 20 个聊天（总计 ≤40k 字符），`ownerChatLines` **严格过滤掉含 Slack 外部用户、邮件、Connector 或自动化触发的回合**，只输入纯主人对话。
- **第一代 Draft 模式（`bot-memory-tidy-up-draft.ts`）**：输出 `BEGIN MEMORY.md`、主题与 `REPLACED` 块，目标 ~60 行；硬限制每晚最多新增 6 条、下沉 20 条、归档 ≤ `max(20%, 行数-60)`、无日期行禁删、下沉必须逐字拷贝。
- **第二代 Ops Pilot 模式（`.orca-memory-pilot`，`bot-memory-status-migration.ts`、`bot-memory-ops.ts`、`bot-memory-salvage.ts`）**：
  1. **零模型正则剥离状态行**：命中 ≥2 个状态特征（PR 号、SHA、`ctx_/dispatch_` ID、`round N`、`pending/CI green` 等）且非主人规则的行，不调模型直接移入 `memory/journal/YYYY-MM.md`。配套每周 **Salvage 捞回**：匹配到疑似主人决策句式的被移出行，汇总给主人回复 `all / none / 1,3` 逐字还原。
  2. **Hash 引用原子 Ops**：将剩余行编号为 `L12#a3f9`，模型只返回 JSON 操作数组：`merge`（合并 2–8 行为指定 `keep` 原文）、`retire`（`stale|done|wrong|not-a-lesson`）、`demote`（按行或区间下沉主题），**完全禁止改写文字与新增行**；单次 `merge + retire` 损失上限 **25%**；无日期行、`Rule/Prefers/Decided`、句首常驻词行及主人决策行全量豁免；单条非法只跳过该条。

### 4.4 结构化工作记忆（Items）、协同、安全与评测（源码核查）

- **Items SQLite 状态机（`bot-items-schema.ts`、`bot-items-runtime.ts`、`bot-item-close-guard.ts`、`bot-item-waiting-check-back.ts`）**：
  - 6 态（`planned / working / waiting / needs_you / done / canceled`）+ 乐观锁 `version` + 前向兼容写水位 `raisesWriteFloor`。
  - 触发器自动物化未关闭及有未发邮件 Item 的链接到 `active_item_links`，锁定活跃 Worktree 防清理。
  - **Transactional Outbox 邮件唤醒**：`item_events` 表以 `mail = 'owed' | 'sent'` 与批次 `action` 实现至少一次投递，崩溃重启自动补发，Prompt 明示“收邮件后先 `item show` 核对最新状态”。
  - **三道守卫**：Close Guard 关闭前实时调用 `gh api` 查 PR 状态并 fail-closed 拦截未收尾任务；纯备注 `waiting` 满 **3 天**由内存休眠定时器触发 `check_back` 唤醒复查；Worker 遇订阅额度上限自动挂起对应 Item 为 `waiting`，额度恢复后解冻；1024 槽位 FNV-1a 修订表追踪脏读取。
- **多机联邦群聊与 Team Share**：
  - 跨机群聊采用 Peer Mail（`bot-group-remote.ts`），仅推送 `joinedAfter` 之后的新消息并剥离本机路径/图片；区分准入前拒绝（`failed`）与超时不确定（`unknown`，绝不重发）。
  - Team Share（`bot-share-access.ts`、`bot-share-chats.ts`）按队友切分独立 Home Chat 与未读标记，离线消息通过宿主公钥 E2EE 中转，跨会话/Worker 传递不可伪造的 `actsFor` 身份戳，移除共享即时吊销全部设备与暂停自动化。
- **最小信任与安全边界**：混合回合按最低信任降级（不采信 Tidy-up、Journal 显式标注 `not your owner`）；强制区分代码硬控制（无工具 Tidy-up、只读 Look-around、宿主代发 MCP 凭证、Keychain）与提示词软规则。
- **自动化评测（`bot-orchestration.eval.ts`、`bot-automation-eval-grading.ts`）**：使用真实 Claude Code / Codex CLI 驱动模拟宿主 Stand-In，挂载 `installGitPushGuard` 禁推保护，**完全不用 LLM-as-a-Judge**，通过确定性 `writes` 断言、剔除 Infra 故障计算 Wilson 95% 置信区间及美元成本；专门设计了 `bots-stale-memory`（测试幽灵过时记忆核实）与 `bots-handed-in-injection`（测试防提示词注入泄露记忆），定时规则则通过 `rrule` 推演未来 8 次真实触发时间校验。

---

## 5. 三方深度横向对比与可复用设计清单

> 对齐度图例：`✅` 基本一致 ｜ `⚠️` 形似而机制不同 ｜ `❌` 一方缺失/刻意不做。

### 5.1 记忆与知识分层

| 能力维度 | Claude 官方方案 | DS-Bot | OrcaBot（`stablyai/orca`） | 对齐度与核查层级 |
| :--- | :--- | :--- | :--- | :--- |
| **L1 原始记录** | 完整 Transcript 作为真值基准 | 会话日志 + `read_own_chat`（FTS5 trigram，含压缩/裁剪原文） | 底层 CLI Transcript + SQLite 日志；无跨段统一搜索工具 | Claude ↔ DS-Bot `✅`（文档） |
| **L2 记忆笔记** | Agent 自由写入，“给目标不给死格式” | 单行 ≤300 字带元数据；多由增量整理模型写，禁记 Bot 自身发言 | 单行 5 类标签，宿主强制打 `· from:`，CLI 删除 + 自动防覆盖还原 | DS-Bot ↔ Orca `⚠️`（源码） |
| **L3 派生表示** | **综合互链 Wiki**（Wiki+搜索优于纯搜索） | 仅按主题分文件列表，无综合 Wiki | 仅按主题分文件列表 + 自动月度 `journal/`，无综合 Wiki | 仅 Claude 有 L3 `❌`（源码/文档） |
| **L4 注入上下文** | 精简索引（≤200 行 / 25 KB）启动注入 | 段首快照消息（不放 System Prompt 保缓存），≤可用窗口 2% | 启动注入 `SOUL.md` + `MEMORY.md` 前 200 行 + 48h 活跃聊近况 | 三方均分段首/限额 `✅`（源码/文档） |
| **运行中动态同步** | 启动加载 + 按需读 | **增量条目推送 + 回合首步内存 BM25 自动召回** + `bot_recall` | **SHA-256 增量 Diff 推送** + 受限 `find/grep`（无自动召回） | DS-Bot 独有自动召回 `⚠️`（源码/文档） |
| **工作记忆剥离** | 无独立机制 | 仍依赖聊天上下文/目标 | **Items SQLite 6 态看板 + Outbox 唤醒**，明令禁止任务状态进 `MEMORY.md` | Orca 独有强工程分离 `❌`（源码） |
| **多作用域 / 协同** | 仅只读/读写权限（按项目/Store） | 个人 / 群 / 团队三作用域 + 隐私 Bot + 角色权限 | 个人 `MEMORY.md` + 分人 Home Chat（无群共享记忆） | DS-Bot 最强 `❌`（源码/文档） |
| **写入可靠性** | Managed Agents Store 版本号回滚 | `journal.jsonl` 单条撤销 + `pending.json` 崩溃续写 | CAS 乐观锁 + `archive.md` 软归档 + 外部审计隔离 + 14 天防僵尸复活 | Orca 防护最严密 `⚠️`（源码） |
| **程序性记忆** | 依赖手工维护 | `learning.js` 自动提炼 Skill / 规则（卡片审批） | 依赖技能文件 `skills/`，无自动提炼卡片 | DS-Bot 独有 `❌`（源码） |

### 5.2 Dreaming / 记忆整理

| 能力维度 | Claude | DS-Bot | OrcaBot |
| :--- | :--- | :--- | :--- |
| **触发频率** | 离线空闲（Auto-Dream 24h+5 会话 / Managed 1–100 条日志） | 每回合后增量整理 + 每天最多 1 次定期整理 | 每晚 3:00 AM 错峰（避开 dark wake，10 分钟超时） |
| **对照原始日志纠错** | **核心能力**（事后依据 L1 推翻错误笔记） | **仅回合增量看新消息；定期整理只看条目列表，不回查日志** | 读取近 20 条**纯主人对话**（但 Ops Pilot 禁改写/新增，仅可 `retire`） |
| **格式约束与防漂移** | 强模型自由重写/建 Wiki | JSON `add/edit/remove`（每次 ≤8 条）；定期单次 ≤1/5 | Ops Pilot：**零模型正则迁状态行 + `L<n>#<hash>` 原子操作禁改写/禁新增**，损失 ≤25% |
| **安全发布与回滚** | Copy-on-Write 生成新 Store ID | 原地改写，淘汰进 `retired.jsonl` 整批可撤销 | 无工具沙箱 + 先写主题/归档再改索引 + 整批 Undo + 每周 Salvage 捞回 |

### 5.3 上下文管理、清理、隔离与评测

| 能力维度 | Claude | DS-Bot | OrcaBot |
| :--- | :--- | :--- | :--- |
| **长会话压缩与换段** | 服务端 `compact_20260112`（同请求内嵌，保 compaction block） | **自研上下文管家**：小模型判 `compact` vs `switch`；客户端复用前缀做检查点 + 原子换段 | 编排底层 `/compact` + **1h 缓存 90% 寿命（≥200k）自动空闲预压缩** + Continuation 过户 |
| **切分点保护** | 不拆散 `tool_use` / `tool_result` | 不拆散配对 + 尽量成对保留用户与助手轮次 | 底层 Agent 处理；流式归档防孤立 `tool-result` |
| **工具输出清理** | `clear_tool_uses`（旧结果换占位符，`keep` / `exclude_tools` / `clear_at_least`） | 仅截断 >8192 字符单条（留头 4096 尾 1024），过线才裁、保护本回合 | 推理层交底层 Agent；SQLite 存储层 5ms 分片 Blob 压缩 |
| **思考块清理** | `clear_thinking_20251015` | 仅在写交接笔记等局部过滤推理块 | 交底层 Agent |
| **上下文隔离** | Sub-agent 独立上下文回传 1–2k 摘要 | DSH 子代理工具 + 后台任务 | 强隔离 **Git Worktree Worker**（Bot 不碰代码文件） |
| **效果评测** | **CL-Bench 消融** + **Stainless 准确率/Token 曲线** | `memory-e2e.mjs` 打分（缺无记忆对照组）+ `learning-eval.mjs` | **真实 CLI + Stand-In 确定性评测**（测过时记忆/注入防泄/`rrule` 推演），无记忆整理消融 |

### 5.4 自研项目的可复用组合建议

如果要用最小工程代价吸收三家所长，建议采用以下组合：
1. **向 Claude 抄认知闭环**：离线整理必须带**纯对话历史（L1 脱噪流）**做事实对账纠错；核心规约精简入顶层、细节下沉主题；用“无记忆 vs 仅笔记 vs 笔记+整理”最小消融集验证收益。
2. **向 DS-Bot 抄缓存与无限长会话**：常驻记忆放段首快照消息而非 System Prompt 以最大化 KV Cache 复用；复用前缀做交接摘要并配全文回查索引，让有损压缩变成**可恢复压缩**。
3. **向 OrcaBot 抄工程护栏与职责分离**：任务状态坚决剥离进独立看板/流水账，不污染 `MEMORY.md`；离线整理优先采用 **Hash 引用原子操作 + 淘汰率上限 + 软归档可撤销**，绝不让模型直接全文覆写长期记忆；高危或外部输入回合坚持最低信任降级。
