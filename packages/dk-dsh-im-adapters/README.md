# dk-dsh-im-adapters

Standalone DSH Satori `Adapter` subclasses and `ImConnectorPlatform` descriptors for the six IM platforms not bundled in upstream DSH:

- `weixin` — WeChat iLink long-polling, AES-128-ECB CDN encryption, strict SSRF host validation, two-tier monotonic `context_token` tracking, and interactive QR provisioning (`provision`).
- `dingtalk` — DingTalk Stream WebSocket callback gateway, tenant `appToken` management, `sessionWebhook` delivery with OpenAPI (`batchSend` / `groupMessages`) fallback on `300001`.
- `wecom` — WeCom (`openws.work.weixin.qq.com`) AI Bot WebSocket protocol, subscribe/ping heartbeat, passive `req_id` reply serialization & active `aibot_send_msg`, `template_card` interactive buttons, and AES-256-CBC media decryption.
- `telegram` — Telegram Bot API long-polling (`getUpdates`), HTML/text modes with inline keyboards, `editMessageText` / `deleteMessage` streaming, and `PHOTO_INVALID_DIMENSIONS` fallback to `sendDocument`.
- `discord` — Discord Gateway WebSocket (hello/heartbeat/identify/resume/sequence tracking), chunked markdown & component action-row buttons, multipart media uploads, and in-place message edit/delete.
- `slack` — Slack Socket Mode WebSocket + Web API (`chat.postMessage`, `chat.update`, `chat.delete`, `files.getUploadURLExternal` + `files.completeUploadExternal` with upload host validation) and Block Kit actions.

## Exports

- `.` — Cordis plugin (`name`, `inject`, `Config`, `apply`), `ADAPTER_CLASSES`, `PLATFORMS`, `PLATFORM_FACTORIES`, `createPlatforms`, `PLATFORM_IDS`, `PLATFORM_METADATA`.
- `./adapters/{weixin,dingtalk,wecom,telegram,discord,slack}` — Per-platform `<Platform>Adapter`, `<Platform>Config`, `<Platform>Options`, `create<Platform>Platform`, `<platform>Platform`.
- `./transport/{media,retry,socket}` and `./format` — Self-contained bounded-fetch, retry/backoff, proxy-aware WebSocket loader, and HTML/Markdown chunking helpers.

## Verification

```bash
node --test test/*.test.js
```
