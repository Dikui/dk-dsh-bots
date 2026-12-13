# 0005. 复用官方侧边栏插槽与原生聊天流，独立承接双向看板工作台

Status: accepted

深度覆写 DSH 原生聊天气泡与工具渲染 DOM 会在 DSH 版本升级时带来持续维护负担，且当前仅面向单人桌面使用并暂缓 IM 接入。因此我们采用 **DSH 原生聊天流 + 双态表面切换（`agent` / `bot`） + 独立 `dk-avatar/v1` 3D SDF 动态角色体系** 的克制整合策略，在保持与 `dsh 0.3.0-rc.1` 稳定共生的同时完整对齐 DS-Bot 的视觉体验。

## Considered Options

- **全量自绘聊天流与长期独占主侧栏**：视觉一致性高，但会破坏 DSH 原生会话与工作区心智，且与 DSH 升级产生持续冲突。
- **在普通 `New Session` 旁硬塞按钮与 `Bots Workbench` 列表项**：阶段 0 探针已实证该做法会挤压 `+ New Session` 且割裂主视口（对应问题已复盘关闭）。
- **底部胶囊双态切换 + 仅 Bot 模式接管侧栏/灵动岛顶栏 + 原生右栏抽屉 + `dk-avatar/v1` 3D SDF 动态头像（已选）**：
  - 在原生 DSH 模式（`agent`）：严格零侵扰，仅在 `sidebar.footer.action`（用户栏上方）渲染紧凑 `Bots` 胶囊按钮；`conversation.session.header.actions` 仅在当前会话归属 `dk-bot` 时显示轻量上下文胶囊，普通会话返回 `null`。
  - 在 Bot 模式（`bot`）：通过动态优先级安全接管 `sidebar` 与 `conversation.session.header`，呈现 DS-Bot 同款 264px 极简侧栏（含 60px Main Bot 主卡片、无边框列表、底部 `返回 DSH` 退出胶囊）与 40px 居中毛玻璃灵动岛顶栏及浮动 `IslandPod`；主聊天流仍 100% 复用 DSH 原生组件。
  - 右侧面板复用 `sidebar.right.pane.tab` / `sidebar.right.pane.tab.title` 与 `ctx.sidebarRight`，承接 320px `DetailsDrawer`（看板 / 记忆 / 知识 / 巡检四段分段控件）与原生 `<dialog>` 弹窗（冻存参数审批、记忆详情、CoW 回滚、检索等）。
  - 头像渲染全面采用原创 `dk-avatar/v1` 3D SDF 动态引擎（见 [`avatar-spec.md`](../specs/avatar-spec.md)），内置 6 款原创角色，杜绝第三方或 DS-Bot 鲸鱼徽标。

## Consequences

- `surfaceMode`（`agent` / `bot`）持久化于 `localStorage['dk-dsh-bots:mode']` 并默认为 `'agent'`，任何切换、卸载或热重载均保证完整回收 `sidebar`、`conversation.session.header` 接管条目、样式节点、`<dialog>`、时钟及定时器。
- 不依赖 `@deepseek-ai/dsh-client-ui-primitives`，全部样式从 DSH `--dsw-alias-*` 变量派生并兼容浅/深色主题；`sidebar` 与 `conversation.session.header` 接管条目通过动态读取 `ctx.slots.entries` 计算最低不冲突 `priority`。
- 消息流、看板事件、记忆检索（SQLite FTS5 trigram）、参数冻存审批与 3D SDF 头像状态机保持接口解耦，为后续阶段 1–4 后端真实数据与持久化打下清晰契约。
