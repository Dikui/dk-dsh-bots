# `dk-dsh-bots` 两层动态 Bots 架构与内部服务发现路由设计方案

- **日期**：2026-12-25
- **基线版本**：`dk-dsh-bots v0.0.80`
- **关联文档**：[2026-12-23-headless-exposed-bots-design.md](./2026-12-23-headless-exposed-bots-design.md)、[exposed-router-bot-architecture.md](../research/exposed-router-bot-architecture.md)
- **状态**：架构已对齐定稿，待确认后分阶段改造代码（本稿不涉及源码改动）

---

## 1. 已锁定架构决策总表

| 决策项 | 锁定结论 | 说明与边界 |
| :--- | :--- | :--- |
| **架构拓扑** | **两层动态拓扑（M × N）** | 对外入口层（M 个入口 Bot）× 内部中台执行层（N 个专业执行 Bot）。不写死为 `1+3`，支持按需动态增删改。 |
| **受众与信任域** | **自己 + 少数高度可信的内部成员** | 同信任域，共享资产与中台能力，不做多租户访客隔离或按外部用户拆分记忆库。 |
| **对外接入方式与协议** | **面向各类 Agent 产品，近期坚持纯 Remote MCP** | 覆盖 Claude Code、Codex、Cursor、DSH 及其他支持 MCP 的 Agent 产品。复用现网 [`packages/dk-dsh-edge-gateway`](../../packages/dk-dsh-edge-gateway/README.md) 的 `POST /mcp` 6 个工具：`list_bots`、`send_message`、`get_run`、`answer_input`、`read_messages`、`cancel_run`。协议壳与内部路由核解耦，未来按需外挂 A2A / HTTP 协议适配。 |
| **对外透明度** | **纯黑盒门面** | 外部 Agent 仅与入口 Bot 对话，看不到内部中台 Bot 清单、拓扑结构、插件配置或内部能力名片；仅可见通用运行状态（`queued / running / delegating / needs_input / waiting_approval / completed / failed / stopped`）与入口统一收口的结果。 |
| **跨 Bot 委派安全模型** | **彻底移除“权限子集校验”，不引入黑白名单** | 删除 `calleePermissions ⊆ callerPermissions` 限制；不新增 `delegationAllow` / `delegationDeny` 名单。保留硬护栏（活跃非删除身份校验、上下文隔离、外部会话逐跳严禁委派给 `Main` 主 Bot、单 Bot 自身工具/目录/审批边界）。 |
| **精准路由机制** | **内部活能力名片 + 宿主硬过滤 + 按任务匹配** | 不靠在入口 Bot 提示词里写死路由规则；采用**仅限内部使用**的「活的能力名片（Bot Capability Card）」，配合宿主硬过滤与按待办任务检索/亲和匹配。 |
| **参考中台落位（示例，非固定上限）** | **资产管理 / 信息专员 / 产品专家** | • **资产管理**：独占挂载已有**资产库 DSH 插件**，负责资产归类、校验、入库沉淀与检索；<br>• **信息专员**：负责调研、日常重点采集与每周汇总（复用脚本定时），双出口：① 高价值内容单向交给资产管理沉淀入库；② 最新周报可由入口 Bot 稳定获取并回复调用方；<br>• **产品专家**：承接 idea 与中台机器资源实现（具体执行形态当前留白，保持能力接口开放）。 |

---

## 2. 两层动态架构与黑盒边界图

```text
  [外部 Agent 产品]（Claude Code / Codex / Cursor / DSH / 其他 MCP 客户端）
          │
          │  POST /mcp  (Remote MCP, Streamable HTTP + Bearer Token)
          ▼
  ┌─────────────────────────────────────────────────────────────────────┐
  │ 外部 MCP 网关 (packages/dk-dsh-edge-gateway/src/mcp.js)              │
  │ - 外部 MCP list_bots：仅返回 externalAccess=true 的黑盒入口 Bot       │
  │ - 仅暴露通用运行状态与入口统一收口结果，不透出中台拓扑与能力名片         │
  └───────────────────────────────┬─────────────────────────────────────┘
                                  │
  ════════════════════════════ 黑盒边界线 ════════════════════════════════
                                  │
  ┌───────────────────────────────▼─────────────────────────────────────┐
  │ Layer 1：对外入口层（M 个，externalAccess = true，非 Main，最小权限）   │
  │ - 按 (callerId, threadKey) 并发隔离为独立外部会话 ext:<threadId>      │
  │ - 理解意图、缺信息时追问 (needs_input)、拆单调度、汇总交付、答复周报    │
  └───────────────────────────────┬─────────────────────────────────────┘
                                  │
                                  │ 内部宿主 list_bots (src/host/tools.js)
                                  │ 返回：内部专用「活的能力名片」（经硬过滤）
                                  ▼
  ┌─────────────────────────────────────────────────────────────────────┐
  │ Layer 2：内部中台执行层（N 个，externalAccess = false，公网不可见）    │
  │ - 每次委派在独立外部子会话 sub:<childWorkId> 执行，不串私聊与记忆      │
  ├─────────────────────┬─────────────────────┬─────────────────────────┤
  │ 资产管理 Bot         │ 信息专员 Bot         │ 产品专家 Bot / 第 N 个…  │
  │ 独占资产库 DSH 插件  │ 联网采集 + 脚本定时  │ 承接 idea 与中台资源     │
  │ 归类 / 入库 / 检索   │ 调研 / 周报双出口    │ (执行形态留白，按需挂接) │
  └─────────────────────┴─────────────────────┴─────────────────────────┘
                                  │
                                  │ 高危动作 / 越界目录 / 能力变更审批
                                  ▼
  ┌─────────────────────────────────────────────────────────────────────┐
  │ 本机 DSH 桌面端收件箱 (src/host/approvals.js)                        │
  │ - 标注来源线程与真实子 Bot，授权仅绑定目标子 Bot，绝不误授入口 Bot     │
  └─────────────────────────────────────────────────────────────────────┘
```

### 明确区分两处 `list_bots`（避免混淆）

| 接口位置 | 调用方 | 可见范围与返回内容 |
| :--- | :--- | :--- |
| **外部 MCP `list_bots`**（[`packages/dk-dsh-edge-gateway/src/mcp.js`](../../packages/dk-dsh-edge-gateway/src/mcp.js)） | 外部 Agent 产品 | **严格黑盒**：只返回 `externalAccess === true` 且当前 Token 获授权的入口 Bot 基本标识；不暴露内部中台列表、插件工具、目录或能力名片。 |
| **内部宿主 `list_bots`**（[`src/host/tools.js`](../../src/host/tools.js)） | 队内 Bot（入口层或中台层） | **仅限内部**：经宿主硬规则过滤后，返回可委派队友的「活的能力名片」（真实插件/工具、MCP、技能、权限、目录、职责边界、负载与线程亲和），支持按待办任务筛选。 |

---

## 3. 跨 Bot 委派规则重构（去权限子集，不引入黑白名单）

### 3.1 现网冲突原因

现网 [`src/host/sharing-policy.js`](../../src/host/sharing-policy.js)（`delegationPermissionCheck`、`delegationChainCheck`、`delegationAdmissionRefusal`、`workPermissionRefusal`、`canDeliverWorkResult`）与 [`src/host/delegation-scope.js`](../../src/host/delegation-scope.js) 强制执行**权限子集校验**（`calleePermissions ⊆ callerPermissions`）。这与两层正交分工直接冲突：

- 最小权限的入口 Bot 无法委派给挂载资产库插件、联网能力或机器执行能力的中台 Bot；
- 信息专员（有联网、无写库）无法单向把调研成果交给资产管理（有写库、无联网）；
- 若为放行而把入口 Bot 提权为所有中台权限的并集，反而扩大公网 Token 暴露面的爆炸半径。

### 3.2 新委派策略模型

1. **移除（Remove）**
   - 移除普通委派与外部委派链路上的**跨 Bot 权限子集对比**（不再要求被委派方权限被调用方覆盖）。
2. **保留（Keep — 硬不变量）**
   - **执行上下文隔离**：保留 `isolatedCallContext` 与外部子会话 `sub:<childWorkId>` 隔离机制，调用方私聊历史与私有记忆不透传给被委派方；
   - **`Private` Bot 保护**：维持既有隐私 Bot 边界校验不变；
   - **外部会话禁入 `Main` 主 Bot**：外部会话逐跳严禁委派给 `Main` 主 Bot（[`src/host/handoffs.js`](../../src/host/handoffs.js#L1209) `coordination/external_main_forbidden`）；
   - **单 Bot 自身边界不放松**：每个 Bot 仍严格受自身工具授权（[`src/host/bot-access-policy.js`](../../src/host/bot-access-policy.js)）、文件边界（[`src/host/file-boundary.js`](../../src/host/file-boundary.js)）、执行边界（[`src/host/execution-boundary.js`](../../src/host/execution-boundary.js)）与桌面端审批（[`src/host/approvals.js`](../../src/host/approvals.js)）约束——**谁派单都不会让中台突破自己的权限红线**。
3. **不引入黑白名单（Keep Topology Minimal）**
   - 不新增 `delegationAllow` / `delegationDeny` 等人工维护名单。公网暴露范围由既有的 `externalAccess` 开关与外部会话禁调 `Main` 主 Bot 硬护栏保障；内部新增中台 Bot 后零配置自动进入发现视野，每个中台仍由自身工具授权、文件/执行边界与本机桌面审批兜底。
   - **发现与执行一致性**：内部 `list_bots` 过滤掉删除中、上下文不隔离及外部会话下的 `Main` 主 Bot；准入（[`src/host/tools.js`](../../src/host/tools.js)）、开单建边（[`src/host/handoffs.js`](../../src/host/handoffs.js)）、调度执行重验（[`src/host/dsh-adapter.js`](../../src/host/dsh-adapter.js)）与结果回传（[`src/host/handoffs.js`](../../src/host/handoffs.js)）统一执行同一组硬不变量，并对外部祖先上下文采取 fail-closed 识别。

---

## 4. 内部动态服务发现与精准路由（不依赖提示词约束）

### 4.1 现网 `list_bots` 的 4 处盲区

当前 [`src/host/tools.js`](../../src/host/tools.js#L512-L536) 中的 `botLine` 与 `listScope` 存在明显限制：
1. **缺少真实能力事实**：未展示 Bot 实际挂载的 DSH 插件/工具、MCP 服务、技能/能力包与权限级别；
2. **职责描述截断过粗**：仅取 `instructions` 第一行前 120 字符，易丢失关键职责信息；
3. **未按委派资格硬过滤**：外部会话仍可能列出不可委派的 `Main` 主 Bot 等对象；
4. **缺乏检索与亲和信号**：不支持按待办目标检索候选，也不标识当前线程此前合作过的目标 Bot。

### 4.2 内部专用「活的能力名片（Bot Capability Card）」

参考成熟多 Agent 路由实践（OpenAI Agents SDK `handoff_description`、Google ADK `description`、A2A Agent Card 内部投影、Anthropic 工具事实驱动路由），名片**仅向内部 Bot 展示**，由两层构成：

1. **硬事实层（宿主实时提取，零人工维护，改配置即生效）**
   - 已启用的 DSH 插件与工具摘要（基于 `effectiveDshAccess` 聚合精简，例如资产库插件工具、联网检索/抓取、文件/执行工具）；
   - 已挂载的 MCP Server 与 Skills / Packs；
   - 权限预设（只读 / 工作区 / 完全访问）及工作目录 / 附加目录；
   - 当前负载（空闲 / 忙碌 / 排队数量）与当前线程亲和标记（是否在本线程已成功承接过任务）。
2. **轻量语义边界层（零配置可用，可选精调）**
   - Bot 配置支持可选字段：`routing?: { handles?: string, excludes?: string }`（分别描述“擅长承接什么”与“明确不负责什么”）；
   - 未填写时，宿主自动回退为 `role` + 从 `instructions` 提取的简洁职责摘要（不再机械截断首行 120 字）+ 上述硬事实能力，做到**零配置即用、填写边界后更精准**。

### 4.3 两级发现机制（支持中台动态扩容）

- **中小规模（合法候选 ≤ 10 个）**：内部 `list_bots` 直接返回全部合法中台的精简活能力名片，一次命中、延迟最低；
- **较大规模（> 10 个）或定向查找**：支持 `list_bots({ query?: string })`，由宿主在能力名、插件/工具名、`handles`/`role`/职责摘要以及 `coordination.sqlite` 近期成功委派记录上执行关键词 / FTS5 匹配，返回 Top-K 精准候选。

### 4.4 基于待办任务的路由闭环

```text
接收请求 → 拆解为显式待办项 { goal, requiredCapabilities, dependsOn }
        → 查内部 list_bots (结合线程亲和 + 活能力名片硬能力与边界匹配)
        ├─ 命中唯一中台 ─────► delegate_work 派单（无依赖项可并行，有依赖项串行）
        ├─ 多候选存在歧义 ───► 通过 needs_input 向调用方简短确认（不盲猜）
        ├─ 无 Bot 具备能力 ──► 如实回报能力缺口（不硬塞给不相关中台）
        └─ 中台结构化拒单 ───► 依据拒单原因重新核对名片并改派
```

---

## 5. 参考业务闭环示例（以当前 3 类中台验证，不锁死数量）

以下以当前规划的三类中台验证架构闭环；未来新增第 4、第 5……第 N 个中台时，无需改动入口 Bot 提示词，宿主自动将其纳入内部能力名片发现。

1. **资产管理 Bot**
   - 通过现有 `bot.dshAccess.selected` 独占挂载**资产库 DSH 插件**写能力；
   - 既承接入口 Bot 的直接入库/检索委派，也承接其他中台（如信息专员、产品专家）单向提交的待沉淀资产。
2. **信息专员 Bot**
   - 结合 [`src/host/script-schedules.js`](../../src/host/script-schedules.js) 实现零 Token 前置脚本定时采集与去重，仅在有重点增量或周报周期到达时唤醒模型整理；
   - **双出口流转**：
     - 长期高价值情报/专题/周报 → 单向 `delegate_work` 交给资产管理 Bot 规范入库；
     - 最新周报查询 → 通过固定可读位置/约定（或资产库只读检索、或入口按需向信息专员/资产管理发起 `delegate_work`）确保入口 Bot 稳定获取并答复外部调用方；
   - 中台职责边界通过 `routing.handles` / `routing.excludes` 与真实工具权限表达（高危动作仍走本机桌面审批）。
3. **产品专家 Bot**
   - 具体调用中台机器资源的方式当前留白，保持能力接口开放；
   - 需求边界不清时通过 `ask_back` 回传入口，由入口转为外部 `needs_input` 向调用方追问；
   - 涉及高危命令、额外目录或新能力时弹回管理员本机桌面端审批卡，授权仅绑定产品专家自身，不误授入口 Bot。

---

## 6. 现网代码改动清单与分阶段实施计划

### Phase 1：打通两层委派核心阻塞（必选）

- [`src/host/sharing-policy.js`](../../src/host/sharing-policy.js) & [`src/host/delegation-scope.js`](../../src/host/delegation-scope.js)
  - 移除跨 Bot 委派的权限子集校验逻辑；不新增 `delegationAllow` / `delegationDeny`；
  - 改为“核心不变量（活跃非删除身份 + 上下文隔离 + 外部禁入 `Main` 主 Bot，祖先判定 fail-closed）”校验。
- [`src/host/roster.js`](../../src/host/roster.js) & [`src/host/store.js`](../../src/host/store.js)
  - 持久化与校验可选字段 `routing: { handles?, excludes? }`。
- [`src/host/tools.js`](../../src/host/tools.js)、[`src/host/handoffs.js`](../../src/host/handoffs.js)、[`src/host/dsh-adapter.js`](../../src/host/dsh-adapter.js)
  - 统一接入新的委派策略判定（含 `deliver_to="user"` 异步后与前台消费复检），保持准入、建边、执行重验与结果回传语义一致。
- **测试**：更新 `test/sharing-policy.test.js`、`test/sharing-result-gate.test.js`、`test/delegation-topology.test.js`，覆盖“低权入口 → 高权中台放行”“外部禁调主 Bot（含多跳与缺失父行 fail-closed）”“`deliver_to="user"` 复检”“`routing` 校验与重载清洗”等单元测试。

### Phase 2：内部活能力名片与动态精准发现（核心体验）

- **新增内部名片模块**（如 `src/host/bot-capability-card.js`）
  - 基于 `effectiveDshAccess`（[`src/host/bot-access-policy.js`](../../src/host/bot-access-policy.js#L401)）、`capabilities`、`permissions`、`folders` 与可选 `routing` 字段合成紧凑名片。
  - 历史检索严格限定为当前作用域下已送达（`status='done' && deliveryStatus='delivered'`）且倒序截取的目标字段，严禁索引 `resultSummary`。
- **升级内部 `list_bots`**（[`src/host/tools.js`](../../src/host/tools.js) `botLine` / `listScope`）
  - 宿主硬过滤不可委派目标（删除中、不隔离、外部会话下的 `Main` 主 Bot）；
  - 输出活能力名片替代截断的 120 字首行；
  - 增加可选 `query` 参数支持按待办关键词检索 Top-K 候选，并透出严格限定当前线程作用域的亲和标记；
  - 确保上述信息仅存在于内部 `src/host/tools.js`，绝不透出到外部 MCP 网关。
- **测试**：验证“不改入口提示词，新增 Bot 或调整中台 DSH 插件/能力后，内部 `list_bots` 实时反映且硬过滤生效”；验证外部 MCP `list_bots` 不泄露任何中台与名片信息。

### Phase 3：配置 UI 增强与端到端联调（可选）

- 在 Bot 设置页暴露可选的“路由说明（擅长 / 不负责）”编辑项（不设黑白名单）；
- 端到端联调：外部 MCP 客户端 → 黑盒入口 Bot → 动态发现并委派中台（验证资产库 DSH 插件调用、信息专员周报获取、以及高危审批投影回本机桌面端）。

---

## 7. 明确暂缓与留白项

- **其他对外协议壳**：暂不新增 A2A 或 OpenAI 兼容 HTTP 协议适配（保持网关协议层与内部路由核解耦，待外部 Agent 生态需要时再外挂薄适配器）；
- **产品专家机器资源执行形态**：具体使用隔离目录/worktree、本地 CLI、容器还是特定工具链，暂不锁死，按后续真实产品需求挂载；
- **外部不可信访客隔离**：本阶段面向同信任域内部成员，暂不做多租户访客入口或资产库行级权限隔离。
