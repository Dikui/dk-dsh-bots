# 推送规则

本文件声明 `dk-dsh-bots` 仓库（`connector` 包）的 `safe-push` 仓库级版本文件、必须随源码提交的构建产物与限定扫描豁免。

## 版本文件

- 根目录 [package.json](../../package.json)（`version` 字段）
- 根目录 [package-lock.json](../../package-lock.json)（顶层及 `packages[""]` 两处 `version` 字段）
- 注：`packages/*/package.json` 为拆出的独立可选 DSH 插件包，单独维护自身版本号（当前为 `0.1.0`），不随根 `connector` 修订号联动递增。

## 必须提交的构建产物

- `client.js`
- `assets/deep-view-rich.js`
- `src/host/rt-types.d.ts`

以上产物在仓库中随源码一并跟踪（`npm run build` 更新 `client.js` 与 `assets/deep-view-rich.js`，`rt-contract.mjs --write-types` 更新 `src/host/rt-types.d.ts`）。

## 限定豁免

以下规则仅豁免经逐行核实的代码符号、协议字段、CSS custom property 与测试占位串，禁止使用宽泛通配。

```safe-push-allow
# React props 与内部运行时字段名误报（非真实密钥）
src/client/settings.js resetFilterToken:[[:space:]]*shortcutsResetToken
src/host/dsh-adapter.js (expectedClaimToken(:|[[:space:]]*=[[:space:]]*)(snapshot|owner)\.claimToken|claimToken:[[:space:]]*active\.claimToken)
src/host/parts.js (activeToken[[:space:]]*=[[:space:]]*fillingTails\.get\(sessionId\)|runToken:[[:space:]]*activeToken|liveOverlay\.runToken[[:space:]]*=[[:space:]]*runToken)
src/host/host-guard.js token[[:space:]]*=[[:space:]]*(stripTokenQuotes|afterOwn\.match)
src/host/tools.js secret[[:space:]]*=[[:space:]]*byName\.get\(name\)

# 测试兼容选项名 allowUnscopedMock（warn 10 误报，非 debug/mock 全局开关）
src/host/bot-code-mode.js allowUnscopedMock:[[:space:]]*true
src/host/local-agents/index.js allowUnscopedMock:[[:space:]]*true

# 单元测试人工假数据与占位路径
test/worker-directory.test.js ("token"[:]"do-not-read"|worker@example\.invalid)
test/bot-tool-isolation.test.js (secret:[[:space:]]*'hidden'|internalSecret:[[:space:]]*'never-leak'|internalHostKey:[[:space:]]*'secret-token')
test/deepseek-services.test.js DEEPSEEK_API_KEY:[[:space:]]*'sk-bot-private'
test/bot-access-policy.test.js [/]Users[/]dev[/]\.dsh[/]
test/dsh-im-bridge.test.js (appSecret:[[:space:]]*'sec-(1234|5678)'|rawReplyToken:[[:space:]]*'tok-ref-1'|[/]Users[/]secret[/]keys\.pem)
test/stranded-running-settle-3783.test.js (claimToken:[[:space:]]*(claim|cIdle)\.claimToken|expectedClaimToken:[[:space:]]*wStartup\.claimToken|continuationToken:[[:space:]]*'tok-)
test/fixtures/office/* ^binary content changed$

# Bots 私有 OCR：测试占位 API Key 与路径
test/ocr.test.js (sk[-](ocr-1|host-leak|other|env-leak|isolated-[12]|super-secret-xyz)|https[:]//user[:]pass[@]api\.deepseek\.com|[/]Users[/]test[/]\.dsh)
test/bot-ocr.test.js (sk[-](bot-ocr-isolated|ocr-test-key|host-ocr-key|bot-own-key)|SECRET_XYZ_12345)
test/bots-service.test.js SECRET_KEY:[[:space:]]*'SUPER_SECRET'

# Stage 2 单元测试秘密拦截占位串（非真实密钥）
test/dream-learning.test.js (sk[-]abcdefghijklmnopqrstuvwxyz123456|ghp[_]1234567890abcdefghijklmnop)
test/embedded-memory.test.js sk[-]1234567890abcdefghijklmnop

# DS-Bot v0.4.14 回溯引入：内部协调锁字段、测试占位串与 GC 子进程输出误报
test/coordination-db.test.js claimToken:[[:space:]]*claim\.claimToken
test/group-part-rollover-deadlock-3770.test.js (claimToken:[[:space:]]*((claimed|claim[123]|preClaim)\.claimToken|'clm-old-unverified')|coordClaimToken:[[:space:]]*(claimed|claim[123])\.claimToken|token:[[:space:]]*'test-lock-[12]'|originalToken[[:space:]]*=[[:space:]]*pendingBefore\[0\]\.continuationToken|(continuationToken|coordContinuationToken):[[:space:]]*admittedTok)
test/group-long-history-hotpath-4083.test.js console\.log\('GC_RESULT

# 独立可选包 packages/dk-dsh-edge-gateway：SQLite/DOM 字段表达式、飞书协议字段与单测假凭据误报（非真实密钥）
packages/dk-dsh-edge-gateway/src/store.js ((insert|revoke|touch)Token:[[:space:]]*db\.prepare\(|secret[[:space:]]*=[[:space:]]*excluded\.secret|secret:[[:space:]]*row\.secret)
packages/dk-dsh-edge-gateway/src/web/app.js (token:[[:space:]]*localStorage\.getItem\(TOKEN_KEY\)|pushSecret:[[:space:]]*document\.getElementById\('push-secret'\)|secret[[:space:]]*=[[:space:]]*els\.pushSecret\.value\.trim\(\))
packages/dk-dsh-edge-gateway/bin/edge-cli.mjs appSecret[[:space:]]*=[[:space:]]*required\(flags,[[:space:]]*'app-secret'\)
packages/dk-dsh-edge-gateway/src/push.js (app_secret|client_secret):[[:space:]]*feishuCfg\.appSecret
packages/dk-dsh-edge-gateway/test/edge-cli.test.js (secret[[:space:]]*=[[:space:]]*'fs_super_secret_value_123'|tenant_access_token:[[:space:]]*'tok_cli_test')
packages/dk-dsh-edge-gateway/test/edge-gateway-http.test.js (appSecret:[[:space:]]*'(secret_mode_c|sec_auth_only)'|secret:[[:space:]]*'16-byte-secret!!'|access_token:[[:space:]]*'u_tok_mock'|SECRET_KEY:[[:space:]]*'SUPER_SECRET')
packages/dk-dsh-edge-gateway/test/edge-push.test.js (secret:[[:space:]]*secret16|secret:[[:space:]]*'whsec_test'|appSecret:[[:space:]]*'sec_very_secret')
```
