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
- `packages/dk-dsh-deep-view/assets/deep-view-rich.js`
- `packages/dk-dsh-deep-view/src/react/vendor-css.generated.js`
- `packages/dk-dsh-deep-view/src/react/map-worker.generated.js`

以上产物在仓库中随源码一并跟踪（`npm run build` 更新 `client.js` 与 `assets/deep-view-rich.js`，`rt-contract.mjs --write-types` 更新 `src/host/rt-types.d.ts`，`packages/dk-dsh-deep-view` 内置前端富视图打包资产超过 1 MiB 且含打包后第三方 CSS/JS 变量）。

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
test/optional-b-plugins.test.js sk[-](host-should-never-leak|bot-isolated-ocr)
test/stranded-running-settle-3783.test.js (claimToken:[[:space:]]*(claim|cIdle)\.claimToken|expectedClaimToken:[[:space:]]*wStartup\.claimToken|continuationToken:[[:space:]]*'tok-)
test/fixtures/office/* ^binary content changed$

# B 类独立包 packages/dk-dsh-deep-view：构建资产与第三方库符号误报
packages/dk-dsh-deep-view/assets/deep-view-rich.js (^bytes=[0-9]+ exceeds 1 MiB$|token:this\._singleWheelWait|this\.gullet\.expandNextToken|sk[-]background-color-props|console\.log)
packages/dk-dsh-deep-view/src/react/chart.jsx fit\(
packages/dk-dsh-deep-view/src/react/map-worker.generated.js console\.(log|debug)
packages/dk-dsh-deep-view/src/react/rich-styles.js --xy-minimap-mask-
packages/dk-dsh-deep-view/src/react/vendor-css.generated.js --xy-minimap-mask-

# B 类独立包 packages/dk-dsh-connectors-oauth：OAuth/API 协议字段名与测试占位串
packages/dk-dsh-connectors-oauth/src/gateway.js http[:]//127\.0\.0\.1:8080[@]evil\.com
packages/dk-dsh-connectors-oauth/src/mail/index.js (DSH_GOOGLE_OAUTH_CLIENT_SECRET|rt\.secretValue\(passwordName\)|client_secret:[[:space:]]*client\.secret)
packages/dk-dsh-connectors-oauth/src/oauth.js (client_secret:[[:space:]]*(stored\.clientSecret|full\.client_secret)|clientSecret:[[:space:]]*(full|resolved\.clientInformation)\.client_secret|secret[[:space:]]*=[[:space:]]*clientVia|token:[[:space:]]*body\.access_token)
packages/dk-dsh-connectors-oauth/src/x/api.js ('CONNECTOR_X_(BEARER|ACCESS|REFRESH|CLIENT)_(TOKEN|SECRET)'|raw\.trim\(\)|replace\(/\^bearer|validateBearerToken\(token\)|validateClientSecret\(clientSecret\)|refresh_token:[[:space:]]*safeRefresh|token:[[:space:]]*safeToken)
packages/dk-dsh-connectors-oauth/src/x/index.js (readApiToken\(\)|readOAuthClientSecret\(\)|pending\.clientSecret|tokens\.accessToken|validateClientSecret\(|validateBearerToken\(|clientSecret:[[:space:]]*priorClientSecret)
packages/dk-dsh-connectors-oauth/test/gateway.test.js (real-secret-token-|token[:][[:space:]]*upstreamToken|127\.0\.0\.1:8080[@]evil\.com|seenApiKey[[:space:]]*=[[:space:]]*u\.searchParams|api_key[=]super-secret-qkey|apiKey[:][[:space:]]*'super-secret-qkey'|custom-secret)
packages/dk-dsh-connectors-oauth/test/mail.test.js @(163\.com|corp\.io|custom-company\.org|evil\.com|evil\.org|Example-Company-Very-Long-Domain\.com|example\.com|example\.org|foxmail\.com|gmail\.com|qq\.com)
packages/dk-dsh-connectors-oauth/test/oauth.test.js (clientSecret:[[:space:]]*'manual-sec'|access_token:[[:space:]]*'flow-access')
packages/dk-dsh-connectors-oauth/test/plugin.test.js (top-secret-upstream-token|u@example\.com|CONNECTOR_X_BEARER_TOKEN:[[:space:]]*'x-bearer')
packages/dk-dsh-connectors-oauth/test/x.test.js (access_token:[[:space:]]*'x-access-1'|'must-be-dropped')

# B 类独立包 packages/dk-dsh-im-adapters：IM 平台 Schema/协议字段与测试假凭据
packages/dk-dsh-im-adapters/src/adapters/dingtalk.js (z\.string\(\)\.required\(\)|appsecret:[[:space:]]*this\.clientSecret|'x-acs-dingtalk-access-token':|access_token:[[:space:]]*accessToken|clientSecret:[[:space:]]*this\.clientSecret)
packages/dk-dsh-im-adapters/src/adapters/discord.js (z\.string\(\)\.required\(\)|token:[[:space:]]*data\.token|token:[[:space:]]*this\.token)
packages/dk-dsh-im-adapters/src/adapters/slack.js (z\.string\(\)\.(default|required)\(|botToken[[:space:]]*=[[:space:]]*(rawSecret|parsed\.botToken)|appToken[[:space:]]*=[[:space:]]*parsed\.appToken|token[[:space:]]*=[[:space:]]*this\.botToken|token:[[:space:]]*this\.appToken)
packages/dk-dsh-im-adapters/src/adapters/telegram.js z\.string\(\)\.required\(\)
packages/dk-dsh-im-adapters/src/adapters/wecom.js (z\.string\(\)\.required\(\)|secret:[[:space:]]*this\.secret)
packages/dk-dsh-im-adapters/src/adapters/weixin.js (z\.string\(\)\.required\(\)|contextToken[[:space:]]*=[[:space:]]*this\.contextTokenFor|context_token:[[:space:]]*contextToken|secret:[[:space:]]*state\.botToken)
packages/dk-dsh-im-adapters/src/transport/socket.js password[[:space:]]*=[[:space:]]*parsed\.password
packages/dk-dsh-im-adapters/test/* (wx-secret|dt-secret|wc-secret|dc-secret|xoxb-secret|dt-access-1|dt-secret-1|ix-tok-1|dc-tok-1|xoxb-(good|bad)|xapp-1|wc-secret-1|http[:]//user[:]pass[@]127\.0\.0\.1|wx-bot-token-99|context_token:[[:space:]]*'ctx-)

# B 类独立包 packages/dk-dsh-ocr：测试占位 API Key 与路径
packages/dk-dsh-ocr/test/ocr.test.js (sk[-](ocr-1|host-leak|other|env-leak|isolated-[12]|super-secret-xyz)|https[:]//user[:]pass[@]api\.deepseek\.com|[/]Users[/]test[/]\.dsh)

# Stage 2 单元测试秘密拦截占位串（非真实密钥）
test/dream-learning.test.js (sk[-]abcdefghijklmnopqrstuvwxyz123456|ghp[_]1234567890abcdefghijklmnop)
test/embedded-memory.test.js sk[-]1234567890abcdefghijklmnop

# DS-Bot v0.4.14 回溯引入：内部协调锁字段、测试占位串与 GC 子进程输出误报
test/coordination-db.test.js claimToken:[[:space:]]*claim\.claimToken
test/group-part-rollover-deadlock-3770.test.js (claimToken:[[:space:]]*((claimed|claim[123]|preClaim)\.claimToken|'clm-old-unverified')|coordClaimToken:[[:space:]]*(claimed|claim[123])\.claimToken|token:[[:space:]]*'test-lock-[12]'|originalToken[[:space:]]*=[[:space:]]*pendingBefore\[0\]\.continuationToken|(continuationToken|coordContinuationToken):[[:space:]]*admittedTok)
test/group-long-history-hotpath-4083.test.js console\.log\('GC_RESULT

# 内置 Edge 移动网关与 PWA：SQLite/DOM 字段表达式与单测假凭据误报（非真实密钥）
src/edge/store.js ((insert|revoke|touch)Token:[[:space:]]*db\.prepare\(|secret[[:space:]]*=[[:space:]]*excluded\.secret|secret:[[:space:]]*row\.secret)
src/edge/web/app.js (token:[[:space:]]*localStorage\.getItem\(TOKEN_KEY\)|pushSecret:[[:space:]]*document\.getElementById\('push-secret'\)|secret[[:space:]]*=[[:space:]]*els\.pushSecret\.value\.trim\(\))
test/edge-push.test.js (secret:[[:space:]]*secret16|secret:[[:space:]]*'whsec_test')

# 飞书方式 C 单向推送驱动：协议字段表达式与单测假凭据误报（非真实密钥）
bin/edge-cli.mjs appSecret[[:space:]]*=[[:space:]]*required\(flags,[[:space:]]*'app-secret'\)
src/edge/push.js (app_secret|client_secret):[[:space:]]*feishuCfg\.appSecret
test/edge-cli.test.js (secret[[:space:]]*=[[:space:]]*'fs_super_secret_value_123'|tenant_access_token:[[:space:]]*'tok_cli_test')
test/edge-gateway-http.test.js (appSecret:[[:space:]]*'(secret_mode_c|sec_auth_only)'|secret:[[:space:]]*'16-byte-secret!!'|access_token:[[:space:]]*'u_tok_mock'|SECRET_KEY:[[:space:]]*'SUPER_SECRET')
test/edge-push.test.js appSecret:[[:space:]]*'sec_very_secret'
```
