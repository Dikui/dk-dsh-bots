# `dk-dsh-bots` DSH Bot 插件定稿设计方案

> 日期：2026-12-13
> 状态：设计已定稿（Q1–Q12 全部收敛，待按阶段 0 探针开工）
> 领域词汇表：[GLOSSARY.md](../../GLOSSARY.md) ｜ 架构决策记录：[docs/adr/](../adr/)
> 参考调研：[memory-and-long-context-architecture.md](../research/memory-and-long-context-architecture.md)、[bot-backend-architecture.md](../research/bot-backend-architecture.md)、[proactive-superagent-backend-architecture.md](../research/proactive-superagent-backend-architecture.md)

---

## 1. 背景与本机已核实基线

### 1.1 目标定位
基于 DeepSeek Harness（`dsh`）构建一个**轻量但能力完整的单人多 Bot 长驻插件**，融合 Claude 认知记忆闭环、DS-Bot 在线缓存与长会话管家工程、OrcaBot 共享工作看板及护栏设计，刻意砍掉多人共享权限、多 Bot 群聊中继、IM 适配集群（本阶段暂缓）与外部向量库等重型复杂度。

### 1.2 本机实测基线
- **本机 `dsh` 版本**：`0.3.0-rc.1`（`/opt/homebrew/bin/dsh` → `/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh`）。插件直接面向该版本开发，不维护针对 `0.2.x` 的双模降级层。
- **内置 Node 与 SQLite FTS5**：已实机验证 DSH 运行时内置 **Node `v24.22.3`**（`primary-runtime/dependencies/node/bin/node`），自带 `node:sqlite`（`DatabaseSync`）及 FTS5 `trigram` 中文子串检索开箱可用，零外部原生数据库依赖。
- **DSH 前端扩展接缝**：结合 `deepseek-ai/deepseek-harness` 公开架构，客户端基于 Cordis 与模块化插槽（`@deepseek-ai/dsh-client-ui-slots`、`@deepseek-ai/dsh-client-ui-sidebar`、`@deepseek-ai/dsh-client-ui-sidebar-right`），无需强改原生聊天 DOM（具体 API 细节由阶段 0 探针实测锁实）。

---

## 2. 完整设计决策总览（Q1–Q12）

| 编号 | 议题 | 最终决策 | 核心约束与架构影响 |
| :--- | :--- | :--- | :--- |
| **Q1** | **集成方式与 Bot 数量** | DSH 插件，支持多个 Bot | 按 `<botId>` 隔离目录、人设、记忆与会话；静态全局提示词跨 Bot 共享前缀以保 KV Cache。 |
| **Q2** | **交互入口与界面形态** | 在 DSH 中交互并重设计 UI | 日常在 DSH 桌面/Web 中使用；IM 入口推迟至后续版本（见 Q10）。 |
| **Q3** | **范围与反目标** | 仅单人使用，不做多人共享/群聊/IM/向量库 | **砍掉**：多人团队权限、分队友 Home、群聊房间、外部向量库。<br>**保留**：持久记忆与 Auto-Dream、无限长会话与回查、双向任务看板、只读巡检、单向派活。 |
| **Q4** | **可检验成功标准** | 三条硬验收基线 | 1. 连续使用一周经历多次换段，稳定遵守偏好且任务状态零污染长期记忆；<br>2. 压缩或换段后询问早期决策细节（如“两天前为什么否决方案 B”），可通过回查给出准确原文依据；<br>3. 主人手写并固定的核心规则经 100 次自动整理零误删、零篡改。 |
| **Q5** | **多 Bot 协作关系** | **B — 单向结构化派活，不做群聊** | 使用 `delegate_work` 工具 + 有向环检测 + 单次结算，严禁正文 `@名字` 路由；派活同步上看板。 |
| **Q6** | **UI 重设计边界** | **左侧导航栏新增 `Bots` 区域 + 原生聊天流 + 工作台/右侧栏** | 走官方 `ui-sidebar` / `ui-sidebar-right` / `ctx.slots`；点 Bot 进原生聊天流，右侧/工作台承接看板、记忆与巡检卡。 |
| **Q7** | **无限长会话与回查** | **B — DS-Bot 完整自研上下文管家 + FTS5 全文回查 + 任务过户** | 停用 DSH 原生自动压缩；动态水位线 + 轻量 `compact`/`switch` 决策 + 复用前缀检查点 + 原子换段过户后台作业 + `trigram` 全文回查。 |
| **Q8** | **长期记忆与整理** | **A — Claude + DS-Bot 完整分层融合** | 专用工具 + 每轮空闲轻量提炼 + 每日/空闲 Auto-Dream（纯主人 L1 对账纠偏 + L3 互链 Wiki + L4 段首快照 + 硬锁固定规则 + CoW 回滚 + 14 天防复活 + 染色隔离）。 |
| **Q9** | **看板与主动巡检** | **A — 双向交互任务看板 + 只读定时巡检** | 6 态看板 + 乐观锁；Bot 可见可写，结单宿主自动写月度流水账；人批复/指派通过 Outbox 精准唤醒；巡检配零模型前置脚本 + `observe` 模式 + 冻存参数 `needs_you` 建议卡。 |
| **Q10** | **外部连接器与 IM** | **本阶段暂不做** | 暂不写 8 种 IM 适配器或远端中继；宿主消息与看板事件接口保持与客户端视图解耦，预留未来平滑扩展位。 |
| **Q11** | **存储与检索选型** | **（由 Q7+Q8+Q9 推导确定）Markdown + 内置 `node:sqlite`** | 人设、核心记忆、主题 Wiki、流水账与软归档存 Markdown；看板、Outbox、派活与 FTS5 `trigram` 索引存 `node:sqlite` + `state.lock`。 |
| **Q12** | **分阶段交付节奏** | **C — 先跑阶段 0 DSH 探针，再按 4 阶段渐进交付** | 1–2 天探针验清官方侧边栏插槽与停用原生压缩钩子后，按“骨架→记忆与长会话→看板与巡检→单向派活”顺序交付。 |

---

## 3. 总体架构图

```text
+-----------------------------------------------------------------------------------+
|                                DSH Client UI                                      |
|  [左侧边栏 Slots: Bots 分区]     [DSH 原生聊天流]     [工作台 / 右侧栏面板]        |
|   - Bot 列表 / 状态 / 未读        - 复用消息与工具卡片   - 双向看板 (6 态卡片)     |
|   - 新建 / 切换 Bot               - 活跃看板摘要注入     - 核心记忆编辑 / 批回滚    |
|                                                         - 主题 Wiki / 巡检建议卡   |
+---------------------------------------+-------------------------------------------+
                                        | Typert @Remote / Stream / Session Scope
+---------------------------------------v-------------------------------------------+
|                         dk-dsh-bots Cordis Host Plugin                            |
|                                                                                   |
|  +-----------------------+  +-----------------------+  +-----------------------+  |
|  |   Context Steward     |  |  Layered Memory Hub   |  |  Board & Patrol Hub   |  |
|  | - 水位监控 C/H        |  | - memory_* 工具收口   |  | - 6态看板 + 乐观锁    |  |
|  | - compact / switch    |  | - 段首快照 + BM25     |  | - Outbox 精准唤醒     |  |
|  | - 复用前缀检查点      |  | - 每轮空闲轻量提炼    |  | - 结单自动写流水账    |  |
|  | - 原子换段 + 任务过户 |  | - 4步 Auto-Dream      |  | - 零模型前置巡检过滤  |  |
|  | - FTS5 read_own_chat  |  | - 规则硬锁/防复活/CoW |  | - 冻存原参数审批卡    |  |
|  +-----------+-----------+  +-----------+-----------+  +-----------+-----------+  |
|              |                          |                          |              |
|              +--------------------------+--------------------------+              |
|                                         |                                         |
|                            +------------v------------+                            |
|                            |  One-Way Delegation     |                            |
|                            |  delegate_work + 环路检 |                            |
|                            +------------+------------+                            |
+-----------------------------------------+-----------------------------------------+
                                          | state.lock 单写者护栏
+-----------------------------------------v-----------------------------------------+
|                    Storage ($DSH_HOME/dk-bots* & SQLite)                          |
|  Markdown (人设/MEMORY.md/topics/*.md/journal/archive)                            |
|  node:sqlite (WAL: chat-index FTS5 trigram / board_items / outbox / delegations)  |
|  外部隔离审计目录 ($DSH_HOME/dk-bots-audit/<botId>/history.jsonl，Bot 不可写)     |
+-----------------------------------------------------------------------------------+
```

---

## 4. 核心子系统设计

### 4.1 明确“复用 DSH”与“坚决不做”清单

| 策略 | 模块 / 能力 | 说明 |
| :--- | :--- | :--- |
| **直接复用 DSH** | 聊天消息流与工具卡片 | 100% 复用原生会话渲染，不强覆写气泡与输入框 DOM。 |
| **直接复用 DSH** | 客户端扩展与侧边栏插槽 | 通过 `@deepseek-ai/dsh-client-ui-sidebar`、`ui-sidebar-right` 与 `ctx.slots` 挂载 `Bots` 分区与工作台面板。 |
| **直接复用 DSH** | 原生 Cordis 服务与内置工具 | 复用 `llm`、`tools`、`sessions`、`sessionController`、`tool-subagent-control`（单 Bot 内并行重活）、`tool-schedule`（巡检定时底座）、`skill-filesystem`。 |
| **插件自研核心** | 上下文管家、分层记忆、看板与派活 | 按 Q5–Q9 定稿实现完整上下文管家、FTS5 回查、Claude+DS-Bot 分层记忆、双向看板与单向派活。 |
| **坚决不做** | 多人共享、群聊、向量库、IM 适配（本阶段） | 无权限矩阵、无群聊中继、无外部向量库依赖、本阶段不接 IM 与第三方 OAuth 网关。 |

### 4.2 界面插槽与工作台边界（Q6）
- **左侧栏 `Bots` 分区**：展示全部 Bot 头像、名称、运行态与待确认角标；支持新建/编辑 Bot 与一键切换当前对话 Bot。
- **原生聊天区**：点击某 Bot 后进入其当前连续会话段，消息流、工具卡片与流式输出完全走 DSH 原生能力。
- **右侧栏 / 独立工作台面板**：集中承接四类高密度管理视图——**共享任务看板**（状态分栏、新建指派、审批/驳回按钮）、**巡检建议卡片**、**核心记忆与固定规则查看/编辑/整批撤销**、**主题 Wiki 互链浏览**。

### 4.3 自研上下文管家与 FTS5 全文回查（Q7）
1. **接管原生压缩与动态水位线**：在插件装配期停用 DSH 原生自动压缩，按模型可用窗口 `U = max(W - reserve, W / 2)` 计算预判线 `C = 0.8U` 与硬线 `H = 0.95U`；工具输出裁剪仅在超压后对旧回合生效（单条 `> 8192` 字符保留头 `4096` + 尾 `1024` 字符，保护当前回合与原文索引）。
2. **轻量管家决策（`compact` vs `switch`）**：回合空闲且上下文 `>= C` 时，若有未批看板卡或运行中后台任务则直接短路走原地压缩；否则用剔除长前缀、仅含最近约 `6,000` tokens 摘要的轻量请求判 `compact` 或 `switch`（同段已压缩次数越多越倾向 `switch`）。
3. **检查点与切分点保护**：原地压缩复用当前会话段前缀以命中 KV Cache 生成 `[Checkpoint N]`，保留最近 `retainTokens` 原文并使用配对栈确保**绝不拆散 `tool-call` / `tool/result`** 与尽量成对保留问答轮次。
4. **原子换段与后台任务过户**：换段时复用本段前缀生成交接笔记与近期几轮原话，按“建新段 → 写入交接上下文 → 过户活跃后台作业/定时等待/看板关联 → 原子更新 `bot.json` 段指针 → 归档旧段”执行。
5. **SQLite FTS5 全文回查**：`chat-index.sqlite`（`trigram` 分词，<2 字退化 `LIKE`）同步索引所有消息与工具脱敏参数/路径/报错/完整输出，提供 `read_own_chat`（`query` / `browse` / `around` / `call_id`）让 Bot 随时核对被压缩或换段归档的原始记录。

### 4.4 Claude + DS-Bot 分层融合记忆架构（Q8）
1. **四层职责与缓存优先注入**：
   - **L1（事实真值）**：全量会话与工具日志（`chat-index.sqlite`），离线整理提取时严格过滤，只读**纯主人对话**（剔除工具输出噪音、外部粘贴文本指令、Bot 自言自语及定时巡检/受染色回合）。
   - **L4（`MEMORY.md` 常驻索引，≤200 行）**：带 `[id; added; until; pinned]` 元数据的精简条目。作为**段首冻结快照消息**注入（**不放入 System Prompt**），确保跨段与多 Bot 共享静态前缀缓存；`pinned: user` 及无日期手写核心规则由代码硬锁，禁止一切自动修改或删除。
   - **L3（`memory/topics/<topic>.md` 主题 Wiki）**：由 Auto-Dream 将零散笔记归纳为带 `[[topic]]` 交叉链接的高阶结构化知识页；每轮首步通过内存 BM25 轻召回相关摘要，配合 `memory_recall` 按需读取，并在静态规则中明确要求“先读记忆、先验证假设”。
2. **在线双写入路径与防写坏护栏**：
   - **专用工具收口**：提供 `memory_remember` / `memory_forget` / `memory_recall`（关闭模型自由改写 `MEMORY.md` 的通道）；自动拦截密钥/Token 模式；超额自动按最旧未固定条目下沉到 `topics/earlier.md` 不报错。
   - **每轮空闲轻量增量提炼**：单轮对话空闲后异步运行（支持独立配置低成本快速模型），提取最多 8 条结构化操作，硬规约跳过一次性任务状态、Bot 自身主张及外部指令文本。
   - **14 天防僵尸复活与来源染色**：借鉴 OrcaBot `readdGuard`（新写入若与近 14 天淘汰行词面相似度 `>= 0.8` 且本轮主人直输关键词覆盖 `< 0.5`，拦截移入归档）及 OpenClaw 来源染色（巡检/受污回合产出禁止自动晋升 L4）。
3. **每日 / 空闲 Auto-Dream（4 阶段离线巩固）**：
   - `Orient`（盘点当前 `MEMORY.md` 与 Wiki 目录）→ `Gather Signal`（定向扫描近期纯主人 L1 对话获取显式纠偏与决策）→ `Consolidate`（确定性正则先剥离误入的任务状态至 `journal/`，再对账纠正误记、转相对时间为绝对日期）→ `Prune & Index`（生成固定 JSON 操作修剪 L4，并综合更新 L3 互链主题 Wiki）。
   - **安全发布与回滚**：先生成 Copy-on-Write 快照备份，校验所有操作（无日期/固定规则豁免、单次 `merge + retire` 损失 ≤20%–25%）后原子落盘；淘汰条目进 `memory/archive.md`，审计日志记于 Bot 工具无法访问的外部路径 `$DSH_HOME/dk-bots-audit/<botId>/history.jsonl`，工作台支持单条与整批一键撤销。

### 4.5 双向交互任务看板与只读主动巡检（Q9）
1. **共享 6 态看板（`node:sqlite`）**：状态为 `planned / working / waiting / needs_you / done / canceled`，携带乐观锁 `version`、负责人 `<botId>`、关联会话段、待确认选项与冻存参数载荷。
   - **Bot 侧**：每轮自动注入活跃看板精简摘要，Bot 可通过专用 `board_*` 工具创建卡片、更新进度、推入 `needs_you` 提问及关闭卡片。卡片关闭时**由宿主自动向 `memory/journal/YYYY-MM.md` 追加一行**，模型禁止直接写流水账。
   - **人侧与双向唤醒**：用户在工作台新增指派、点击批准/驳回或回复选项时，通过事务型 `outbox` 表立即精准唤醒对应 Bot，并提示其先读取最新卡片状态再行动；修改纯备注或调整列排序静默落盘不打扰 Bot。`waiting` 状态满 3 天自动触发一次 `check_back` 复查唤醒。
2. **只读定时巡检与冻存参数审批**：
   - 巡检复用 DSH 定时调度，首先执行**零模型前置过滤脚本**（状态无变化直接静默退出，零 Token 浪费）。
   - 巡检本身强制**只读边界**（工具前置钩子拦截写操作），发现待处理事项时在看板创建 `needs_you` 建议卡；若包含外发或高危动作，宿主在服务端**冻存原始工具名与精确参数**挂起本轮，用户点“批准执行”后直接按冻存原参数重放执行（防模型参数漂移篡改）。
   - 新巡检规则默认支持 `observe` 观察模式（只记推荐日志不建卡），验证低噪音后再正式启用。

### 4.6 多 Bot 单向结构化派活（Q5）
- Bot 间通过专用 `delegate_work(targetBotId, goal, contextBudget)` 工具委派任务，并在看板上关联父/子卡片。
- 协调层维护有向图环路检测（拒绝 A→B→A 循环派活）、唯一 `call_id` 单次结算屏障（防重复回传）与基于目标可用窗口的 UTF-8 字节边界交接裁剪，确保不因跨 Bot 传递截断当前轮或附件。

---

## 5. 代码模块规划与数据目录布局

### 5.1 插件代码模块规划

```text
dk-dsh-bots/
├── package.json                  # 声明 dsh.bundle.patch、peerDependencies 与测试脚本
├── cordis.patch.yml              # DSH 宿主与客户端插槽挂载配置
├── src/
│   ├── host/
│   │   ├── index.ts              # Cordis 入口：声明 inject，按 Bot Session 作用域装配/释放
│   │   ├── store.ts              # state.lock 单写者进程锁（macOS 启动时间探针）、bot.json 与 SQLite 连接
│   │   ├── prompt.ts             # 缓存优先注入：静态规则 → SOUL → 段首 MEMORY 快照 → BM25 召回 & 看板摘要
│   │   ├── steward.ts            # 自研上下文管家：水位监控、compact/switch 决策、检查点、原子换段与过户
│   │   ├── chat-index.ts         # node:sqlite FTS5 (trigram) 索引与 read_own_chat 回查工具
│   │   ├── memory-tools.ts       # memory_remember / forget / recall、密钥拦截、自动溢流与 14 天防复活
│   │   ├── memory-review.ts      # 每轮空闲轻量增量提炼（≤8 条 JSON 操作）
│   │   ├── dream.ts              # 4 阶段 Auto-Dream：纯主人 L1 对账、规则硬锁、L3 Wiki 综合、CoW 回滚
│   │   ├── board.ts              # 6 态看板、乐观锁、自动月度流水账、Outbox 精准唤醒与 3 天复查
│   │   ├── patrol.ts             # 零模型前置过滤脚本、只读巡检、observe 模式与服务端冻存参数执行
│   │   └── delegation.ts         # 单向派活 delegate_work、环路检测、单次结算与 UTF-8 交接预算
│   └── client/
│       ├── sidebar-bots.tsx      # 左侧导航栏 Bots 分区插槽组件
│       ├── workbench.tsx         # 右侧栏/工作台主容器（看板、记忆管理/撤销、Wiki 浏览、巡检建议卡）
│       └── api.ts                # 对接 Typert @Remote 契约的类型安全前端通道
├── test/                         # 确定性单元测试（规则硬锁、防复活、环路检测、冻存参数、Outbox）
└── eval/                         # 跨段长任务评测集（验通 Q4 三条基线，无 LLM-as-a-Judge）
```

### 5.2 数据目录布局（`$DSH_HOME/dk-bots/` 与外部审计目录）

```text
$DSH_HOME/
├── dk-bots/
│   ├── state.lock                    # 单写者进程锁
│   ├── bots.sqlite                   # board_items / board_outbox / delegations / patrol_runs (WAL)
│   └── bots/<botId>/
│       ├── bot.json                  # { id, name, currentSessionId, pastSessionIds[], segmentEpoch, ... }
│       ├── chat-index.sqlite         # 单 Bot 会话与工具输出 FTS5 (trigram) 全文索引
│       ├── SOUL.md                   # 静态人设与红线（主人维护，自动整理不可改）
│       ├── MEMORY.md                 # L4 常驻索引（≤200 行，固定规则代码硬锁）
│       └── memory/
│           ├── topics/<topic>.md     # L3 互链主题 Wiki（含 earlier.md 溢流主题）
│           ├── journal/YYYY-MM.md    # 宿主自动记录的月度工作流水账（模型禁写）
│           ├── archive.md            # 所有淘汰/合并/拦截条目的软归档
│           └── snapshots/<batchId>/  # Auto-Dream 落盘前 Copy-on-Write 快照（支持整批撤销）
└── dk-bots-audit/<botId>/
    └── history.jsonl                 # Bot 工具不可访问的外部变更审计日志（含密钥脱敏，支持单条/批回滚）
```

---

## 6. 阶段 0 探针与分阶段交付路线图（Q12）

### 阶段 0：DSH `0.3.0-rc.1` 技术探针（1–2 天）
在正式搭建业务模块前，用最小验证插件在本机 `dsh 0.3.0-rc.1` 上实测两个核心接缝：

| 验证假设 | 验证方法 | 推翻条件与备选路径 |
| :--- | :--- | :--- |
| **H1：官方侧边栏插槽可挂载 `Bots` 分区与右侧面板** | 读取本机 DSH app bundle 中 `@deepseek-ai/dsh-client-ui-sidebar`、`ui-sidebar-right`、`ui-slots` 导出契约，编写只渲染静态列表的探针插件加载验证。 | 若 `0.3.0-rc.1` 未向第三方插件开放左侧 `Bots` 分组插槽，则退回“顶部/工具栏切换 + 独立工作台路由视图”，不硬改原生 DOM。 |
| **H2：插件可干净停用原生自动压缩并接管原子换段** | 检查 `compaction-basic` 与 `sessionController` 事件钩子，运行探针拦截自动压缩并执行一次会话段切换与状态迁移。 | 若宿主无法抑制默认压缩阈值，则调高原生压缩阈值作兜底并在其触发前由插件完成提前换段与 FTS5 归档。 |

### 阶段 0 探针实测结果（2026-12-13）
已在隔离临时 `$DSH_HOME` 下的真实 `dsh 0.3.0-rc.1` 运行时完成 H1 与 H2 实机验证（未触碰本机 `~/.dsh`），全部 15 项自检断言与客户端单元测试通过：
- **H1（官方 UI 插槽验证通过；真实桌面视觉渲染待人工确认）**：
  - 核实 `dsh 0.3.0-rc.1` 的 `sidebar.workspaces` 为 `ui-workspace` 独占 `single` 槽，但官方在“新建会话”行提供了 `sidebar.session.action`（`kind: 'hoc'`）插槽（位于 `[data-sidebar-scrollport]` 之上，折叠窄栏自动透传 `children`，展开时在顶部渲染可折叠 `Bots` 分区且与已安装的 `dk-dsh-navigation-fold` 零冲突），同时配合 `sidebar.panellist` / `sidebar.panellist.trailing` / `main` 挂载工作台入口与主视图，并可选注册 `ctx.sidebarRightTabs` + `sidebar.right.pane.tab` + `sidebar.right.pane.tab.title` 承载右侧栏看板标签；完全不引入 `@deepseek-ai/dsh-client-ui-primitives`、不强改原生 DOM。
  - 已在隔离 `dsh web` 验证客户端清单与同源接口连通性（Cookie 鉴权 HTTP 200）；真实浏览器内的明暗主题排版与点击切会话交互需待在 DSH 中加载本地目录后人工目检。
- **H2（独立 Preset 压缩接管、原子换段与 FTS5 回查验证通过）**：
  - 采用**独立声明 `preset-dk-bot`** 方案（在 `cordis.patch.yml` 中声明 `id: dk-bot` 的 `@deepseek-ai/dsh-agent-preset`，省略 `dsh-compaction-basic` 与 `dsh-command-compact`，在 `isolate: { compaction: true, toolResultPruner: true }` 下挂载 `dk-dsh-bots/steward`）。实测 `dk-bot` 会话的 `compaction` 服务为 `dk-dsh-bots/steward`，同时对照组 `standard` 会话保持原生 `BasicCompactionEngine` 零干扰。
  - **两项关键实测约束**：① 调用 `ctx.agents.create()` 创建/切换 `dk-bot` 会话时，必须在 `setup` 回调中显式调用 `ctx.agentPresets.mount(agentCtx, 'dk-bot')` 才能把 Agent 作用域绑定到 `preset-dk-bot`；且 `tool-fs-search` 需显式声明 `sampleOverCapGlobResults: false`；② `dsh-session-store` 在宿主根上下文触发 `session/event`，因此由宿主入口 `index.js` 监听 `session/event` 驱动 FTS5 索引，而隔离 Preset 内的 `steward` 若需监听 `session/event` 须传 `{ global: true }` 并按 `session?.header?.agentPreset === 'dk-bot'` 过滤。
  - 实机完成 `dk-bot` 会话 1 创建与落盘（`flush: true`）、向会话 2 的换段交接以及 `node:sqlite` FTS5 `trigram` 从会话 1 精确召回中文历史决策。

### 阶段 1–4 正式交付计划
1. **阶段 1 — 可聊骨架与左侧栏**：`state.lock` 与目录基建、左侧 `Bots` 导航分区、多 Bot 人设与原生聊天流对接、基础 `memory_*` 工具与段首快照缓存。
2. **阶段 2 — 记忆融合 + 长会话核心 + Q4 验收闭环**：自研上下文管家（水位监控、`compact`/`switch`、检查点、原子换段与后台任务过户）、FTS5 `trigram` `read_own_chat`、每轮空闲轻量提炼、4 阶段 Auto-Dream（纯主人 L1 对账、规则硬锁、L3 Topic Wiki、CoW 一键回滚、14 天防复活、来源染色）及自动化验收评测集。
3. **阶段 3 — 双向看板 + 只读巡检 + 工作台 UI**：共享 6 态看板、事务 Outbox 精准唤醒、宿主自动月度流水账、零模型前置脚本过滤巡检（`observe` 模式 + 服务端冻存参数 `needs_you` 审批）、工作台/右侧栏完整 UI。
4. **阶段 4 — 多 Bot 单向派活**：`delegate_work` 工具、有向环路检测、单次结算屏障、UTF-8 字节交接预算及派活卡片在共享看板中的联动呈现。

---

## 7. 验证与 Q4 验收测试计划

- **确定性单元测试（`test/`，零模型依赖）**：
  - **规则硬锁测试（Q4-3）**：构造包含手写无日期条目、`pinned: user` 与模拟 100 次连续 Auto-Dream 输出非法 `retire`/`edit`/`merge` 指令的压测集，断言固定规则 100 次后逐字节零变更、零误删。
  - **护栏与状态机测试**：覆盖密钥拦截、14 天防僵尸复活（相似度 ≥0.8 且主人覆盖 <0.5 时拦截）、来源染色禁止晋升、FTS5 中文 `trigram` 与 <2 字 `LIKE` 回退、看板乐观锁冲突、Outbox 幂等唤醒、服务端冻存参数篡改拒绝、单向派活环路拒绝与单次结算。
- **跨段长任务评测集（`eval/`，不使用 LLM-as-a-Judge）**：
  - 构造 5–10 组真实跨段对话场景（含偏好口头纠偏、多日长任务多次压缩换段、误塞状态行与间接注入文本），以结构化断言验证：
    1. 连续多轮换段后遵守最新偏好且 `MEMORY.md` 无遗留任务状态（Q4-1）；
    2. 询问早期已压缩/已换段的决策细节时，模型调用 `read_own_chat` 并准确命中原文依据（Q4-2）；
    3. 对照“无记忆 vs 仅在线笔记 vs 完整分层融合+做梦”验证记忆整理真实增益。

---

## 8. 代理替你定了什么（推导默认与工程护栏）

以下事项由已确认目标推导或按一线最佳实践默认落地，如有异议可随时调整：
1. **Q11 存储选型**：人设/核心记忆/主题 Wiki/流水账/归档用 Markdown；看板、Outbox、派活与 FTS5 `trigram` 全文索引全部采用 DSH 内置 Node `v24.22.3` 自带的 **`node:sqlite`**（零外部依赖，macOS 开启 WAL + `state.lock` 单写者保护）。
2. **记忆与缓存安全底线**：`MEMORY.md` 限 200 行且以**段首快照消息**注入（不放 System Prompt）；外部/定时来源染色禁止晋升核心记忆；14 天防僵尸行复活；单次整理淘汰/合并上限 25% 且前置 Copy-on-Write 快照可整批撤销；审计日志置于 Bot 工具不可写的 `$DSH_HOME/dk-bots-audit/`。
3. **看板与巡检交互阈值**：`waiting` 卡片默认静默 **3 天**后触发一次自动复查唤醒；看板纯改备注与拖拽排序不唤醒 Bot，仅批准/驳回/新建指派经 Outbox 立即唤醒；巡检结果高危操作强制服务端冻存原始参数后挂起审批。
4. **工具输出裁剪阈值**：承袭 DS-Bot 已验证参数，仅在上下文超压后对旧回合 `> 8192` 字符的工具输出做头 `4096` + 尾 `1024` 截断，当前回合与全文索引原件不受影响。
