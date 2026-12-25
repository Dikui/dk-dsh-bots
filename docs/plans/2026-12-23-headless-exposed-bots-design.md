# dk-dsh-bots 对外透出 Bot（多会话并行 + 原有审批 + 纯 Remote MCP）技术改造设计方案（v2.3）

- **日期**：2026-12-23
- **基线版本**：`dk-dsh-bots 0.0.74 (main@c40a00cbd)`
- **宿主运行时**：DeepSeek Harness `dsh`（Node 24、`node:sqlite`）
- **调研依据**：[exposed-router-bot-architecture.md](../research/exposed-router-bot-architecture.md)
- **替代前稿**：[2026-12-20-dk-dsh-edge-public-access-design.md](./2026-12-20-dk-dsh-edge-public-access-design.md)（撤除网关自带网页中台、飞书网页应用 / OAuth / 免登 / 卡片推送、Bark、Webhook、SSE 与 OpenAI 兼容层，收敛为本机 DSH 桌面端管理 + 公网极简纯 Remote MCP）
- **状态**：v2.3 修订稿（已逐项闭环 v2.2 终审全部 A1–A5 P0、B1–B5 P1 与 C1–C2 P2，待确认后开工 M1；本稿不涉及源码改动）

### `v1 → v2.3` 变更摘要

| 维度 | 历史版本 | v2.3 修订稿（当前） |
| :--- | :--- | :--- |
| **无头网关范围** | v2.1 保留网页中台 `src/web/*`、OpenAI 兼容、SSE 与 Webhook | **极致收敛为纯 Remote MCP**：保留本机 DSH 桌面端（看 Bot、点审批卡、管理对外成员与 Token）；彻底删除 `packages/dk-dsh-edge-gateway/src/web/*`、`src/push.js`（Webhook/SSRF/Bark/飞书）、飞书 OAuth/免登/卡片、`setup-edge-feishu` 技能、SSE 与 OpenAI 兼容层。公网 `17900` 端口**从空路由表仅注册 `GET /v1/health` 与 `POST /mcp`**（MCP 2025-11-25 无状态 Streamable HTTP JSON）。 |
| **随收敛直接归零的风险** | v2.1 复审含 10 P0 + 4 P1 | v2.1 P0 `#7`（网页中台旁路）、Round-1 P0 `#9`（Webhook SSRF）、v2.1 P0 `#10`（旧 Webhook 升级）、v2.1 P1 `#12`（网页 `localStorage` 明文 Token）、v2.1 P1 `#14`（事件水位与推送级联删）随功能删除消除；v2.1 P0 `#9` 为旧网关加载拒载，已由宿主 `apply()` 前双校验闭环。 |
| **并发与主 Bot 边界（A1/A2）** | v2.2 复用 `isLocalWorkerRequest`、未在 `sub` 排除主 Bot、未封工具写入与通用 `sendUser` | 不再单独复用同源 `isLocalWorkerRequest`（已证实会放行非回环同源），改用 DSH 可信本机桌面传输标记并覆盖 `create-bot`/`update-bot`；`sub` 仅豁免普通 Bot 的 `externalAccess=false`，**逐跳严禁主 Bot 成为外部委派目标**；统一校验 `answer_work`/`cancel_work`/`ask_back`/`post_to_group`/`update_bot`，并禁止通用 `sendUser` 直接向外部 SID 发 prompt。 |
| **停止恢复与终态分离（A3/A4）** | v2.2 指错 `stopWork`、混淆执行态与外部态、旧回复可能误结 | 覆盖真实开机恢复路径（`reconcileDeliveryStatus`、`listInterruptedWorks`、`resume.js`、`dsh-adapter.js`）并在任何早期调度前恢复 `stopping` 意图；全路径加祖先 `stopping` 守卫；**执行态保留 `claim`/`yield`，外部态由整树派生**；将“允许唤醒处理通知”与“禁止完成”分离；最终回复绑定 `(claimToken, revision, consumedWakingSeq)` 防复用过期答复。 |
| **审批提交顺序与跨库版本（A5/B1）** | v2.2 存在非重入锁自等、取消/应用无序、仅 `done` 递增版本 | 抽出锁内 `updateBotUnlocked` 消除重入死锁；明确未提交变更前取消优先、已提交只补结算不回滚；开机排除 `config_proposal` 通用清理；所有外显变化均递增 `stateVersion`；`send_message` 与 `answer_input` 分离配额，`waits.resolution_json` 同事务落 `(opId, payloadDigest)` 支撑崩溃补回执。 |
| **旧库识别、租约与子审批投影（B2–B5）** | v2.2 假设旧库版本为 `1`、未公开 `ensureLoaded`、未拆显示/授权归属 | `gateway.sqlite` 迁移识别 `user_version=0` 真实旧库与新空库，全部新查询强制 `legacy_readonly=0`；`dkBots` 公开 `ensureLoaded()`/`acquireWriteLease()`，先获 `locked` 租约再开库订阅，失锁按 `(access, epoch, serial)` 失效并短等后复核资格；v5 迁移严格先增列再建索引且仅外部根写 `external_run_id`；隐藏子 Bot 审批分离显示归属与实际授权对象并过滤只读窗伪任务。 |

---

## 1. 背景、目标与已锁定决策

### 1.1 核心定位

将普通 Bot 升级为**「支持并行多个会话、互不串台、通过纯 Remote MCP 对外服务」**的员工：

- **1 份统一大脑**：留在 `dk-dsh-bots` 主包内，继续使用唯一的人设、模型、技能、权限预设、工具体系与唯一 1 份长期记忆（不拆独立服务、不按外部用户拆分记忆库）。
- **多个独立聊天窗并行**：按 `(userId, botId, threadKey)` 分配独立外部 DSH Session（`externalOwners` + `state.externalSessions` + `ext:<threadId>`），不同成员及同一成员的不同 Agent 任务线真并行，互不覆盖回复、互不冲乱桌面主聊。
- **原有审批卡照旧走桌面**：工具审批、`attach_capability`、`propose_bot_config` 弹回管理员 DSH 桌面端（标注来源线程/子 Bot），批准/拒绝后同步刷新权限并精准唤醒发起审批的那条外部会话；`ask_user` 业务追问转为外部 `needs_input` 返回成员本人。
- **极简公网接入面**：不再维护任何网页中台、飞书应用、Bark、Webhook、SSE 或 OpenAI 兼容层，公网 `17900` 端口**只暴露 `GET /v1/health` 与 `POST /mcp`**。

### 1.2 已锁定决策

| 决策项 | 锁定结论 |
| :--- | :--- |
| **本机桌面端保留 + 公网网关纯 Remote MCP** | 保留本机 DSH 桌面端；彻底删除网关自带网页中台（`packages/dk-dsh-edge-gateway/src/web/*`）、飞书 OAuth / Cookie / CSRF / 免登 / 卡片推送、[`src/host/skills/setup-edge-feishu/SKILL.md`](../../src/host/skills/setup-edge-feishu/SKILL.md)、Bark、`src/push.js`（Webhook/SSRF）、SSE 与 OpenAI 兼容层；公网仅暴露 `GET /v1/health` 与 `POST /mcp`。 |
| **普通 Bot 并行多会话（全量 `isolated`）** | 按 `(userId, botId, threadKey)` 创建独立外部会话（`externalOwners` + `externalPastOwners` + `state.externalSessions` + `ext:<threadId>`）；**无 `desktop` 共享主聊模式**；单线程单活（工具业务冲突码 `409`），跨线程真并发；保留唯一统一长期记忆。 |
| **能力请求与审批走原有桌面审批卡** | 工具审批、`attach_capability`、`propose_bot_config` 弹回管理员桌面端（带外部来源徽标），绑定 `(runId, rootWorkId, workId, threadId, sessionEpoch, proposalId)`，取消与批准遵守严格提交顺序，批完刷新全量权限/目录/技能/提示缓存并精准回流 `ext:<threadId>`；业务追问 `ask_user` 走外部 `needs_input`。 |
| **`delegate_work` 跨 Bot 路由全量闭环** | `coordination-db` 显式 v4 → v5 迁移 + 仅外部根写独立 `external_run_id`（严禁写 `api_run_id`）+ 宿主事务内唯一终态裁决 + 隐藏普通子 Bot 独立外部子会话（**仅豁免 `externalAccess=false`，逐跳严禁委派给主 Bot**）。 |
| **桌面端对外开关与成员/Token 管理 UI** | 普通 Bot 新增 `bot.externalAccess`（默认 `false`，与主 Bot 强互斥，按 Bot 异步加锁）；通过零跨包静态导入的本地 `edge-admin` RPC（基于 DSH 可信本机桌面传输标记 + 真实 `locked` 租约 `(access, epoch, serial)`）驱动桌面「设置 → 对外访问」与「Bot 设置」（`edge-cli` 同步保留）。 |

### 1.3 明确非目标（本阶段不做）

- 不保留也不维护网关网页中台（`src/web/`）、飞书应用/OAuth/卡片、Bark、Webhook 出站推送、SSE 推送流或 OpenAI 兼容接口。
- 不另起脱离 `dk-dsh-bots` 的独立服务，不按外部用户拆分长期记忆库，不阉割普通 Bot 的工具和权限预设。
- 暂不实现 A2A JSON-RPC 或飞书 `WSClient` 长连接纯机器人（归入 M3 按需增量扩展）。

---

## 2. 总体架构与三条核心数据流

### 2.1 四层架构图

```text
  [公网成员 Agent / AI 工作台]
  Claude Code / Codex / dsh / Cursor / Cherry Studio / OpenWebUI
  （极少数仅支持 stdio 的老客户端可经 npx mcp-remote 桥接）
                        │
                        │ POST /mcp  (Streamable HTTP JSON + Bearer dke_live_...)
                        │ GET  /v1/health
                        ▼ HTTPS 443 (Caddy + frps/frpc)
  ┌─────────────────────────────────────────────────────────────────────┐
  │ 127.0.0.1:17900  极简 MCP 网关 (packages/dk-dsh-edge-gateway/)      │
  │ - auth.js  : 用户级 Bearer 校验 / trustedProxy 真实 IP / 限流熔断     │
  │ - mcp.js   : MCP 2025-11-25 无状态 JSON（6 个一等工具）              │
  │ - runs.js  : 确定性 rootWorkId + stateVersion 合并 + 权威快照对账     │
  │ - store.js : gateway.sqlite v2（7 张活动表，含 idempotency_keys）    │
  │ - index.js : 先获 locked 租约再开库订阅 + 注册本地 edge-admin 控制器  │
  └──────────────────────────────────┬──────────────────────────────────┘
                                     │ ctx.inject(['dkBots']) (addonApiVersion: 2)
  ┌──────────────────────────────────▼──────────────────────────────────┐
  │ dk-dsh-bots 主包 (配置单一真相) + 本地 DSH 桌面端                    │
  │ - 普通 Bot 并行外部会话 (externalOwners / ext:<threadId>)            │
  │ - 独立换段与显式回滚 + session-follow 隔离 + 全工具写入与 sendUser 防绕行│
  │ - 原有桌面审批卡 (显示/授权分离 + 无重入锁提交顺序 + 权限/目录/技能同步)│
  │ - ask_user → 唯一 user_question 等待 → 外部 needs_input             │
  │ - coordination-db v5 (external_run_id + 执行态/外部态分离 + 唯一裁决) │
  │ - bot.externalAccess 开关 (按 Bot 锁 + 主 Bot 互斥 + sub 禁入主 Bot)  │
  │ - 本地 edge-admin RPC (可信本机桌面传输标记 + 桌面可视化管理 UI)      │
  └─────────────────────────────────────────────────────────────────────┘
```

### 2.2 核心流程一：双人并发同 Bot、独立换段回滚与精准级联取消

```text
小明 (Token A, thread_key="default") ──┐
                                       ├──▶ 网关单事务完成：先核当前授权 -> 查 idempotency_keys
小红 (Token B, thread_key="default") ──┘    -> 仅新 send 占配额(含 queued) -> 受 idx_runs_thread_active
                                            单活保护(冲突以 MCP isError 返业务码 409)
                                            -> 预分配 rootWorkId='w_ext_'+runId 写 runs(status='queued')
                                            -> 调 dkBots.sendExternalMessage({ runId, rootWorkId, ... })
                                               (宿主按 external_run_id=runId 幂等接单，严禁写 api_run_id)
                                                  │
  1. 跨线程在 dsh 中真并发，各自写独立 JSONL，共享同一份员工人设/技能/长期记忆
  2. 小明线程触发压缩/换段 -> threads.js / parts.js 走显式 liveThread.thread === 'external' 分支，
     原子切换 extThread 的 segments/sessionId 并递增 sessionEpoch，同步更新 works.session_id；
     失败回滚绝不落入桌面 else 分支，bot.sessionId 与小红线程毫发无损
  3. 小明调用 cancel_run({ runId, rootWorkId })（SID 仅作校验，宿主解析实时树）：
     - 若宿主尚未接单 -> 记录 runId 级取消墓碑拒绝迟到接单
     - 若已接单 -> 先条件置 stopping 并阻止该树一切领取/新建/写入/批准应用，
       废除未提交待决审批/配置单，按 root_work_id 快照级联停会话/子代理/后台作业/子 work；
       开机早期即扫描全部 stopping 外部根（不依赖 active_delivery_key 或网关在线）
       继续停止至确认全部执行停毕，才原子置 stopped 并释放单活锁
```

### 2.3 核心流程二：原有桌面审批卡闭环（含隐藏子 Bot）与 `ask_user` 外流

```text
外部会话 ses_ext_1 (小明, ext:thr_alice, rootWorkId=w_ext_1)
  │
  ├─▶ [A] 工具审批 (approval/request) / attach_capability / propose_bot_config
  │     1. approvals.js / tools.js 识别 externalOwners（根和子），挂对应外部 work（不挂 foreground、不伪造 taskId）
  │     2. propose_bot_config 绑定 { runId, rootWorkId, workId, threadId, sessionId, sessionEpoch, proposalId }
  │        并写入持久 waits (kind='approval', target_id='config_proposal:<id>', meta.kind='config_proposal')，
  │        开机清理排除 config_proposal，与重启清空的临时工具审批 (resume.js:804-849) 明确区分
  │     3. 管理员桌面显示层按 externalContext.rootBotId 投影至根入口 Bot 审批栏与全局 Inbox（注明子 Bot 名与线程），
  │        底层仍保留真实执行 botId、work、SID 与单一 approval.id（确保授权绝不误授给根 Bot）
  │     4. 派生外部态返回 waiting_approval（不改动正持有 claim 的执行态 works.status）
  │     5. 管理员点击「允许/拒绝」：
  │        - 统一按 Bot 串行队列调用锁内 updateBotUnlocked（消除非重入锁自等死锁）
  │        - 提交顺序：未提交变更前取消优先；已持久提交的变更不再回滚或重做，仅补结算不唤醒已取消根
  │        - 在 wait.meta/proposal 记录决定、目标版本与应用进度；提交前复验根非 stopping、epoch、对象与租约；
  │          密钥变更按实际目标值核对，结果未知转桌面核验
  │        - 变更落盘后：仅持久配置单写去重唤醒 inbox 并关 wait（工具审批保留单次 Promise 续跑，禁止双唤醒！）
  │        - 全量同步 permissions / extra-folders / bot-access-policy / roster / 技能提示缓存至 liveExternalSessionIds
  │        - 外部 proposal 严禁回退 foregroundAddress，精准唤醒 ext:thr_alice 续跑
  │
  └─▶ [B] 业务追问 (ask_user)
        1. 外部根会话不写桌面 state.questions，写入 waits (kind='user_question', target_id='question:<id>')
           （每 rootWorkId 强保证仅 1 个当前活跃问题，新问原子替代旧问）
        2. 派生外部态返回 needs_input（附 run_id, wait_id, version, question, options）
        3. 小明调 MCP answer_input({ run_id, wait_id, version, answer, idempotency_key })
           （不占新 send 配额）-> 网关持久化待定回执 -> 宿主校验归属/版本/根非 stopping
           -> 单事务写 (opId, payloadDigest) 入 waits.resolution_json + 关等待 + 写去重答案 inbox + 唤醒根
           -> 若跨库崩溃，重试凭 waits.resolution_json 补回执
```

### 2.4 核心流程三：`delegate_work` 路由隐藏普通子 Bot（执行态与终态分离）

```text
小明 (ext:thr_alice, rootWorkId=w_ext_1)
  │
  ▼ 1. 入口 Bot 在根 Work (kind='task', origin_kind='external', external_run_id=runId,
  │    api_run_id=NULL) 下调 delegate_work("代码审查 Bot", goal)
  │    - 严禁回退 ensureForegroundWorkForBot；严禁 deliver_to='user'
  │    - 建子与实际分发前均在角色稳定守卫内校验：目标存活、非主 Bot (!rt.isMain)、
  │      未删除/未升主、合法父子 call、根非 stopping；仅豁免普通子 Bot 的 externalAccess=false
  │    - 逐跳透传 origin_kind='external'、root_work_id=w_ext_1（仅根写 external_run_id，子项保持 NULL！）
  │    - 为隐藏普通子 Bot 分配独立外部子会话 ses_sub_1 (role='sub', threadId='sub:<childWorkId>')
  │    - request_id 去重分区为 ext:<threadId>:<rootWorkId>
  │
  ▼ 2. 首轮与续轮统一走 inbox -> ready -> claim -> dsh-adapter.js；
  │    通用出口 (DB:2884, 3541-3555, 3936-3946, dsh-adapter.js:4690-4697) 统一转交外部裁决器
  │
  ▼ 3. 分离「执行态 / 可唤醒」与「外部投影态 / 不可完成」：
  │    - works.status 忠实保留 claim/yield 语义（不向 running 强写审批投影）
  │    - “允许唤醒”与“禁止完成”分离：子项进入 paused/needs_verification、ask_back 或失败回报时，
  │      仍允许父项被唤醒处理通知（失败回报按 call 去重并在优先级计算前入库，不被等待吞掉），
  │      但完成谓词严格禁止 done
  │    - 最终答复 candidate 绑定 (claimToken, revision, consumedWakingSeq)；
  │      后续新到达的唤醒 inbox 或新增必要工作立即使旧答复失效，杜绝无新汇总时复用旧文本误结
  │    - 全部必需子项结案（或失败项已由根汇总消费）+ 最新水位未读 inbox=0 + 无在途 +
  │      无开放必需 waits (call/ask/approval/user_question/secret) + 有效最终答复
  │      -> 宿主事务内原子置 done + 固化 reply/cursor 快照 + 递增 external_state_version，提交后发事件
  │    - 根暂停 -> 投影 paused_verification（供桌面核验/取消）；不可恢复失败/空回复/超限重试 -> 确定置 failed
```

---

## 3. `dk-dsh-bots` 主包改造方案

所有行号均核实自 `main@c40a00c`（`0.0.74`）。桌面主窗口、群聊与内部协作语义保持兼容。

### 3.1 外部会话所有权、隔离宿主放行、独立换段回滚与 `session-follow.js`（修 v2.1 P0 #6）

| 文件 | 现网核实位置 | 改造内容 |
| :--- | :--- | :--- |
| [`src/host/store.js`](../../src/host/store.js) | `L1722` `taskOwners`；`L1772-1790` `isSessionRestorable`；`L1798-1869` `indexSessions`；`L1879-1885` `selfOf`/`isBotSession` | 1. 新增 `externalOwners = new Map()`（`sessionId -> { threadId, botId, callerId, threadKey, role: 'root' \| 'sub', rootWorkId, sessionEpoch, createdAt }`）与 `externalPastOwners = new Map()`；<br>2. 新增持久化索引 `state.externalSessions`（以 `threadId` 存 `{ botId, callerId, threadKey, role, rootWorkId, sessionId, sessionEpoch, segments?, createdAt, updatedAt, archivedAt? }`）；<br>3. `isSessionRestorable()`、`selfOf()`、`isBotSession()` 纳入活跃外部会话；`indexSessions()` 重建时校验 `sessionId` 冲突与归档态，禁止旧段导回主聊；限制单 Bot 外部线程数与单线程分段数，定期清理归档记录防 `state.json` 膨胀。 |
| [`src/host/bot-identity.js`](../../src/host/bot-identity.js) | `L6` `SESSION_KINDS`；`L65-245` `resolveSessionOwnership`/`liveSessionIds`/`ownershipSignature`/`resolveSession` | 1. `SESSION_KINDS` 新增 `'external'`；<br>2. `resolveSessionOwnership` 优先检查 `rt.externalOwners`（及 `externalPastOwners` 归入 `past` 时保留 `threadId`），返回 `{ kind: 'external', botId, roomId: undefined, threadId, externalRole, rootWorkId }`；<br>3. `resolveSession` 将 `'external'` 映射为 `profile: 'standard'`，复用同一 Bot 人设、技能与统一长期记忆；<br>4. `liveSessionIds` 与 `ownershipSignature` 纳入 `rt.externalOwners`。 |
| [`src/host/services.js`](../../src/host/services.js) | `L112-115` `ownsBotJournal` | 将 `rt.externalOwners` 与 `rt.externalPastOwners` 纳入 `ownsBotJournal`，确保隔离宿主放行合法外部会话日志读写，同时将「日志读取权」、「直接发送权」与「桌面跟随权」彻底拆开。 |
| [`src/host/session-follow.js`](../../src/host/session-follow.js) | `L125-149` `requireGenericRead` | 与 `hiddenRoomMember` 并列增加外部会话拦截：**拒绝**外部当前段（`rt.externalOwners`）、外部旧段（`rt.externalPastOwners`）以及父会话为外部的子代理（`header.parentSession` 命中外部），防止通用会话跟随旁路漏读外部对话。 |
| [`src/host/channel.js`](../../src/host/channel.js) | `L1829-1842, 1925-1937, 2052-2073, 2764-2778, 2899-2918` | 1. `resolveSendTarget` 对 `externalOwners` 原样返回；对 `externalPastOwners` 仅解析至**本线程**当前活跃 `sessionId`（已归档/失效 fail-closed 拒绝，绝不回退 `rt.chatOf(botId)`）；<br>2. **封禁通用 `sendUser` 绕行（A2）**：通用用户发送入口（`sessionController.prompt`）收到任何外部当前段、旧段或子 SID 时**一律拒绝直接 prompt**，外部会话仅允许通过已校验的宿主调度路径（`inbox → ready → claim → dsh-adapter.js`）投递，避免绕开单活与 `stopping` 检查。 |
| [`src/host/threads.js`](../../src/host/threads.js) | `L29-53` `threadOf`/`threadOfPart`/`threadCurrent`/`threadCurrentOfPart`；`L105-117` `pushThreadPart`；`L160-194`；`L280-380` | 显式接收 `externalSessions` / `rt` 上下文查找，返回 `{ thread: 'external', threadId, segments }`（**绝不落入 `bot.tasks` 或 `current`**）；新增 `externalAddress(threadId)`（`ext:<threadId>`），换段后始终指向当前活跃段，归档/失效返 `undefined`，绝不回退 `foregroundAddress(botId)`。 |
| [`src/host/parts.js`](../../src/host/parts.js) | `L1004-1011, 3122-3166, 4091-4111, 5006-5008, 5485-5486, 5598-5608, 5727-5735, 5784-5805, 6261-6263` | 补齐 `external` 线程的 `placeOf`（带 `{ botId, externalThreadId }`，不标 `'current'`）、`partsOfThread`、`threadTargetOf`、`heldBack` 恢复及暂存/失败处理；**回滚快照显式新增 `liveThread?.thread === 'external'` 分支**，单独快照并回滚 `extThread.segments`、`extThread.sessionId`、`extThread.sessionEpoch` 与 `works.session_id` 绑定，**绝不落入 `else` 分支覆盖桌面 `bot.segments`/`bot.sessionId`**。 |
| [`src/host/delivery.js`](../../src/host/delivery.js) / [`src/host/dsh-adapter.js`](../../src/host/dsh-adapter.js) / [`src/host/resume.js`](../../src/host/resume.js) | `delivery.js:295-420`；`dsh-adapter.js:3708-3712, 3881-3913, 4655-4668, 4690-4697, 5524-5528`；`resume.js:1022-1029, 1099-1117, 1158-1167, 1224-1237` | 1. `delivery.js` 纳入 `parsed.kind === 'external'` 归属校验；外部链传入显式 SID 时亦须校验归属并禁止失败回退旧 SID 或主前台；<br>2. `resume.js` / `dsh-adapter.js` 在 `pendingSessionBind` 恢复前核对外部归属，解析失败直接隔离/失败该外部 work，**绝不绑定主聊或复用失效 SID**；<br>3. `dsh-adapter.js` 异步激活完成后、`await` 后实际发送前均校验自身及祖先根非 `stopping`；<br>4. 区分单线程故障与全局故障，不按 Bot 清空无关外部线程队列；归档前先拒新并级联取消在途。 |

### 3.2 原有桌面审批卡闭环、提交顺序、`ask_user` 与显示/授权分离（修 A5 + B5 + P1 #11）

| 文件 | 现网核实位置 | 改造内容 |
| :--- | :--- | :--- |
| [`src/host/approvals.js`](../../src/host/approvals.js)、[`src/host/inbox.js`](../../src/host/inbox.js)、[`src/client/approval-match.js`](../../src/client/approval-match.js)、[`src/client/request-registry.js`](../../src/client/request-registry.js)、[`src/client/header.js`](../../src/client/header.js)、[`src/client/mark.js`](../../src/client/mark.js)、[`src/client/inbox.js`](../../src/client/inbox.js)、[`src/client/approval-card.js`](../../src/client/approval-card.js) | `approvals.js:207-245, 432-505, 583, 687-707, 732-805, 878-908, 965-1002`；`approval-match.js:176-183`；`request-registry.js:235-236`；`header.js:295-307`；`mark.js:65-67`；`host/inbox.js:90-109`；`client/inbox.js:77, 166-193` | 1. **`ownerAt` / `coordWorkOf` / 反向归属校验**：识别 `rt.externalOwners`（根和子），优先绑定对应外部 `work`（绝不绑定 `foreground` work、**绝不伪造 `taskId`**）；`approvals.js:473-505, 781-805, 965-1002` 反向归属同时核对 `externalOwners`、线程、`sessionEpoch` 与活跃 `work`，拒绝旧段；<br>2. **显示归属与实际授权分离（B5）**：底层保留真实执行 `botId`、`workId`、`sessionId` 与单一 `approval.id`（保证一次批准仅授予实际执行子 Bot，绝不误授根 Bot）；桌面显示层统一在 `approval-match.js`、`request-registry.js`、`header.js`、`mark.js`、`host/inbox.js`、`client/inbox.js` 按 `externalContext.rootBotId` 投影去重并注明 `subBotName`、成员名与线程徽标；<br>3. **只读视图防污染（B5）**：[`src/host/channel.js`](../../src/host/channel.js) `L293-346` 只读任务合并排除 `origin_kind = 'external'`；`approvals.js:878-908` 通用只读审批视图排除 `meta.kind === 'config_proposal'`，确保只读窗口无虚构任务或空白卡片；<br>4. **单次 Promise 续跑（A5）**：实时工具审批保持原有单次内存 Promise 续跑，**禁止**叠加额外异步 `inbox` 唤醒造成双续跑；审批开启/结案事务内通知外显版本递增与状态投影。 |
| [`src/host/tools.js`](../../src/host/tools.js)、[`src/host/channel.js`](../../src/host/channel.js)、[`src/host/resume.js`](../../src/host/resume.js)、[`src/client/config-proposal-card.js`](../../src/client/config-proposal-card.js) | `tools.js:217-230, 2177-2315, 4315-4410, 4532-4542`；`channel.js:731-765, 836-865, 897-918`；`resume.js:804-849`；`config-proposal-card.js:211-226` | 1. **`propose_bot_config` 绑定与持久等待**：放开外部根会话（子会话照旧回报父会话），持久化绑定 `{ runId, rootWorkId, workId, threadId, sessionId, sessionEpoch, proposalId, logicalAddress: ext:<threadId> }`；写入持久 `waits` 行（`kind='approval'`, `target_id='config_proposal:<id>'`, `meta.kind='config_proposal'`），**`resume.js:804-849` 开机清理显式跳过 `meta.kind === 'config_proposal'`**；<br>2. **消除非重入锁死锁与明确提交顺序（A5）**：抽出锁内 `updateBotUnlocked`，供 `updateBot` 与 `applyConfigProposalAnswer` 在同一按 Bot 串行队列内调用；**未提交配置/密钥变更前，取消优先**（标 `cancelled`/`expired` 并关 `wait`）；**已持久提交后，取消不回滚亦不重做**，仅补结算关 `wait` 且不唤醒已取消根；<br>3. **跨库崩溃可对账（A5）**：在 `wait.meta`/proposal 记录决定、目标版本与应用进度；持久提交前复验根非 `stopping`、`sessionEpoch`、目标 Bot 与写租约；涉及密钥时按实际目标值核对，结果未知转桌面核验；开机补齐单边记录（已应用只做去重 `inbox` + 关 `wait`）；过期、撤销、换段均须结清或显式迁移对应等待；外部 proposal 严禁回退 `foregroundAddress`；<br>4. `confirmCapabilityChange` / `attach_capability`（`tools.js:4344-4359, 4532-4542`）审批返回后、实际写入前再次复验根非 `stopping`、`sessionEpoch` 与写租约。 |
| [`src/host/tools.js`](../../src/host/tools.js)（`ask_user`） | `tools.js:2340-2410`；`coordination-db.js:507-525, 1957-1988` | 外部根会话调用 `ask_user` **不写桌面 `state.questions`**，写入 `waits (kind='user_question', target_id='question:<id>')`（强保非空 `target_id`、按问题 ID 唯一，每 `rootWorkId` 最多 1 个活跃问题，新问原子替代旧问）；`answerExternalQuestion({ runId, rootWorkId, waitId, version, callerId, answer, opId, payloadDigest })` 校验归属/版本/根非 `stopping`，在 `coordination-db` **单事务内将 `{ opId, payloadDigest }` 写入 `waits.resolution_json`**、关闭等待、写去重答案 `inbox` 并唤醒根（跨库崩溃重试凭 `resolution_json` 补回执，见 §4.3）。 |
| **全量权限/目录/技能/缓存同步（P1 #11 / B5）** | [`src/host/permissions.js`](../../src/host/permissions.js) `L72-160, 372-378, 462-468`；[`src/host/extra-folders.js`](../../src/host/extra-folders.js) `L43-52, 253-280`；[`src/host/bot-access-policy.js`](../../src/host/bot-access-policy.js) `L553-580`；[`src/host/roster.js`](../../src/host/roster.js) `L892-907`；[`src/host/parts.js`](../../src/host/parts.js) `L6623-6628` | 提供统一 `liveExternalSessionIds(rt, botId)` 枚举；同步覆盖权限预设、永久目录批准（`extra-folders.js` 反向归属校验同步纳入 live `externalOwners` + 线程 + `epoch` + 活跃 `work` 并排除旧段）、工具/MCP 策略、技能与提示缓存。注明 `yieldRoomTurn`（`groups.js:7343`）仅用于群等待者、`movePendingCards`（`parts.js:5465-5476`）不搬配置单或工具审批，确保原调用与换段后回流分离。 |

### 3.3 跨根工具全量写入隔离与 `stopping` 全路径恢复（修 A2 + A3）

| 文件 | 现网核实位置 | 改造内容 |
| :--- | :--- | :--- |
| [`src/host/groups.js`](../../src/host/groups.js) & [`src/host/chat-index.js`](../../src/host/chat-index.js) | `groups.js:9465-9610, 9740-9780` | `read_own_chat` 外部会话禁传 `group`/`task`，`overview` 隐藏全 Bot 任务标题与群，检索/分页/工具召回仅限本线程 `segments` 交集；`read_group_chat` 外部会话（含子会话）一律拒绝。 |
| [`src/host/tools.js`](../../src/host/tools.js)、[`src/host/handoffs.js`](../../src/host/handoffs.js)、[`src/host/roster.js`](../../src/host/roster.js)、[`src/host/turns.js`](../../src/host/turns.js) | `tools.js:432-500, 605-609, 648-665, 755-763, 1011-1026, 1239-1257, 1317-1346, 1435-1465, 1640-1658, 2020-2038, 2056-2098`；`handoffs.js:935-954, 1386-1406, 1451-1508, 2084-2117`；`roster.js:913-922`；`turns.js:1520-1600, 1951-1966` | 1. **统一执行上下文（A2）**：所有团队工具从执行上下文取得 `(workId, rootWorkId, threadId, sessionEpoch)`；<br>2. **`list_bots` 与回执过滤**：外部会话调用时仅展示同 `rootWorkId` 的活动文本、工具目标与任务标题；<br>3. **写路径严格父子核验（A2）**：`ask_back` 要求本轮正执行该 child；`answer_work`（涵盖显式引用、当前 `askWork` 与按 `sender.id` 推断三条路径）及 `cancel_work` 在查询与写事务内双检同 `rootWorkId`、直接父子 `call`/`wait` 关系且根非 `stopping`；<br>4. **封群与前台备注旁路（A2）**：外部会话（根或子）**拒绝调用 `post_to_group`**（禁发送与 `report_back`）；`update_bot` 修改人设/角色时禁止向前台主聊写备注（`roster.js:913-922`）；`cancel_work` 备注与 `note_bot` 严禁指向 `foregroundAddress`；<br>5. **去重隔离**：`scanDuplicateAdmission` 双向排除异根/非外部工作，跳过桌面主聊实时输入扫描；无协调库时 fail-closed 禁止降级投递；<br>6. **精准级联取消与 `stopping` 全路径恢复（A3）**：抽出 `stopSession(sessionId)` 与 `cancelExternalRun({ runId, rootWorkId, expectedSessionId? })`（SID 仅作校验，由宿主解析实时树；未接单先落 `runId` 级取消墓碑拒迟到接单）。**在开机任何分发/补队/孤儿清理之前**，按 `origin_kind='external' AND status='stopping'` 全量扫描恢复停止意图（不依赖 `active_delivery_key` 或网关在线）；在 `DB:2853-2892`（`reconcileDeliveryStatus`）、`DB:1070-1072`（`listInterruptedWorks`）、`DB:2374-2385`（`claimReady`）、`DB:4486-4545`（补队与唤醒）、`DB:3541-3555`、`DB:3912-3947`（`stopWork`）、`resume.js:1022-1029, 1099-1117, 1158-1167, 1224-1237`、`dsh-adapter.js:3881-3913, 4690-4697` 统一加祖先 `stopping` 守卫并交外部裁决器收敛，确认停毕后才置 `stopped`。桌面 `cancel`/`abandon`（`channel.js:1498-1508`）亦走同一路径。 |

### 3.4 `coordination-db` 显式 v4→v5 迁移、独立 `external_run_id` 与状态分离（修 A1/A3/A4 + B4）

1. **显式 `SCHEMA_VERSION = 5` 迁移顺序（[`src/host/coordination-db.js`](../../src/host/coordination-db.js) `L33, 262, 376-458, 884-905, 1073-1078, 1607-1625, 2021-2048`）**
   - 现有 `SCHEMA_VERSION = 4` 老库不再执行 `SCHEMA_SQL`；**新库与旧库一律严格按「先幂等增列 → 回填 → 后统一建 v5 索引」顺序执行**，**绝不**把引用 v5 新列的索引放进增列前的 `SCHEMA_SQL` 首段：
     - `works` 幂等增列（`PRAGMA table_info(works)`）：`external_run_id TEXT`、`external_state_version INTEGER NOT NULL DEFAULT 0`、`external_reply_version INTEGER NOT NULL DEFAULT 0`、`external_reply_meta_json TEXT`（记录产生候选回复的 `claimToken`、`revision`、`consumedWakingSeq`）；
     - `calls` 幂等增列（`PRAGMA table_info(calls)`）：`root_work_id TEXT`（仅对 `origin_kind = 'external'` 链路校验两端同根并回填，**保留既有 `foreground → task` 旧语义不变**），同步在 `calls.meta_json` 记录外部上下文；
     - 同步更新 `DB:262, 1073-1078, 1607-1625, 2021-2048` 的行映射、写入与读取语句；
     - 列就绪后统一创建索引：
       ```sql
       CREATE UNIQUE INDEX IF NOT EXISTS idx_works_external_run_id
         ON works (external_run_id)
         WHERE external_run_id IS NOT NULL;
       CREATE UNIQUE INDEX IF NOT EXISTS idx_works_external_active
         ON works (logical_address)
         WHERE origin_kind = 'external' AND status NOT IN ('done', 'failed', 'stopped');
       CREATE INDEX IF NOT EXISTS idx_calls_root_work
         ON calls (root_work_id)
         WHERE root_work_id IS NOT NULL;
       ```
   - **仅外部根写 `external_run_id`（B4）**：子工作 `external_run_id` 必须保持 `NULL`（经 `root_work_id` 联根，避免 1 个 Run 派 2 个子项触发唯一冲突）；外部根幂等接单重放复核 `(callerId, botId, threadId, requestId)` 一致。
   - **严禁写 `works.api_run_id`**：使 `DB:4486-4530` 基于 `w.api_run_id IS NULL` 的恢复循环原生覆盖外部根（但须同时受 §3.3 祖先 `stopping` 守卫约束）；API 专有排除改为判断 `origin_kind = 'api'`。

2. **隐藏普通子 Bot 准入（逐跳严禁主 Bot，A1）**
   - 外部委派（[`src/host/handoffs.js`](../../src/host/handoffs.js) `L736-746, 1110-1234`、[`src/host/tools.js`](../../src/host/tools.js) `L877-917, 1112-1145, 1198-1218`、[`src/host/builtin-packs.js`](../../src/host/builtin-packs.js) `L3-25`）严禁回退 `ensureForegroundWorkForBot`、严禁 `deliver_to: 'user'`；
   - **`sub` 仅豁免普通 Bot 的 `externalAccess === false`，绝不豁免主 Bot 边界**：建子与实际分发前在角色稳定守卫内双检目标存活、**`!rt.isMain(target.id)`**、未删除/未升主、合法父子 `call` 与根可执行；任何一跳指向主 Bot 一律拒绝；
   - 动态分配独立外部子会话（`role: 'sub'`, `threadId: 'sub:' + childWorkId`, `logical_address: 'ext:sub:' + childWorkId`），`request_id` 分区为 `ext:<threadId>:<rootWorkId>`。

3. **执行态与外部投影态分离 + 唯一终态裁决 + 回复新鲜度绑定（A4 + B1）**
   - **执行态与外部投影态分离**：`works.status` 忠实保留 `claim`/`yield` 语义（`queued`/`running`/`waiting`/`paused`/`needs_verification`/`stopping`/`done`/`failed`/`stopped`），**绝不把 `waiting_approval` 强写进正持有 `claim` 的 `works.status`**；用户可见外部态（`queued`/`running`/`delegating`/`waiting_approval`/`needs_input`/`paused_verification`/`stopping`/`completed`/`failed`/`stopped`）由 `evaluateExternalRootTransition` 从整树实时派生投影。
   - **“允许唤醒”与“禁止完成”分离**：调整 `DB:1167-1186, 1395-1399, 1427-1508, 3992-4005`——当必需子项进入 `paused`/`needs_verification`、`ask_back` 或失败回报时，**允许父项被唤醒消费通知**（失败回报按 `call_id` 去重并在优先级计算前入库，避免被等待吞掉）；但**完成谓词严格禁止 `done`** 只要整树存在任一 `paused`/`needs_verification`/活跃子项或开放必需等待（`call`/`ask`/`approval`/`user_question`/`secret`）。
   - **确定性出口**：根自身 `needs_verification` 投影 `paused_verification` 并暴露桌面核验/取消入口；不可恢复失败、空回复、超重试上限均确定置 `failed`；取消收敛后置 `stopped`。
   - **最终答复新鲜度绑定**：`external_reply_text` / `external_reply_version` 绑定 `(claimToken, revision, consumedWakingSeq)`；任何后到的唤醒 `inbox`（子结果、失败回报、答案）或新增必要工作立即使旧候选回复失效——后续轮若仅 ACK 而未生成新最终汇总答复，**绝不可复用旧回复结算 `done`**。
   - **统一版本号**：宿主事务内每次外显状态变化（`running`/`delegating`/`waiting_approval`/`needs_input`/`paused_verification`/`stopping`/`done`/`failed`/`stopped`）均递增 `works.external_state_version`。

### 3.5 `dkBots` v2 门面、公开租约入口与宿主前置拒旧插件（修 B1/B3 + v2.1 P0 #9）

- `dkBots` 导出 `apiVersion: 2` 及完整契约：
  - `ensureLoaded()` / `acquireWriteLease()`（先 `await rt.load()`，再返回 `teamWriteLease()`）；
  - `getWriteLease()` / `assertWriteLease(lease)`（直连 [`src/host/store.js`](../../src/host/store.js) `L1635-1690`，租约变化通知比较 `(access, epoch, serial)` 而非仅布尔 `writable`）；
  - `sendExternalMessage({ runId, rootWorkId, threadId, botId, callerId, requestId, text, images?, mode? })`（按 `external_run_id = runId` 幂等，若命中 `runId` 取消墓碑直接拒收）；
  - `answerExternalQuestion({ runId, rootWorkId, waitId, version, callerId, answer, opId, payloadDigest })`；
  - `cancelExternalRun({ runId, rootWorkId, expectedSessionId? })`；
  - `getExternalRunSnapshots(runIds)` / `listExternalRunsUpdatedSince(cursor)`（权威快照含主体、根、当前线程、物理 `rootSessionId`/`rootSessionEpoch`、`stateVersion`、问题版本、审批摘要、状态映射 `done → completed` 以及固化的终态回复/错误）；
  - `ensureExternalThread` / `listExternalThreads` / `archiveExternalThread` / `listMessagesAfter`（按 `threadId`）；
  - `registerEdgeAdmin(controller)`（返回注销句柄）。
- **宿主前置拒绝旧版网关插件**：[`src/host/bots-service.js`](../../src/host/bots-service.js)（`L1383-1406, L1487-1497`）保留已有路径与符号链接安全校验，并在调用 `loadedMod.apply()` **之前**同时检查 `loadedMod.addonApiVersion === 2` 及安装清单版本，拒绝旧版 v1 插件；升级安装改用版本化目录（`addon/releases/<sig>/` + 原子指针），与 `bin/edge-addon.mjs`、`edge-cli` 同步；删除 `EDGE_SKILLS = ['setup-edge-feishu']`（`bots-service.js:1334-1377, 1539`）与 [`src/host/skills/setup-edge-feishu/SKILL.md`](../../src/host/skills/setup-edge-feishu/SKILL.md)。

### 3.6 普通 Bot 对外开关（`bot.externalAccess`）与可信本机 `edge-admin`（修 A1 + B3）

#### A1. `bot.externalAccess` 强不变式、按 Bot 锁与先封参与资格

- **字段与锁**：[`src/host/store.js`](../../src/host/store.js) 与 [`src/host/roster.js`](../../src/host/roster.js)（`L405-409, 639-669, 769-784, 872-881, 1849-1891`）引入 `bot.externalAccess`（布尔，默认 `false`）；`createBot` / `updateBot` / `setMain` / `deleteBot` 共享同一按 Bot 异步串行队列（内部调用锁内 `updateBotUnlocked` 防自等死锁）；`createBot` 同时校验 `main` 与 `isMain` 别名禁与 `externalAccess: true` 共存；`updateBot` 采用条件回滚；`duplicateBot` 强制副本 `externalAccess = false`。
- **先封资格再枚举树**：
  - `role: 'root'` 要求 `bot.externalAccess === true && !rt.isMain(bot.id)` + 网关授权；
  - `role: 'sub'` 仅豁免普通 Bot 的 `externalAccess === false`，**逐跳严禁主 Bot**；
  - 关闭 `externalAccess` 时先在锁内落盘关入口，再仅取消以该 Bot 为 `root` 的活跃外部 Run；**升主或删除**时先在锁内关闭参与资格（阻止新树再次委派进入），再按 `works.bot_id` 反查全部参与 `root_work_id` 显式取消/结算。
- **桌面 UI 落点**：[`src/client/create-bot.js`](../../src/client/create-bot.js)（`L341-347`）、[`src/client/bot-settings.js`](../../src/client/bot-settings.js)、侧栏「对外」角标。

#### A2. 可信本机桌面传输、`locked` 写租约与包边界（A1 + B3）

- **零跨包静态导入（满足 [`test/package-boundaries.test.js`](../../test/package-boundaries.test.js)）**：`src/` 绝不导入 `packages/dk-dsh-edge-gateway`；网关持真实 `locked` 租约后通过 `dkBots.registerEdgeAdmin(controller)` 注册本地控制器。
- **可信本机桌面传输（禁用单独同源 `isLocalWorkerRequest` 判定）**：
  - [`src/host/channel.js`](../../src/host/channel.js)（`L23-49, 1288-1311, 1477-1495, 3203-3220`）与 [`src/host/workers.js`](../../src/host/workers.js)（`L12-17`）：不再仅凭同源 `isLocalWorkerRequest`（已实测非回环同源浏览器头会通过）放行管理操作；**必须由 DSH 经过验证的本机桌面传输产生可信标记**（绝不由 Cookie 格式、`Host` 或普通同源推导），Fetch 层与 handler 双检，缺失标记、转发代理头、`remote === true`、非回环来源一律返 `403`。
  - **同一检查同时保护 `create-bot` 与 `update-bot`（`channel.js:1477-1495`）** 凡携带或修改 `externalAccess` 字段的请求，并在 `create-bot` 显式提取该字段。
- **真实 `locked` 写租约生命周期（B3）**：
  - 网关须先 `await backend.ensureLoaded()` 再调用 `backend.acquireWriteLease()`，**仅当 `lease.access === 'locked'`**（拒 `'unlocked'` / 锁损坏）时开库、订阅、监听与注册控制器；**重构 `packages/dk-dsh-edge-gateway/index.js` 与 `src/server.js`，严禁在 `createEdgeGatewayServer` 构造函数中提前开库或订阅**。
  - 租约变化监听比较 **`(access, epoch, serial)`**；失锁或代次变化立即令旧代失效、撤销控制器、取消事件订阅、终止在途短等待并完整关闭资源与 DB 句柄，待新租约取得后才重建。每次异步写前断言原租约。统一 RPC 入口把 `ELOCKLOST` / `bot/read-only` 映射为 `{ available: false, reason }`。`edge-cli` 写库遵守 SQLite `BEGIN IMMEDIATE` 迁移锁。
- **本地 RPC 与桌面 UI**：`edge-admin-status`、`edge-admin-config-update`（校验 HTTPS `publicBaseUrl`）、`edge-admin-users-list|save|toggle`、`edge-admin-tokens-list|create|revoke`（明文 `dke_live_...` 仅单次响应返回，永不落盘明文、永不二次回显）、`edge-admin-grants-list|set`（仅对 `externalAccess === true && !isMain` Bot 开放）、`edge-admin-connect-info`、`edge-admin-threads-list` / `edge-admin-run-cancel`。桌面 [`src/client/settings.js`](../../src/client/settings.js) 新增「对外访问」页（规划文件 `src/client/external-access-page.js`）及 `src/client/locales/*` 文案。

---

## 4. `packages/dk-dsh-edge-gateway` 极简无头 MCP 改造

### 4.1 彻底删除清单（从空路由表白名单重建）

- **直接删除文件**：
  - `packages/dk-dsh-edge-gateway/src/web/*`（全部 8 个网页中台文件）
  - `packages/dk-dsh-edge-gateway/test/edge-markdown.test.js`
  - `packages/dk-dsh-edge-gateway/src/push.js`
  - `packages/dk-dsh-edge-gateway/test/edge-push.test.js`
  - [`src/host/skills/setup-edge-feishu/SKILL.md`](../../src/host/skills/setup-edge-feishu/SKILL.md)
- **从空路由表仅注册 `GET /v1/health` 与 `POST /mcp`**，彻底移除：静态 Web 服务、`/v1/ui-kit`、`/v1/auth/config`、飞书 OAuth/Cookie/CSRF/免登/卡片推送（含 `src/auth.js:140-170` Cookie 优先逻辑）、Bark、Webhook、`/v1/sync`、`/v1/bots/:id/turns`、`/v1/bots/:id/messages`、`/v1/bots/:id/new-part`、`/v1/bots/:id/settings|capabilities|memory|schedules`、`/v1/runs/:runId`、`/v1/runs/:runId/cancel`（含旧 `src/runs.js:264` 的 `stopBot` 调用）、`/v1/push/target`、`bot_owners` 建删改 Bot 逻辑。
- **同步清理**：
  - [`packages/dk-dsh-edge-gateway/package.json`](../../packages/dk-dsh-edge-gateway/package.json)（更新 `description`/`keywords`/`exports`）
  - [`packages/dk-dsh-edge-gateway/README.md`](../../packages/dk-dsh-edge-gateway/README.md)（L3/19/31 去除旧网页与推送指引，改为 Remote MCP 指南）
  - [`docs/agents/push-rules.md`](../agents/push-rules.md)（清理已删文件与飞书/Bark 误报正则）
  - `bin/edge-addon.mjs`（旧配置白名单过滤废弃字段 + 版本化目录安装）
  - `bin/edge-cli.mjs`（仅保留 `user`/`token`/`grant`/`thread`/`connect-info`/`status`/`enable`/`disable`）
  - `src/demo-server.mjs`（改为本地 MCP 演示脚本）

### 4.2 极简 `gateway.sqlite` v2 DDL（7 张活动表，含 `idempotency_keys`）与旧库识别迁移（修 B2）

当前鉴权为**用户级授权** + 无盐 SHA-256 Token 哈希（兼容现网 [`packages/dk-dsh-edge-gateway/src/store.js`](../../packages/dk-dsh-edge-gateway/src/store.js)，不夸大为 Token 级 scope）。

```sql
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  rate_limit_per_min INTEGER NOT NULL DEFAULT 30,
  daily_quota INTEGER NOT NULL DEFAULT 200,
  max_concurrent_runs INTEGER NOT NULL DEFAULT 4,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS tokens (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  label TEXT NOT NULL DEFAULT '',
  token_hash TEXT NOT NULL UNIQUE,
  token_prefix TEXT NOT NULL,
  revoked_at INTEGER,
  last_used_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tokens_user ON tokens(user_id);

CREATE TABLE IF NOT EXISTS bot_grants (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  bot_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, bot_id)
);
CREATE INDEX IF NOT EXISTS idx_bot_grants_bot ON bot_grants(bot_id);

CREATE TABLE IF NOT EXISTS threads (
  thread_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  bot_id TEXT NOT NULL,
  thread_key TEXT NOT NULL DEFAULT 'default',
  session_id TEXT,
  session_epoch INTEGER NOT NULL DEFAULT 0,
  logical_address TEXT NOT NULL,         -- ext:<thread_id>
  title TEXT NOT NULL DEFAULT '',
  last_seq INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  archived_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_threads_active_key
  ON threads (user_id, bot_id, thread_key)
  WHERE archived_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_threads_session ON threads(session_id) WHERE session_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_threads_user_updated ON threads(user_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS runs (
  run_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  bot_id TEXT NOT NULL,
  bot_name TEXT NOT NULL DEFAULT '',
  thread_id TEXT REFERENCES threads(thread_id) ON DELETE SET NULL,
  root_work_id TEXT,
  session_id TEXT,
  session_epoch INTEGER,
  request_id TEXT NOT NULL UNIQUE,
  turn INTEGER,
  state_version INTEGER NOT NULL DEFAULT 0,
  legacy_readonly INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK (status IN (
    'queued', 'running', 'delegating', 'waiting_approval', 'needs_input',
    'paused_verification', 'stopping', 'completed', 'failed', 'stopped', 'waiting_human'
  )),
  needs_input_json TEXT,
  approval_summary_json TEXT,
  reply_text TEXT NOT NULL DEFAULT '',
  cursor TEXT,
  error_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_runs_thread_active
  ON runs (thread_id)
  WHERE thread_id IS NOT NULL AND legacy_readonly = 0
    AND status IN ('queued', 'running', 'delegating', 'waiting_approval', 'needs_input', 'paused_verification', 'stopping');
CREATE INDEX IF NOT EXISTS idx_runs_user_created ON runs(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_runs_root_work ON runs(root_work_id) WHERE root_work_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS idempotency_keys (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  scope TEXT NOT NULL,                   -- send_message | answer_input
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'settled')),
  resource_id TEXT,                      -- run_id / wait_id
  response_status INTEGER,               -- pending 期间可为 NULL
  response_json TEXT,                    -- pending 期间可为 NULL
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, scope, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_idem_expires ON idempotency_keys(expires_at);

CREATE TABLE IF NOT EXISTS audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  user_id TEXT,
  token_id TEXT,
  ip TEXT,
  method TEXT NOT NULL,
  path TEXT NOT NULL,
  status INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL
);
```

**版本化迁移（`PRAGMA user_version` + `sqlite_master` 识别真实 `user_version = 0` 旧库，修 B2）**：
1. 仅在持真实 `locked` 租约的单写者（或受 SQLite `BEGIN IMMEDIATE` 互斥保护的 CLI）执行；在 `BEGIN IMMEDIATE` 内同时读取 `PRAGMA user_version` 与 `sqlite_master`：
   - **新空库**（`user_version = 0` 且无旧 `users`/`runs` 表）→ 直接建上述 7 张活动表与索引并写 `user_version = 2`；
   - **真实旧库**（`user_version IN (0, 1)` 且存在旧表——实测基线 `src/store.js:57-173` 未设 `user_version`，即 `0`）→ 执行迁移；
   - **已升级 v2** → 跳过；
   - **`user_version > 2`** → fail-closed 拒写并明确报错。
2. 无损保留 `users` 与 `tokens`（含 `revoked_at` 与 SHA-256 哈希）；`bot_grants` 去除旧 `shared` 依赖作为全量隔离外部授权。
3. **先重建 `runs` 表再建新索引**：处理历史重复 `request_id`（加唯一后缀）、处理超出新 CHECK 的历史状态（映射保留或明确报错中止），置 `thread_id = NULL` 与 `legacy_readonly = 1`；历史 `push_targets` / `web_sessions` / `bot_owners` 保留只读弃用（不计入 7 张活动表），不再加载或触发任何出站推送。
4. 运行 `PRAGMA foreign_key_check` 通过后写入 `PRAGMA user_version = 2` 并 `COMMIT`。
5. **所有 MCP 读写、`get_run`、`cancel_run`、对账与活动并发计数一律强制 `legacy_readonly = 0` 且绑定有效的本人 `thread_id`、`bot_id`、`root_work_id`**。

### 4.3 跨库绑定、状态版本合并、崩溃补回执与短等复核（修 B1/B3）

- **先订阅再快照合并**：网关启动/重获租约时先订阅宿主事件，再调 `getExternalRunSnapshots` 校正所有 `legacy_readonly = 0` 的非终态 `runs`（覆盖首次绑定无 SID、换段变 SID、子审批带 `subActor`、乱序版本缺口及离线终态）；`get_run` 发现版本缺口亦触发在线按需补读。事件携带根 `(runId, rootWorkId, stateVersion, rootSessionId, rootSessionEpoch)`，`subActor` 单独列示；`stateVersion` 递增合并，终态（`completed`/`failed`/`stopped`）均固化快照。
- **未送达 `queued` 与孤儿 `stopping` 收敛**：`queued` 仅在宿主明确查无且旧请求已失效后标 `failed` 并更新回执；`stopping` 持续交由宿主确认全部执行停止后再置 `stopped`。
- **分离 `send_message` 与 `answer_input` 配额及幂等（B1）**：
  - 仅新 `send_message` 占用每日/并发配额（确保满额用户仍可回答 `needs_input`）；
  - 规范化 `payload_hash`：`send_message` 覆盖 `(botId, normalizedThreadKey, text)`，`answer_input` 覆盖 `(runId, waitId, version, answer)`；
  - 重放顺序：**先核当前授权（用户启用/Token 未吊销/Bot 授权/`externalAccess && !isMain`）→ 再查 `idempotency_keys`（同键异载返业务码 `409`）→ 再校验问题版本**；
  - 回答时网关先在事务内持久化 `status='pending'` 回执占位，宿主在关等待同一事务内将 `(opId, payloadDigest)` 写入 `waits.resolution_json`；若宿主已应用而网关崩溃未落回执，重试时凭 `resolution_json` 无损补齐回执（无需第 8 张表）。
- **短等结束前二次复核资格（B3）**：`send_message` 短等期间若管理员通过 CLI 或桌面撤销 Token、停用成员、撤授权或关开关，返回回复正文/历史前必须再次复核资格（仅拒返回内容，不擅自扩大成取消他人共享任务）。支持 `trustedProxy` 读取真实客户端 IP 防反代连坐熔断。

---

## 5. 对外协议契约：极简 Remote MCP（`src/mcp.js`，对齐 MCP 2025-11-25）

公网 `17900` 端口**从空路由表仅暴露 2 个 HTTP 端点**：
- `GET /v1/health`（无鉴权）：仅返回 `{ "ok": true, "writable": true }`
- `POST /mcp`（强制 `Authorization: Bearer dke_live_...`，严禁 Query 或仅 Cookie 传鉴权）：
  - 无状态 Streamable HTTP JSON，仅接受单条 JSON-RPC 请求；`GET` / `DELETE` 返回 `405`；
  - `initialize` 协商协议版本与 `tools` 能力；后续请求带非法 `MCP-Protocol-Version` 返 `400`（缺失该头时按 [MCP 2025-11-25 传输规范](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports) 回退至兼容协商版本处理）；
  - 非法跨站 `Origin` 返 `403`（无 `Origin` 的 CLI/Harness 放行但必验 Bearer）；支持双 `Accept`，通知/响应返空 `202`；全部响应带 `Cache-Control: no-store`；
  - **错误分层（C2）**：执行冲突（同线程并发活跃 Run、幂等键同键异载）不破坏 JSON-RPC 传输层，作为 `tools/call` 的 `isError: true` 结构化业务结果返回（含业务码 `409`）。

**6 个一等 MCP 工具**：

| 工具名 | 核心参数 | 行为与返回 |
| :--- | :--- | :--- |
| `list_bots` | `{}` | 仅返回当前用户已授权且 `externalAccess === true && !isMain` 的 Bot 列表（`id`, `name`, `role`） |
| `send_message` | `{ bot, text, thread_key?, wait_ms?, idempotency_key? }` | `thread_key` 默认 `'default'`；短等（默认 `12000ms`）内返回 `{ status: "completed" \| "failed" \| "stopped" \| "stopping" \| "queued" \| "running" \| "delegating" \| "waiting_approval" \| "needs_input" \| "paused_verification", run_id, thread_id, ... }`（冲突以 `isError: true` 返业务码 `409`） |
| `answer_input` | `{ run_id, wait_id, version, answer, idempotency_key? }` | 不占新 send 配额；经 `idempotency_keys` + `waits.resolution_json` 幂等重放，原子关等待并续跑 |
| `get_run` | `{ run_id }` | 强制 `legacy_readonly = 0` 查询本人 `run_id` 当前派生状态、等待审批摘要、反问或最终回复（遇版本缺口在线触发快照补读） |
| `read_messages` | `{ bot, thread_key?, after_cursor?, limit? }` | 按正向游标增量读取本人该外部窗口的新消息（返前复核当前资格） |
| `cancel_run` | `{ run_id }` | 仅按 `runId + rootWorkId` 触发本人该 Run 的整树级联取消（`stopping` → `stopped`） |

**成员即拷即用接入样例**（真实握手与 YAML 表达式于 M2 联调实测）：

```bash
# Claude Code
claude mcp add --transport http dk-bots https://bot.example.com/mcp \
  --header "Authorization: Bearer dke_live_xxx"
```

```toml
# OpenAI Codex (~/.codex/config.toml)
[mcp_servers.dk_bots]
url = "https://bot.example.com/mcp"
bearer_token_env_var = "DK_BOTS_TOKEN"
```

```yaml
# DeepSeek Harness (dsh)
- id: mcp-dk-bots
  name: '@deepseek-ai/dsh-mcp-client'
  config:
    serverName: dk_bots
    transport: streamable-http
    url: https://bot.example.com/mcp
    headers:
      Authorization: !!js '`Bearer ${process.env.DK_BOTS_TOKEN}`'
```

*(Cursor / Cherry Studio / OpenWebUI 直接填 Streamable HTTP URL + Bearer Token；极少数仅支持 stdio 的老客户端使用 `npx mcp-remote https://bot.example.com/mcp --header "Authorization: Bearer ${DK_BOTS_TOKEN}"` 桥接。)*

---

## 6. 三轮审核问题闭环追踪表（Round 1 + v2.1 + v2.2）

### 6.1 v2.2 终审发现闭环（A1–A5 P0 + B1–B5 P1 + C1–C2 P2）

| 编号 | v2.2 终审问题 | v2.3 状态 | 对应章节 |
| :--- | :--- | :--- | :--- |
| **A1** (P0) | 同源 `isLocalWorkerRequest` 可被非回环同源绕过；`create-bot`/`update-bot` 缺本机校验；`sub` 未排除主 Bot | **已闭环**：改用 DSH 可信本机桌面传输标记并覆盖 `create-bot`/`update-bot`；`sub` 仅豁免普通 Bot `externalAccess=false`，逐跳严禁主 Bot，先封参与资格再枚举树 | §3.4、§3.6 |
| **A2** (P0) | `answer_work`/`cancel_work` 写权限、`post_to_group`、`update_bot` 前台备注及通用 `sendUser` 绕过 | **已闭环**：统一执行上下文与直接父子核验、`ask_back` 验 child、外部拒 `post_to_group`、禁用前台备注、通用 `sendUser` 拒直发外部 SID | §3.1、§3.3 |
| **A3** (P0) | `stopping` 恢复指错函数、无键根漏扫、排队子项可抢先领取及晚到投递 | **已闭环**：开机最早阶段按 `origin_kind='external' AND status='stopping'` 全量恢复；全调度/补队/`rebind`/`await` 后发送加祖先守卫；未接单落 `runId` 墓碑；覆盖 `reconcileDeliveryStatus`/`listInterruptedWorks`/`resume.js` | §2.2、§3.1、§3.3 |
| **A4** (P0) | 执行态与外部态混淆、暂停子项通知被挡、无新汇总误复用旧答复 | **已闭环**：执行态忠实 `claim`/`yield`，外部态由整树派生；允许唤醒消费通知但严格禁止完成；最终回复绑定 `(claimToken, revision, consumedWakingSeq)`；确定性暂停/失败/空回复出口 | §2.4、§3.4 |
| **A5** (P0) | 非重入锁自等、取消与批准无序、跨库崩溃丢进度、双续跑 | **已闭环**：锁内 `updateBotUnlocked`；未提交变更前取消优先、已提交仅补结算不回滚；`wait.meta` 记进度且开机排除 `config_proposal` 清理；工具审批保留单次 Promise 不双唤醒 | §2.3、§3.2 |
| **B1** (P1) | 跨库事件仅 `done` 递增、在线缺口、`answer` 占配额、无崩溃补回执 | **已闭环**：所有外显变化均递增 `stateVersion`、`subActor` 分离、先订阅后快照并支持在线补读；`send`/`answer` 配额分离、`waits.resolution_json` 同事务落 `(opId, payloadDigest)` | §3.2、§3.4、§4.3 |
| **B2** (P1) | 真实旧库 `user_version=0`、历史 `runs` 混入查询 | **已闭环**：`BEGIN IMMEDIATE` 同查 `user_version` 与 `sqlite_master` 区分空库/旧库/v2/未知版本；先重建 `runs` 再建索引；全部查询强制 `legacy_readonly=0` | §4.2 |
| **B3** (P1) | 门面未公开 `ensureLoaded`、构造器早开库、布尔通知漏报、短等期间撤权 | **已闭环**：公开 `ensureLoaded()`/`acquireWriteLease()`，先获 `locked` 租约再开库订阅；比较 `(access, epoch, serial)`；短等返回前二次复核资格 | §3.5、§3.6、§4.3 |
| **B4** (P1) | v5 迁移索引顺序与 `external_run_id` / `calls.root_work_id` 适用范围 | **已闭环**：新旧库均严格先增列再建索引；仅外部根写 `external_run_id`（子项 NULL）；`calls.root_work_id` 仅限外部链并补列 `DB:262, 1073-1078, 1607-1625, 2021-2048` | §3.4 |
| **B5** (P1) | 隐藏子审批显示/授权未拆、反向归属漏查、只读窗伪任务/空白卡 | **已闭环**：显示按 `rootBotId` 投影去重、底层保持原 `botId`/`approval.id`；更新 `extra-folders`/`permissions`/`approvals` 反向归属；只读窗排除 `external` 任务与 `config_proposal` | §3.2 |
| **C1/C2** (P2) | 闭环表误标、7/8 表措辞、CLI 顺序、MCP `409` 分层与缺头处理 | **已闭环**：更正 v2.1 P0 `#9` 归属、明确“7 张活动表（含 `idempotency_keys`）”、补齐客户端文件清单与 `README.md`、拆分停用卸载命令、明确 MCP `isError: true` 业务码 `409` 与缺失协议版本兼容 | 摘要、§2.1、§5、§7.1、§8 |

### 6.2 v2.1 与 Round-1 历史项状态

- **v2.1（10 P0 + 4 P1）**：`#1–#6`、`#8`、`#9`（旧网关拒载）、`#10`（旧 `runs` 重建部分）、`#11`、`#13` 经上表 **已闭环**；`#7`、`#10`（Webhook 部分）、`#12`、`#14` **随删除中台/Webhook/SSE 消除**。
- **Round-1（9 P0 + 7 P1）**：P0 `#1–#6`、`#8` **已闭环**，P0 `#7` 按用户决策保留普通 Bot 统一记忆/权限并走桌面审批，P0 `#9`（Webhook SSRF）随删 Webhook 消除；P1 `#1–#4`、`#7` **已闭环**，P1 `#5`、`#6` 随删 OpenAI/SSE/Webhook 消除。

---

## 7. CLI、极简 Caddyfile 与公网成员端到端使用流程

### 7.1 精简 `edge-cli` 命令（与桌面 UI 共享存储与 `BEGIN IMMEDIATE` 迁移锁）

```bash
EDGE_ADDON="node <dk-dsh-bots-path>/bin/edge-addon.mjs"

# 初次安装与接入
$EDGE_ADDON install --port 17900
$EDGE_ADDON status
$EDGE_ADDON cli user add --id alice --name Alice --rate 30 --daily 200 --concurrent 4
$EDGE_ADDON cli token create --user alice --label laptop
$EDGE_ADDON cli grant add --user alice --bot researcher
$EDGE_ADDON cli thread list --user alice
$EDGE_ADDON cli connect-info --user alice --url "https://bot.example.com"

# 运维停用与卸载（需要下线时单独执行）
# $EDGE_ADDON cli disable
# $EDGE_ADDON uninstall
```

### 7.2 极简 `Caddyfile`（公网仅放行 `/mcp` 与 `/v1/health`）

```caddyfile
bot.example.com {
	request_body {
		max_size 5MB
	}
	@mcp path /mcp /v1/health
	handle @mcp {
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

> 安全底线：`127.0.0.1:3180`（DSH 桌面/管理面）绝对禁止接入任何公网隧道。

### 7.3 公网成员端到端使用流程

1. **管理员一次性打通公网**：本机启用 `dk-dsh-edge-gateway`（`127.0.0.1:17900`），通过 `frpc -> frps + Caddy` 把 `https://bot.example.com` 仅反代 `/mcp` 与 `/v1/health`，并在桌面端「设置 → 对外访问」填入 `publicBaseUrl`。
2. **开启开关并授权成员**：在目标普通 Bot 设置中打开「允许对外访问（多会话并行）」；在「设置 → 对外访问」（或 `edge-cli`）新建成员、一次性签发 `dke_live_...` Token、勾选授权 Bot，复制 MCP 配置模板连同 Token 发给对方（历史明文永不二次回显）。
3. **公网成员零安装接入**：把 URL + Bearer Token 填入自己的 **Claude Code / Codex / `dsh` / Cursor / Cherry Studio / OpenWebUI**，即可直接调用 6 个 MCP 工具与授权 Bot 并行对话。宿主离线/失锁时返回 `503` / 不可用；等待管理员桌面审批时 `get_run` 明确返回 `waiting_approval`，成员可继续等待或调 `cancel_run`。

---

## 8. 分阶段实施清单与受影响测试

| 阶段 | 范围 | 文件清单 |
| :--- | :--- | :--- |
| **M1：主包多会话并行 + 桌面审批打通 + `delegate_work` 闭环 + `externalAccess` 与桌面 `edge-admin` UI** | 1. 外部会话所有权、`ownsBotJournal`、`session-follow` 隔离、显式换段回滚与 `pendingSessionBind` 防回退、封通用 `sendUser` 直发外部 SID；<br>2. 桌面审批卡闭环（显示/授权分离、锁内 `updateBotUnlocked`、取消与批准提交顺序、持久 `config_proposal` waits、开机排除清理、全量权限/目录/技能/缓存同步、只读窗去污染）及 `ask_user` 唯一等待与 `resolution_json` 落回执；<br>3. 全工具写入根归属校验、禁 `post_to_group` 与前台备注、`stopSession`、`cancelExternalRun`、`stopping` 最早开机恢复与全路径祖先守卫；<br>4. `coordination-db` 显式 v4→v5 迁移（先增列后建索引、仅根写 `external_run_id`、`calls.root_work_id`）、执行态与外部态分离、回复新鲜度绑定；<br>5. `bot.externalAccess` 按 Bot 锁、逐跳禁主 Bot 作为 `sub` 目标、可信本机桌面传输标记（含 `create-bot`/`update-bot`）与桌面 UI（M1 验收无控制器不可用态与契约）；<br>6. `dkBots` `apiVersion: 2`（公开 `ensureLoaded`/`acquireWriteLease`、`getExternalRunSnapshots`、前置拒旧 v1 插件）与删 `setup-edge-feishu`。 | **主包**：[`src/host/store.js`](../../src/host/store.js)、[`src/host/roster.js`](../../src/host/roster.js)、[`src/host/bot-identity.js`](../../src/host/bot-identity.js)、[`src/host/services.js`](../../src/host/services.js)、[`src/host/session-follow.js`](../../src/host/session-follow.js)、[`src/host/workers.js`](../../src/host/workers.js)、[`src/host/builtin-packs.js`](../../src/host/builtin-packs.js)、[`src/host/channel.js`](../../src/host/channel.js)、[`src/host/parts.js`](../../src/host/parts.js)、[`src/host/threads.js`](../../src/host/threads.js)、[`src/host/delivery.js`](../../src/host/delivery.js)、[`src/host/dsh-adapter.js`](../../src/host/dsh-adapter.js)、[`src/host/resume.js`](../../src/host/resume.js)、[`src/host/approvals.js`](../../src/host/approvals.js)、[`src/host/inbox.js`](../../src/host/inbox.js)、[`src/host/permissions.js`](../../src/host/permissions.js)、[`src/host/extra-folders.js`](../../src/host/extra-folders.js)、[`src/host/bot-access-policy.js`](../../src/host/bot-access-policy.js)、[`src/host/tools.js`](../../src/host/tools.js)、[`src/host/handoffs.js`](../../src/host/handoffs.js)、[`src/host/coordination-db.js`](../../src/host/coordination-db.js)、[`src/host/groups.js`](../../src/host/groups.js)、[`src/host/chat-index.js`](../../src/host/chat-index.js)、[`src/host/turns.js`](../../src/host/turns.js)、[`src/host/bots-service.js`](../../src/host/bots-service.js)<br>**桌面 UI**：[`src/client/approval-card.js`](../../src/client/approval-card.js)、[`src/client/approval-match.js`](../../src/client/approval-match.js)、[`src/client/request-registry.js`](../../src/client/request-registry.js)、[`src/client/header.js`](../../src/client/header.js)、[`src/client/mark.js`](../../src/client/mark.js)、[`src/client/inbox.js`](../../src/client/inbox.js)、[`src/client/config-proposal-card.js`](../../src/client/config-proposal-card.js)、[`src/client/create-bot.js`](../../src/client/create-bot.js)、[`src/client/bot-settings.js`](../../src/client/bot-settings.js)、[`src/client/settings.js`](../../src/client/settings.js)、`src/client/external-access-page.js`（新增）、`src/client/locales/*`<br>**删除**：[`src/host/skills/setup-edge-feishu/SKILL.md`](../../src/host/skills/setup-edge-feishu/SKILL.md) |
| **M2：网关瘦身为纯 Remote MCP + SQLite v2 + `edge-admin` 控制器** | 1. 删 `src/web/*`、`src/push.js` 及飞书/Bark/Webhook/OpenAI/SSE/旧 REST；从空路由表仅注册 `GET /v1/health` 与 `POST /mcp`；<br>2. 实现 7 张活动表 `gateway.sqlite` v2（识别 `user_version=0` 旧库与空库、先重建 `runs` 再建索引、全查询 `legacy_readonly=0`、独立 `idempotency_keys` 含 `pending` 占位）；<br>3. 实现 `src/mcp.js`（MCP 2025-11-25 无状态 JSON + 6 工具 + `isError` 业务码 `409`）、确定性 `rootWorkId`、先订阅后快照 + 在线补读、短等后二次复核资格；<br>4. 在 `index.js` / `server.js` 实现先获真实 `locked` 租约再开库订阅（比较 `(access, epoch, serial)`）与 `edge-admin` 控制器注册（完整管理联调在 M2 完成）；<br>5. 同步 `package.json`、`README.md`、`docs/agents/push-rules.md`、`bin/edge-addon.mjs` 版本化目录、`edge-cli` 与接入文档。 | **新增**：`packages/dk-dsh-edge-gateway/src/mcp.js`<br>**删除**：`packages/dk-dsh-edge-gateway/src/web/*`、`packages/dk-dsh-edge-gateway/src/push.js`、`packages/dk-dsh-edge-gateway/test/edge-markdown.test.js`、`packages/dk-dsh-edge-gateway/test/edge-push.test.js`<br>**修改**：[`packages/dk-dsh-edge-gateway/index.js`](../../packages/dk-dsh-edge-gateway/index.js)、[`packages/dk-dsh-edge-gateway/package.json`](../../packages/dk-dsh-edge-gateway/package.json)、[`packages/dk-dsh-edge-gateway/README.md`](../../packages/dk-dsh-edge-gateway/README.md)、`packages/dk-dsh-edge-gateway/src/server.js`、`packages/dk-dsh-edge-gateway/src/auth.js`、`packages/dk-dsh-edge-gateway/src/store.js`、`packages/dk-dsh-edge-gateway/src/runs.js`、`packages/dk-dsh-edge-gateway/src/routes.js`、`packages/dk-dsh-edge-gateway/src/demo-server.mjs`、`packages/dk-dsh-edge-gateway/bin/edge-cli.mjs`、`bin/edge-addon.mjs`、[`docs/agents/push-rules.md`](../agents/push-rules.md)、[`docs/edge-mobile-guide.md`](../edge-mobile-guide.md) |
| **M3（按需扩展）** | 如未来确有需求，再增量添加 OpenAI 兼容、SSE/Webhook、或 A2A 薄包，零侵入 M1/M2 内核。 | 独立可选模块 |

**受影响既有测试清单**：[`test/bots-service.test.js`](../../test/bots-service.test.js)、[`test/edge-addon.test.js`](../../test/edge-addon.test.js)、[`test/package-boundaries.test.js`](../../test/package-boundaries.test.js)、[`test/worker-access.test.js`](../../test/worker-access.test.js)、`packages/dk-dsh-edge-gateway/test/edge-cli.test.js`、`edge-gateway-http.test.js`、`edge-store-auth.test.js`。

---

## 9. 自动化验收测试矩阵与执行入口

### 9.1 必跑校验命令

```bash
npm run check
node scripts/host-cycles.mjs
npm test
npm --prefix packages/dk-dsh-edge-gateway test
```

### 9.2 16 项核心回归验收

1. **双人并发同 Bot 不串回包**：并发向 `researcher` 发不同问题且后者先返回，验证按 `(runId, rootWorkId, stateVersion)` 各自回包；同线程并发以 MCP `isError: true` 返回业务码 `409`。
2. **`stopping` 守卫与重启恢复**：根为 `stopping` 且无 `active_delivery_key` 时存在排队子项，验证 `claimReady` 拒绝领取，开机早期优先恢复停止且不强结 `root=stopped` 而留 `child=running`；未接单 `runId` 取消墓碑拒绝迟到接单。
3. **外部换段显式回滚与 `session-follow.js` 拒绝**：模拟换段成功、失败回滚与 `heldBack` 恢复，验证 `bot.sessionId`/`bot.segments` 零改动；验证 `session-follow.js` 拒绝外部当前段、旧段及子代理。
4. **全工具写入隔离与通用 `sendUser` 拒绝**：同 Bot 两根场景下，显式 `answer_work`、按名称 `cancel_work`、`ask_back`、`post_to_group`、`update_bot` 前台备注及直接向外部当前/旧/子 SID 调用 `sendUser` 全部被拦截或严格限域。
5. **桌面审批卡提交顺序与防死锁**：验证并发取消与 `applyConfigProposalAnswer` 遵守先提交优先、无锁重入死锁、落盘后崩溃重启只补结算不重做、换段旧卡结清等待、实时工具审批不双唤醒、`attach_capability` 写前复验。
6. **隐藏子 Bot 审批显示/授权分离与只读窗去污染**：验证子审批投影至根 Bot 审批栏与全局 Inbox 且一次批准仅授予实际子 Bot；另一只读窗口无伪造外部任务或空白配置审批卡。
7. **`ask_user` 唯一等待与崩溃补回执**：验证不弹桌面卡、每根最多 1 个活跃问题、满额用户仍可调 `answer_input`、宿主写 `resolution_json` 后网关崩溃重试可补回执。
8. **暂停通知可消费与过期答复失效**：验证必需子项 `needs_verification` 时父项可被唤醒处理通知但不误结 `done`；快子回报后若无新汇总答复，绝不可复用旧候选回复结算 `done`；必需子项失败/取消有确定性终态出口。
9. **`coordination-db` 非空 v4→v5 迁移**：构造含已有父子 `foreground→task` 数据的 `user_version=4` 库，验证先增列后建索引成功、1 个 Run 派 2 个子项不冲突（子项 `external_run_id=NULL`）、外部根恢复正常运行。
10. **离线终态补读与在线缺口对账**：模拟网关停机期间宿主已结案、乱序版本缺口及未送达 `queued` 残留，验证 `getExternalRunSnapshots` 准确收敛。
11. **`bot.externalAccess` 并发锁与主 Bot 逐跳禁入**：验证 `createBot({ main/isMain: true, externalAccess: true })` 被拒、并发 `setMain`/`updateBot` 无旧快照覆盖、隐藏普通子 Bot 在 `externalAccess=false` 时允许而主 Bot 在任意一跳均被拒绝、升主/删 Bot 先封参与资格再枚举取消。
12. **可信本机传输验证**：验证合成非回环同源头被 `edge-admin-*` 与带 `externalAccess` 的 `create-bot`/`update-bot` 拒绝（`403`），仅 DSH 可信本机桌面传输标记放行。
13. **真实 `locked` 租约与短等撤权**：验证失锁后快速重获（布尔 `writable` 相同但 `epoch`/`serial` 变动）触发旧代彻底注销并重建；短等等待中由 CLI 撤销 Token/授权时，返回前拦截正文而不误杀他人共享工作；验证 [`test/package-boundaries.test.js`](../../test/package-boundaries.test.js) 零跨包静态导入通过。
14. **宿主 `apply()` 前拒旧 v1 插件**：M1 宿主遇旧 v1 网关插件在 `apply()` 前拒绝加载并告警，保留符号链接检查。
15. **直连回环方法白名单与 Remote MCP 2025-11-25**：M2 启动后直连 `127.0.0.1:17900` 验证仅 `GET /v1/health` 与 `POST /mcp` 可达（旧网页、`/v1/ui-kit`、`/v1/auth/config`、`/v1/runs/*`、推送、SSE、OpenAI 全拒，仅 Cookie 调 MCP 失败，旧 `push_targets` 无出站）；验证 `400`/`403`/`401`/`405`/`202`/`no-store` 及 Claude Code / Codex / `dsh` 真实握手。
16. **真实 `user_version=0` 旧 `gateway.sqlite` 迁移**：以现网 `src/store.js` DDL 生成 `user_version=0` 库（含旧 `running`、重复 `request_id`、`waiting_human`、`push_targets`），验证先重建 `runs` 再建索引、重复启动幂等、所有新查询与并发统计严格排除 `legacy_readonly=1`。

### 9.3 执行入口

本稿（v2.3）已完整吸收三轮独立审计（Round 1、v2.1、v2.2）的全部发现，无遗留架构冲突或未决产品决策。确认后即可按 **M1 → M2** 顺序开工实施并逐项跑完上述 16 项回归验收。
