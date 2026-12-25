# dk-dsh-bots 彻底瘦身总方案与 Batch 0–7 实施路线图

- **基线版本**：`dk-dsh-bots` `0.0.44`（HEAD `2a21da36f`）
- **前置背景**：承接 Phase 1–5 重构（commits `041d33895..136ba6d11`）及 Phase 4 抽出的 `packages/` 下 4 个独立 DSH 插件（`dk-dsh-im-adapters`、`dk-dsh-connectors-oauth`、`dk-dsh-deep-view`、`dk-dsh-ocr`，本轮均不动）
- **运行目标**：DSH 0.3（实测 `app.asar` `0.3.0-rc.4`）+ 日常桌面 profile（`~/.dsh/profiles/desktop/package.json`）与数据目录 `~/.dsh/dk-dsh-bots/`
- **审查来源**：已通过 Claude Opus 5.5（`antigravity / claude-opus-5-5`）独立只读审查，完整审查报告中发现的 **7 个 P0、9 组 P1 及若干 P2** 已全部吸收进本方案
- **状态**：已定稿，待分批实施（本文档落盘前未修改任何代码或本机环境）

---

## 一、已敲定的删除 / 保留边界总表

### A. 本轮彻底移除

| 项 | 移除范围 | 关键依赖与承接说明 |
| --- | --- | --- |
| **#1 死代码与独立壳隐身遗留** | `src/host/provider-probe.js`、`src/host/provider-schema.js`、`src/host/provider-presets.js`（仅保留 `displayNameOf` 供 `models.js` 使用）、`src/host/socket-tos-guard.js`、`src/client/branding.js`、`src/host/branding.js` + `assets/pwa/`、`src/host/plugins/bridge.js` & `privateManager` 死代码、`dsBotApp` / `NetworkSection`、`src/host/workspace-panel.js` + `workspace-search.js` + `xlsx-preview.js`、`src/host/session-controls.js`（死部）、`src/host/feed.js`（移至 Batch 3 删除）、`src/client/session-log.js`、旧版 `btw` 旁白卡（`src/host/btw.js`、`src/client/btw.js`、`src/client/btw-model.js`） | `session-controls.js` 必须保留 `sessionQueuesView`（桌面队列仍在消费，`userQuestionsView` 可留返回 `[]` 的桩）；`btw.js` 须先在 Batch 0 抽离 `aside.js`（保 `Side Chat`）与 `failureText`（迁入 `side-chat.js`）；`feed.js` 因 `phone.js:549` 强依赖 `rt.feedTap` 移至 Batch 3 同删 |
| **#2 Code Mode 后端** | `code-mode.js`、`src/host/code-mode/*`、`wait_for_script`、`index.js:81,134`、`plugin.js:7-46` 显式 enabled 分支、`cordis.patch.yml` 中 `codeMode` 配置、`package.json` exports `./code-mode` | **保留 DSH 原生 PTC 兼容与 `script-schedules.js`**；同步改写 `bot-access-policy.js:419,651,690-693` 将 `run_code` 视为 DSH 原生工具放行（见 P0-7） |
| **#3 Web 兜底** | `web-search.js`、`web-fetch.js`、`src/host/bot-web.js` | 委托 DSH 原生 `@deepseek-ai/dsh-tool-web`；同步清理 `tools.js:8,230`、`scripts/lint.mjs:23` 与 `package.json` `files` |
| **#4 IM** | `src/host/im/*`、`src/client/im-page.js` | 先在 Batch 0 把 `im/origin.js`、`im/outbound-images.js` 纯函数迁至 `src/shared/`；**保留 `src/shared/im-platforms.js`**；Bots 彻底不碰 IM（`DSH_IM_TOOLS` 继续受隔离策略约束），IM 全归 DSH 原生会话，日后需要再装 `packages/dk-dsh-im-adapters` |
| **#5a Phone Link** | `src/host/phone.js`、`src/host/phone-transports.js`、`src/client/phone-page.js`、`src/client/phone-browser.js`、`link.js`、`scripts/build-link.mjs`、`src/shared/{browser-endpoints,cloud-auth-issuer}.js` | 同步清理 `package.json` `scripts.build` 中的 `&& node scripts/build-link.mjs` 与 `files` 中 `link.js` |
| **#5b External API** | `src/host/api/*`、`src/client/api-page.js`、`bin/ds-bot-cli.mjs`、`bin/ds-bot-mcp.mjs` | 同步清理 `package.json` `bin` 字段（`dk-bots` / `dk-bots-mcp`） |
| **#6 Connectors & OAuth** | `src/host/connectors/*`（含 Mail / X）、`src/host/oauth-callback-page.js`、`src/client/{connectors-page,connectors,bot-connectors,connector-marks}.js` | MCP 连接器全交 DSH 原生 `@deepseek-ai/dsh-client-ui-connectors` + `BotDshAccessCard` + 保留的 Bots `Capabilities` |
| **#8 DeepSeek Services** | 暂去 OCR：删除 `src/host/deepseek-services.js`、`src/client/services-settings.js`、`src/client/speech-playback.js`、`src/client/voice.js`（及 `overlays.js:11` 中 `VoiceMode`）、`src/host/images.js` 中 `read_document` 提示 | **ASR 复用 DSH 原生**：去掉 `src/client/speech.js` 的 `botSpeech` 拦截，`src/client/index.js:760` 改直连 `ctx.get('remote.speech')`（保持 `{ ok, value }` 协议，修正 `openVoiceSettings`/`voiceSetup` 断链）；**TTS 复用 DSH `@deepseek-ai/dsh-read-aloud-bundle`**（Batch 2 需实机确认 `Bubbles` 视图是否透出 `conversation.chat.assistant-actions` slot） |
| **#9 市场 / 诊断 / 上游技能 / 旧 Learning** | DS-Bot Plugins 市场（`src/host/plugins/*` 等，清理 `index.js:87,105,129-130` 与 exports `./plugin-sdk`/`./browser-provider`）、`src/client/feedback.js` 页（拆出并保留全局 `ErrorToast` 与 CSS）、`bin/ds-bot-doctor.mjs`、旧 `src/host/learning.js` + `src/client/learning-card*.js` + `src/client/learning-state.js` + `src/shared/learning-card-model.js`、4 个上游内置技能（`ds-bot-manual` / `ds-bot-maintenance` / `ds-bot-plugin-dev` / `report-ds-bot-issue` + `src/host/issue-report.js` 的 `prepare_ds_bot_issue`） | **保留 `Capabilities` 管理器**与 **`goal-grill` 技能**；**保留 `privacy.js` 对 `src/host/skills/` 的目录放行**；同步清理 `prompt.js:24,32` 与 `channel.js:4,2999-3004`；`Learning` 将在下一阶段内化到一体化 `embedded-memory` Auto-Dream |
| **#10a Local Agents** | `src/host/local-agents/*`、`src/client/local-agents-page.js`、`src/client/local-agent-accounts.js` | Batch 0 先抽 `legacy-routes.js` 纯函数切片并提供恒假/空桩；增加旧 `state.json` 兜底迁移（清空 `state.localAgents`，`local-*` 模型改绑默认模型） |
| **#10b Computer Use** | `src/host/computer/*`、`src/client/computer.js`、`team-core/actions.js` 中 `startComputerBridge` | **同步解除 `bot-access-policy.js:8,55-62,353-361` 与 `tools.js:187` 对 `dsh-cua` / `cua_run_code` 的硬拦截**，改为通过 `dshAccess` 显式 opt-in 授权（见 P0-6） |
| **#10c 内置 Browser** | `src/host/browser.js`、`src/host/browser/*`、`src/host/browser-plugins.js`、`src/client/browser-settings.js`、`src/client/browser-{preview,overlap,plugin-mode,marks}.js`、`src/client/cookie-import-ui.js`、`team-core/actions.js:837-1089` 的 `createBrowserController`、`channel.js:1750-1790` 的 `browser-*` 分支、摘除 `browser-pane.js` 中的 `BrowserView` | 右侧看网页复用 DSH 原生 `@deepseek-ai/dsh-client-ui-sidebar-browser`（已核实 `dsh-web-app` 默认启用）；AI 操控浏览器走外部 MCP |
| **#11a 旧记忆引擎 & 外挂加载器** | 旧版 Markdown 记忆引擎（`src/host/memory.js`、`memory-review.js`、`memory-tidy.js`、`memory-pending.js`、`memory-search.js`）、`src/host/memory-packages.js`、`src/client/capability-settings.js` 中的 `MemoryPackage` UI | 将 `src/host/embedded-memory/`（原 `dk-dsh-mem` v0.0.2）正式转正为唯一一等内置记忆引擎；**保留** `memory-entries.js`、`memory-copy.js`、`memory-legacy-import.js` 与新建精简门面 `memory-facade.js`（见 P0-5） |
| **#11b 轻量独立功能（本轮全删，日后按需为全局 DSH 另起独立插件）** | ① `Canvas / Reader`：`src/host/side-app.js`、`src/client/canvas-app.js`、`src/client/reader-app.js`、`src/client/side-app-{opens,card,article,icons,styles}.js`、`src/client/side-file-*.js`、`/api/bot-canvas/`；<br>② `Usage`：`src/host/usage.js`、`src/client/usage-page.js`、`src/client/usage-data.js`、`src/shared/usage-data.js`、`src/shared/provider-logo-data.js`、`src/client/provider-logos.js`、`src/client/quota-strip.js`；<br>③ `Appearance` 与离线字体：`src/host/appearance.js`、`src/client/appearance*.js`、`src/host/fonts.js`、`assets/fonts/`、`scripts/build-fonts.py`、`src/shared/reply-fonts.js`；<br>④ `1Password (op://)`：`src/host/secret-providers/*` | ① **严禁删除 `src/client/side-apps.js`**（右侧栏总注册表），仅摘除 canvas/reader 两项；<br>② 先在 Batch 0 从 `usage.js` 抽出 `request-tags.js`、`usageChunk`、`hourKeys` 并调整 `settings-overview.js:9`；<br>③ **保留 `src/shared/appearance.js`**；清 `themes.js:21-23` `@font-face`、重置旧背景/CSS 偏好、把 `LOOK_ITEMS` 归位 `General`；<br>④ 改写 `secrets.js` 去掉 `kind: 'external'` 主干并给旧条目降级迁移，**保留本地 `Secrets` 核心** |

### B. 明确保留与反直觉护栏（不可误删）

- **多 Bot 团队核心**：Bots / Roster / Group Chats / Goals（含 `goal-grill`）/ Tasks / Workers / 工作事项双栏面板 / Side Chat / Inbox / `script-schedules` / `BotDshAccessCard` / 隐私隔离护栏 / `agent-commands.js` 冲突命令盾
- **一体化内置记忆引擎**：`src/host/embedded-memory/` + `memory-facade.js` + `memory-engine-bridge.js` + `memory-entries.js` + `memory-copy.js` + `memory-legacy-import.js`
- **#7 Deep View**：`src/deep-view/*` + `show_view` + `assets/deep-view-rich.js`（Batch 1 将 Bots 端工厂全局名改为唯一名如 `__dkDshBotsDeepViewRich__` 并重新构建，彻底避免与 `packages/dk-dsh-deep-view` 冲突，不动 `packages/`）
- **#9 `Capabilities` 管理器**：`src/host/capabilities.js` + `src/client/capability-settings.js`（摘除 `MemoryPackage` UI 与 Connectors 残留）
- **本地 `Secrets` 密钥库核心**：`request_secret` / `list_secrets` / `$DSH_SECRET_*` 脱敏与注入
- **易误删必保留模块清单**：
  - `src/host/mobile.js`（桌面群聊 SSE、实时推送与头像接口）
  - `src/client/browser-pane.js` 外壳 `BotPanel`（仅摘除 `BrowserView` / `Canvas` / `Reader` / `Workspace`）
  - `src/client/side-apps.js`（右侧栏总注册表，`details/browser/side/workspace`）
  - `src/host/bot-tasks.js`（承载发送幂等入队与落盘屏障 `admitSend` / `confirmSessionFlushed`）
  - `src/host/session-follow.js`（`session-page` 供 `group-activity.js:34` 使用）
  - `src/host/builtin-packs.js`、`src/host/dsh-tools-compat.js`、`src/host/services.js`
  - `src/shared/appearance.js`、`src/shared/im-platforms.js`
  - `src/client/plugin-shortcuts.js`、`src/client/plugin-tail.js`、`src/client/agent-terminals.js`
- **`packages/` 下 4 个独立包**：本轮不动

---

## 二、目标架构指标

### 1. 前端 Settings 导航收敛
从 **10 组 20 页** 收敛为 **5 组 10 页**（此前口头估为 9 页，Opus 5.5 审查已校准为 10 页）：
1. `Overview`（1 页）
2. `General`（2 页：`General` + `Shortcuts`；DSH 原生 `LOOK_ITEMS` 明暗/字号归位到 `General`）
3. `Models`（2 页：`DSH Models` + `Batch switch`）
4. `Team`（3 页：`Bots` + `Group chats` + `Scheduled tasks`）
5. `Tools`（2 页：`Capabilities` + `Secrets`）

> 同步清理：`settings.js:107` 的 `GROUP_ALIASES`、`settings.js:116` 的 `PAGE_ICONS`、`settings-palette.js:34-116` 与 `settings-tour.js:61`，必须与删页同批清理，避免搜索结果跳空页。

### 2. npm 依赖变化
- **卸载 14 个依赖**：
  - `@jitl/quickjs-ng-wasmfile-release-sync`、`quickjs-emscripten-core`、`acorn`（Code Mode）
  - `@modelcontextprotocol/client`、`imapflow`、`mailparser`、`nodemailer`、`undici`（Connectors / `web-fetch.js`）
  - `playwright-core`（Browser / `web-fetch.js`）
  - `ws`（`im/platforms/socket.js`）
  - `saxes`（`xlsx-preview.js`）
  - `qrcode-generator`（`im-page.js` / `phone-page.js`）
  - `@xmldom/xmldom`（全仓零引用，可直接卸）
  - `semver`（Batch 4 后可卸：`store.js` 使用的是 `src/shared/semver.js`）
- **明确保留**：`pngjs`、`jpeg-js`（`preview-worker.js:4-5` ← `preview.js` ← `mobile.js:17` 及 5 个测试在用）、`@dagrejs/dagre`、`jsonrepair`、`@xyflow/react`、`mafs`、`maplibre-gl`、`react`、`react-dom`、`esbuild`

---

## 三、Opus 5.5 审查发现的 7 个 P0 与环境实测结论

### 7 个 P0 必解项
1. **P0-1 `channel.js` 非可选 `rt.*` 调用（B3 / B4 / B6）**
   - `live()` 非可选调用 `rt.learningView()`（`:670`）、`rt.learningSettledView()`（`:681`）、`rt.connectorsView()`（`:682`）、`rt.phoneView()`（`:685`）、`rt.memoryNews()`（`:678`）、`rt.memoryReviews()`（`:679`）；`install` 阶段同步直调 `rt.phoneServe`（`:2074`）。
   - **修正**：Batch 0 统一改为可容错调用。
2. **P0-2 `usage.js` 承载核心请求标签与缓存反馈（B5 → 提至 B0 抽离 + B4 删除）**
   - `tagUsage / carryUsageTag / ownRequest`（`usage.js:1258-1268,1538`）被 `groups.js:12821`、`images.js:331,574`、`parts.js:2186`、`secrets.js:2362`、`btw.js:246` 非可选调用；`turns.js:18` 静态 import `usageChunk`、`mobile.js:22` import `hourKeys` 且 `:965` 调 `rt.usageView`；`usage.js:1350-1496` 还给 `cache-prefix.js` 喂缓存保留证据。
   - **修正**：Batch 0 先抽出 `request-tags.js`（含缓存追踪监听），迁移 `usageChunk` / `hourKeys`。
3. **P0-3 `local-agents` 存在 5 个核心模块静态 import 与多处非可选调用（B4）**
   - `store.js:13`、`context-runtime.js:12`、`tools.js:41`、`turns.js:16`、`bot-identity.js:5`（及 `usage.js:20`）静态 import `local-agents/engines.js`；`tools.js:1575,1608,1610`、`models.js:921`、`parts.js:1775,2177,2621,7047`、`worker-executor.js:61`、`mobile.js:1643` 非可选调用 `rt.*`。
   - **修正**：Batch 0 抽出 `legacy-routes.js` 纯函数切片并提供恒假/空桩；Batch 4 删目录并加旧 `state.json` 兜底迁移。
4. **P0-4 删 `btw.js`（B1）破坏保留项 `Side Chat` / `parts.js` / `mobile.js`**
   - `side.js:11` 引用 `EMPTY_ERROR / RESTART_ERROR / TOOL_ERROR / callAside / locatePrivate / snapshotOf`；`parts.js:21`、`mobile.js:11` 引用 `openTurnAt`；`channel.js:5,229,1722` 强依赖 `installBtw` / `rt.btwDelete`；`side-chat.js:9` 引用 `failureText`。
   - **修正**：Batch 0 先抽出 `aside.js`（host）与迁移 `failureText` 到 `side-chat.js`。
5. **P0-5 Batch 6 记忆一体化会导致本机记忆整体失效 + 群脱敏静默退化**
   - 实查 `~/.dsh/dk-dsh-bots/`：`plugins/memory/registry.json` 当前正由 `memory-packages` 挂载外部 `dk-dsh-mem 0.0.2`，没有 `memory/.embedded-engine.json` 标记；`memory-engine-bridge.js:84-97` 的 `defaultEmbeddedEligible` 遇 `registry.json` 或 `state.json` 会返回 `false`。
   - `memory.js` 是 `bot-memory` 系统提示段（order `10320`，`:2366-2373`）、`memoryEndpoint`、`memoryEdit/memoryAdd`、`renewMemory`、`archiveBotMemory/archiveGroupMemory`、`botShot`、`projectMemoryForGroup / projectGroupMemoryMessage`（群保险库脱敏，`secrets.js:2348` 用可选链，删了静默漏脱敏）的唯一门面。
   - **修正**：新建 `memory-facade.js`（~300 行）保持契约与 `bot-memory` 段名/order 不变；资格判定改为 `config.memory !== false` 无条件挂载内置引擎并自动将 `registry.json` 迁移为 `.migrated`（保留 slot 以便回滚）；保留 `memory-entries.js` / `memory-copy.js` / `memory-legacy-import.js`；**B6 执行前强制备份 `~/.dsh/dk-dsh-bots/memory` 与 `plugins/memory`**。
6. **P0-6 Bots 访问策略会拦死 DSH 原生 CUA（#10b / B4）**
   - `bot-access-policy.js:8` 静态 import `./computer/catalog.js`，`:55-62` `HARD_CONFLICT_TOOLS` 含 `'dsh-cua'`，`:353-361` 一律判定 `cua_run_code` / `cua` 冲突；`tools.js:187` `HIDDEN_TOOL_GROUPS` 隐藏它们。
   - **修正**：Batch 4 同步移除硬拦截与隐藏、删除 `isComputerTool` import，改为由 `dshAccess` 显式 opt-in 授权（保留任务/中继会话禁用语义）。
7. **P0-7 删 Code Mode（B2）会连带拦截 DSH 原生 PTC `run_code`**
   - DSH 原生 PTC 根工具同样叫 `run_code`；`bot-access-policy.js:419,651,690-693` 强制要求 `rt.codeModeFor(...) !== 'off'`，删掉 `bot-code-mode.js` 后原生 PTC 和 `groups.js:12838-12850` 的 PTC 模式群中继都会被拒。
   - **修正**：Batch 2 同步把 `run_code` 改为 DSH 原生工具放行规则，去除 `codeModeFor` 门控并删除 `wait_for_script`。

### 3 项本机 DSH `app.asar`（`0.3.0-rc.4`）实测结论
1. **右侧栏 `browser` tab**：`dsh-web-app` 的 `cordis.patch.yml` **默认已启用** `@deepseek-ai/dsh-client-ui-sidebar-browser`（确认可用）。
2. **DSH 原生 CUA**：`dsh-base` 与 `dsh-web-app` **默认未启用** `dsh-cua-macos` / `dsh-computer-use`（Bots 侧先解开硬拦截，日后要用时在 profile 补装即可）。
3. **DSH 原生朗读**：`@deepseek-ai/dsh-client-ui-read-aloud` 注册在 `conversation.chat.assistant-actions` slot 上；Bots 自绘 `Bubbles` 视图目前未渲染该 slot，**Batch 2 需实机确认是否出现朗读按钮（必要时补挂该 slot）**。

---

## 四、Batch 0 → Batch 7 分批执行路线图

> **每批硬性门禁**（不可拖到最后一批）：`test/rt-contract.test.js`（`scripts/rt-contract.mjs`）带基线 ratchet 守卫，`host-cycles`、`ui-architecture-guard` 亦然。每批结束必须依次通过：
> 1. `node scripts/rt-contract.mjs --write`
> 2. `npm run build`
> 3. `npm run check`
> 4. 受影响单测（Batch 7 跑全量 `npm run test:repo`）

### Batch 0 — 接缝批（零功能变化）
- **目标**：先抽离所有跨模块隐蔽依赖与 `rt.*` 契约接缝，使后续每一批都可以独立构建和过测。
- **改动**：
  1. 从 `src/host/usage.js` 抽出 `src/host/request-tags.js`（`tagUsage / carryUsageTag / ownRequest` + `cache-prefix.js` 的 `note/settle/release` 监听）；迁移 `usageChunk`（`turns.js:18`）与 `hourKeys`（`mobile.js:22`）。
  2. 从 `src/host/btw.js` 抽出 `src/host/aside.js`（`EMPTY_ERROR / RESTART_ERROR / TOOL_ERROR / callAside / locatePrivate / snapshotOf / openTurnAt / trimToolBoundary`）；将 `failureText` 迁入 `src/client/side-chat.js`。
  3. 从 `src/host/local-agents/engines.js` 抽出 `src/host/legacy-routes.js` 纯函数切片（`legacyRoute / AMBIGUOUS_OLD_ROUTES / isLocalAgentRoute / splitProfileRoute / localTeamCall / engineOf`），改写 `store.js:13`、`context-runtime.js:12`、`tools.js:41`、`turns.js:16`、`bot-identity.js:5`、`usage.js:20` 的静态 import；提供 local-agent 恒假/空桩（`isLocalAgentRef → false`、`localAgentModels → []`、`engineOfBot → undefined` 等）。
  4. 将 `src/host/im/origin.js` 与 `src/host/im/outbound-images.js` 纯函数迁至 `src/shared/`，更新 `handoffs.js:14`、`room-reports.js:10`、`mobile.js:16`。
  5. 将 `src/host/channel.js` 的 `live()`（`:670-685`）、`view()`（`:648-650`）、`setPrefs`（`:1012` `appearancePrefs`）、`install`（`:2074` `phoneServe`）全部改为可容错调用。
  6. 建立 `src/host/memory-facade.js` 骨架（暂转发至 `memory.js`）。
- **验证**：`node scripts/rt-contract.mjs --write && npm run build && npm run check`，确认零行为回归。

### Batch 1 — 死代码、独立壳孤儿、反馈/诊断、上游技能 & Deep View 冲突修复
- **目标**：清理真死代码与无入口孤儿（**不含 `feed.js`**）。
- **改动**：
  1. 删除 `provider-probe.js`、`provider-schema.js`、`provider-presets.js`（内联/保留 `displayNameOf`）、`socket-tos-guard.js`（同步清 `exports` 与测试）、`client/branding.js`、`host/branding.js` + `assets/pwa/`、`plugins/bridge.js` & `privateManager` 死代码。
  2. 删除 `workspace-panel.js` + `workspace-search.js` + `xlsx-preview.js`（同步清 `channel.js:748,2040-2041,3179-3186,3217`）。
  3. 瘦身 `session-controls.js`（保留 `sessionQueuesView` 与 `userQuestionsView` 空桩，删其余控制端点与 `client/session-log.js`）。
  4. 删除旧 `btw` 卡片持久化、端点与前端 UI（`channel.js` `btw-delete` 等）。
  5. 拆出 `ErrorToast` 与 `.bt-toast*` CSS，删除 `src/client/feedback.js` 页（同步清 `settings.js:15`、`settings-pages.js:13`、`index.js:90`）；删除 `bin/ds-bot-doctor.mjs`。
  6. 删除 4 个上游技能（`manual-skills.js`、`maintenance-skills.js`、`report-ds-bot-issue` + `issue-report.js` 的 `prepare_ds_bot_issue`），保留 `goal-grill` 与 `privacy.js` 对 `src/host/skills/` 的目录放行；同步清 `prompt.js:24,32`、`channel.js:4,2999-3004`。
  7. 修复 `#7` Deep View 懒加载工厂名冲突：Bots 端（`src/deep-view/react/rich-lazy-plugin.jsx:10`、`scripts/build-client.mjs:90`、`assets/deep-view-rich.js:2`）统一改为 `__dkDshBotsDeepViewRich__` 并重新构建（不动 `packages/`）。
- **门禁**：`rt-contract --write` + `build` + `check` + 相关测试（含 Deep View 懒加载）。

### Batch 2 — Code Mode、Web 兜底 & DeepSeek Services
- **目标**：移除 3 套与 DSH 重叠的后端/服务并恢复原生能力。
- **改动**：
  1. 删除 `code-mode.js`、`src/host/code-mode/*`、`wait_for_script`、`index.js:81,134`、`plugin.js:7-46` 显式分支、`cordis.patch.yml` 中 `codeMode`、`exports` `./code-mode`。**同步改写 `bot-access-policy.js:419,651,690-693` 放行 DSH 原生 PTC `run_code`**（验证 `groups.js:12838-12850`）。
  2. 删除 `web-search.js`、`web-fetch.js`、`src/host/bot-web.js`（同步清 `tools.js:8,230`、`scripts/lint.mjs:23`、`package.json` `files`）。
  3. 删除 `deepseek-services.js`、`services-settings.js`、`speech-playback.js`、`voice.js`（含 `overlays.js:11`）、`images.js` OCR 提示、`channel.js:1878-1890`；去 `speech.js` `botSpeech` 拦截，`src/client/index.js:760` 改直连 `ctx.get('remote.speech')`（保持 `{ ok, value }`，修复 `composer.js:278-279` `openVoiceSettings` 与 `index.js:761` `voiceSetup` 断链）。
  4. 同批清理 Settings 中 `deepseek-services` 路由、图标、搜索与导览条目。
- **实机验证项**：确认 Bots `Bubbles` 视图下 DSH 原生朗读按钮是否透出；必要时补挂 `conversation.chat.assistant-actions` slot。
- **门禁**：`rt-contract --write` + `build` + `check` + PTC/语音相关测试。

### Batch 3 — 整个 `Connect` 域 + `feed.js`
- **目标**：清空 Settings → `Connect` 分组及所有外部通道。
- **改动**：
  1. 删除 `src/host/im/*`（纯函数已在 B0 迁至 `shared`，保留 `src/shared/im-platforms.js`）、`src/client/im-page.js`（同步改 `settings-overview.js:8` 去 `im-page.platformOf`）。
  2. 删除 `src/host/phone.js`、`src/host/phone-transports.js`、`src/client/phone-page.js`、`src/client/phone-browser.js`、`link.js`、`scripts/build-link.mjs`、`src/shared/{browser-endpoints,cloud-auth-issuer}.js`（同步清 `package.json` `scripts.build` 与 `files`）。
  3. 删除 `src/host/api/*`、`src/client/api-page.js`、`bin/ds-bot-cli.mjs`、`bin/ds-bot-mcp.mjs`（清 `package.json` `bin`）。
  4. 删除 `src/host/connectors/*`、`src/host/oauth-callback-page.js`、`src/client/{connectors-page,connectors,bot-connectors,connector-marks}.js`。
  5. 删除 `src/host/feed.js`，并更新保留的 `src/host/remote.js:205`（移除 `feed` 流方法或返回空流）。
  6. 清理 Settings → `Connect`、`GROUP_ALIASES`、`PAGE_ICONS`、`settings-palette.js`、`settings-tour.js`。
- **门禁**：`rt-contract --write` + `build` + `check` + 相关测试。

### Batch 4 — Plugins 市场、旧 Learning、Computer Use、Browser、Local Agents & Usage
- **目标**：一次清空剩余重型非核心能力及依赖 `local-agents` 的 `usage.js`。
- **改动**：
  1. 删除 DS-Bot Plugins 市场（`index.js:87,105,129-130`、`exports` `./plugin-sdk`/`./browser-provider`、`src/client/plugin-marks.js` 等）。
  2. 删除旧 `src/host/learning.js`、`src/client/learning-card*.js`、`src/client/learning-state.js`、`src/shared/learning-card-model.js`。
  3. 删除 `src/host/computer/*`、`src/client/computer.js`、`team-core/actions.js` 中 `startComputerBridge`。**同步修改 `bot-access-policy.js:8,55-62,353-361` 与 `tools.js:187` 解除对 `dsh-cua` / `cua_run_code` 的硬拦截**，改由 `dshAccess` 显式授权。
  4. 删除 `src/host/browser.js`、`src/host/browser/*`、`src/host/browser-plugins.js`、`src/client/browser-{settings,preview,overlap,plugin-mode,marks}.js`、`src/client/cookie-import-ui.js`、`team-core/actions.js:837-1089` `createBrowserController`、`channel.js:1750-1790` `browser-*` 分支；摘除 `browser-pane.js` 中的 `BrowserView`（保留 `BotPanel` 外壳）。
  5. 删除 `src/host/local-agents/*`、`src/client/local-agents-page.js`、`src/client/local-agent-accounts.js`（保留 B0 `legacy-routes.js` 与恒假桩），添加旧 `state.json` 兜底迁移（清空 `state.localAgents`、`local-*` 改绑默认模型）。
  6. 删除 `src/host/usage.js`（请求标签与缓存监听已在 B0 抽出）、`src/client/usage-page.js`、`usage-data.js`、`src/shared/usage-data.js`、`src/shared/provider-logo-data.js`、`src/client/provider-logos.js`、`src/client/quota-strip.js`（同步调整 `settings-overview.js:9`、`settings.js:28`）。
  7. 清理 Settings 中 `Plugins`、`Usage`、`local-agents`、`computer`、`browser` 导航与搜索项。
- **门禁**：`rt-contract --write` + `build` + `check` + CUA/Browser/Team 核心测试。

### Batch 5 — 轻量独立功能（Canvas/Reader、Appearance/Fonts、1Password）
- **目标**：移除 3 块可独立于 DSH 的轻量功能并妥善迁移历史状态。
- **改动**：
  1. `Canvas / Reader`：删除 `src/host/side-app.js`（含 `/api/bot-canvas/`）、`src/client/canvas-app.js`、`src/client/reader-app.js`、`src/client/side-app-{opens,card,article,icons,styles}.js`、`src/client/side-file-*.js`；**保留总注册表 `src/client/side-apps.js`**，仅摘除 canvas/reader 两项。
  2. `Appearance / Fonts`：删除 `src/host/appearance.js`、`src/client/appearance*.js`、`src/host/fonts.js`、`assets/fonts/`、`scripts/build-fonts.py`、`src/shared/reply-fonts.js`、`bot-settings.js:18` 与 `group-settings.js:9` 中 `ChatBackgroundSection`；**保留 `src/shared/appearance.js`**；清 `themes.js:21-23` `@font-face`；将 `index.js:370-435` 旧主题/背景渲染逻辑清理并重置历史自定义 CSS/背景图偏好；将 `LOOK_ITEMS` 移入 `GeneralPage`（去掉 `settings.js:155` 排除）并删 `Appearance` 分组。
  3. `1Password (op://)`：删除 `src/host/secret-providers/*`，改写 `src/host/secrets.js` 去掉 `kind: 'external'` 主干分支，移除 `channel.js:10,992` `validateOnePasswordConfig`，给旧 `secrets.json` 中的 external 条目做降级迁移（隐藏并提示），**保留本地 `Secrets` 核心**。
- **门禁**：`rt-contract --write` + `build` + `check` + Secrets/Sidebar/Settings 测试。

### Batch 6 — 记忆引擎一体化（`embedded-memory` 转正）
- **前置硬门禁（必做）**：先备份 `~/.dsh/dk-dsh-bots/memory` 与 `~/.dsh/dk-dsh-bots/plugins/memory` 到安全备份目录。
- **改动**：
  1. 完善 `src/host/memory-facade.js`（~300 行），正式接管全部记忆契约（保持 `rt.*` 命名不变）：
     - `bot-memory` 系统提示段（名称与 order `10320` 严格不变，避免前缀缓存失效，`bot-access-policy.js:81` 引用它）；
     - `memoryEndpoint`、`memoryEdit / memoryAdd`（`mobile.js:1778-1779`）、`renewMemory`（`parts.js:2592,2637,4608`）、`archiveBotMemory / archiveGroupMemory`（`roster.js:1709,1849`）、`memoryNews / memoryReviews`、`hasGroupMemory`、`flushMemoryBeforeCompaction`、`freshMemoryView`、`learningMemoryLines`、`memoryEnabled: true`；
     - `botShot` 与 `projectMemoryForGroup / projectGroupMemoryMessage`（群保险库脱敏，防止 `secrets.js:2348` 静默退化）；
     - `config.memory === false` 桩分支（原 `memory.js:126-140`）。
  2. 改写 `src/host/memory-engine-bridge.js` 资格判定：`config.memory !== false` 即挂载内置 `embedded-memory`（`dk-dsh-mem 0.0.2`）；若检测到 `plugins/memory/registry.json` 且 `active === 'dk-dsh-mem'`，自动迁移（沿用同一 `memRoot = home/memory`，写入 `.embedded-engine.json` marker，将 `registry.json` 改名为 `.migrated` 并保留 slot 以便回滚）。
  3. 删除 `src/host/memory.js`、`memory-review.js`、`memory-tidy.js`、`memory-pending.js`、`memory-search.js`、`src/host/memory-packages.js`、`src/client/capability-settings.js` 中 `MemoryPackage` UI（同步清 `settings-palette.js` 相关项）。
  4. **保留** `src/host/memory-entries.js`、`src/host/memory-copy.js`、`src/host/memory-legacy-import.js`。
  5. 确认下一阶段 Auto-Dream 所需的 7 项预留接口全部就位（见第五节）。
- **门禁**：`rt-contract --write` + `build` + `check` + 记忆与隐私脱敏专项测试 + 副本数据目录启动迁移验证（严禁直接拿未备份的日常目录试错）。

### Batch 7 — 全量收尾与验收
- **改动**：
  1. 清理 `package.json`：卸载 14 个依赖（含 B4 后的 `semver`），清理残留的 `exports` / `files` / `bin` / `scripts`。
  2. 清理漏盘孤儿文件：`dev/learning-eval.mjs`、`dev/learning-eval/`、`dev/read-page-check.mjs`、`dev/desktop-linux/read-check.mjs`、`src/client/tray-status.js`、`src/client/notification-watcher.js`、`src/client/notifications.js`、`src/shared/engine-bundles.js`，以及剩余 ~15 处 `dsBotApp` 引用。
  3. 清理 i18n 死词条（`src/client/locales/*`）及失效测试文件（粗估涉及 api/local-agents/usage/computer/phone/IM/connectors 相关测试）。
  4. 核对 Settings 最终为 **5 组 10 页**且无死链接/空页。
- **验收**：`node scripts/rt-contract.mjs --write`、`npm run build`、`npm run check`、`npm run test:repo` 全量通过。

---

## 五、下一阶段规划（另起任务）：将 `Learning` 内化到 `Auto-Dream`

本轮 Batch 0–7 完成后，另起任务在一体化 `embedded-memory` 的 `Auto-Dream`（做梦巩固阶段）中实现内化版 `Learning`：在巩固跨多轮/跨会话沉淀的 `feedback` / `project` 记忆时，顺带产出可选 `proposals`（Skill 提案 → 经审批写入保留的 `Capabilities`；`AGENTS.md` 提案 → 经审批写入仓库）。

**Batch 6 必须提前预留的 7 项接口 / 契约：**
1. `memory-facade.js` 保留通用 `rt.botShot(bot, system, text, tag, { reviewRoute, signal })`（带 cacheKey 与请求标签）。
2. 保留 `rt.learningMemoryLines`（`memory-engine-bridge.js` 已有实现）。
3. 保留 `Capabilities` 写入口：`capabilitySave(..., { ui: false })`、`bot-capability`、`canBotEditCapability / validateCapabilityName`。
4. 在宿主适配器契约中预留可选钩子（如 `guards.onDreamComplete / onProposal`），参照 `onMemoryChanged`（bridge `:1770`）与 `contract.js:88` 的 `OPTIONAL_GUARD_FUNCTIONS`。
5. 保留 `state.prefs.learning` 键位与 Inbox 提案卡的数据形状。
6. 保留 `prefs.memoryReviewModel` 与 `memoryEnabled: true`（保证设置项 `memoryReviewAvailable` 不消失）。
7. Dream 产物必须经过 `secretGuard`（`looksSecret`），严格遵守私有 Bot 隔离与群保险库脱敏（`projectMemory*`），并继续排除 Worker 会话（`session-dk-worker-*`）。
