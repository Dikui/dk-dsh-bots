# dk-dsh-connectors-oauth

Standalone DeepSeek Harness (DSH) Cordis plugin and ESM library providing:

- **OAuth 2.0 / MCP Auth (`./oauth`)**: Protected Resource Metadata & Authorization Server discovery, PKCE (`S256`) browser flow, CIMD (`client_id_metadata_document_supported`), RFC 7591 Dynamic Client Registration (DCR), origin-locked token rediscovery/refresh, GitHub Device Flow, and CSP-nonce-hardened loopback redirect server (`createOAuthFlow`, `startRedirectServer`).
- **Non-Extracting Bearer Gateway (`./gateway`)**: Local loopback HTTP proxy (`createBearerGateway` / `createGateway`) injecting real credentials strictly at upstream egress, protecting MCP client configurations with per-process random nonces (`timingSafeEqual`), enforcing strict HTTPS/loopback SSRF URL validation, blocking credential-carrying redirects (`redirect: 'manual'`), redacting credentials from logs/errors, enforcing read-only `tools/list` filtering & `tools/call` refusal, and preventing non-idempotent `tools/call` replay on expired MCP sessions.
- **Connector Catalog (`./catalog`)**: Built-in service catalog (`CONNECTOR_CATALOG` / `CATALOG`), categories, secret naming helpers, and custom connector ID generation.
- **Mailbox Connector (`./mail`)**: IMAP + SMTP (`imapflow` + `nodemailer`) and Gmail REST API (`connectGmail`) backends, provider presets (`qq`, `163`, `126`, `gmail`, `icloud`), HTML-to-text conversion, transactional send-card reconciliation, and `mail_*` tools (`createMailConnector`).
- **X Connector (`./x`)**: Headless Grok CLI runner (isolated `GROK_HOME` & `--leader-socket` version gate), X Platform API v2 Bearer Token mode, X OAuth 2.0 PKCE mode, and up to 14 `x_*` tools (`createXConnector`).

## Usage as a DSH Cordis Plugin

```js
import * as connectorsPlugin from 'dk-dsh-connectors-oauth'

ctx.plugin(connectorsPlugin, {
  // Optional: enable standalone gateway, mail, or X connectors
})
```

## Subpath Exports

- `dk-dsh-connectors-oauth` — Cordis plugin (`name`, `inject`, `apply`) + all factories (`createOAuthFlow`, `createBearerGateway`, `createMailConnector`, `createXConnector`, `CONNECTOR_CATALOG`)
- `dk-dsh-connectors-oauth/oauth` — OAuth discovery, PKCE, CIMD, DCR, device flow, and loopback redirect server
- `dk-dsh-connectors-oauth/gateway` — Non-extracting bearer token injection proxy & URL/SSRF guards
- `dk-dsh-connectors-oauth/catalog` — Service catalog & secret key naming helpers
- `dk-dsh-connectors-oauth/mail` — Mailbox connector (`createMailConnector`, `install`, presets, transport)
- `dk-dsh-connectors-oauth/x` — X connector (`createXConnector`, `install`, API v2, runner, installer)

## Testing

```bash
npm test
```
