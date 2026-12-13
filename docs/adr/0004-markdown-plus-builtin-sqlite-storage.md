# 0004. Markdown 文件与内置 `node:sqlite` 混合存储

Status: accepted

结合已确认的长会话 FTS5 全文回查、双向共享看板、可靠唤醒队列以及人可直读手改长期记忆的需求，我们决定采用纯 Markdown 与 Node 内置 `node:sqlite` 混合存储，不再引入外部数据库或向量数据库。人设、核心记忆、主题 Wiki、月度流水账与软归档以 Markdown 落盘（审计历史存于 Bot 不可写外部目录），结构化看板、Outbox 唤醒队列、单向派活与 FTS5 `trigram` 历史索引全部存入 `node:sqlite`。

## Considered Options

- **纯 JSON/Markdown 文件 + 内存 BM25**：难以可靠支持并发乐观锁、事务性唤醒队列与毫秒级跨段中文全文回查。
- **引入外部向量数据库或第三方 SQLite 原生绑定**：增加编译部署与运维复杂度，本机实测 DSH `0.3.0-rc.1` 内置 Node `v24.22.3` 的 `node:sqlite` 与 FTS5 `trigram` 已开箱可用。
- **Markdown + 内置 `node:sqlite` 混合（已选）**：零外部依赖即可兼顾人可读可改的记忆文件与强事务结构化状态机。

## Consequences

- 同一 `DSH_HOME` 下若存在多宿主实例（如桌面端与 Web），仍需配套 `state.lock` 单写者进程锁（及 macOS WAL 模式管理）保护文件与数据库并发写入。
