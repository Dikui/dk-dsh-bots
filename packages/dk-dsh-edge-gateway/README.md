# dk-dsh-edge-gateway

Optional `dk-dsh-bots` addon (`addonApiVersion: 2`) providing a pure stateless Remote MCP (`2025-11-25`) Streamable HTTP JSON gateway over loopback (`127.0.0.1:17900`) on top of the `dkBots` v2 Cordis service exposed by `dk-dsh-bots`.

Not installed by default with `dk-dsh-bots` and **not** a standalone DSH plugin (DSH only installs `dk-dsh-bots`). Zero external npm dependencies (uses Node 24 built-ins including `node:sqlite`).

Only two HTTP endpoints exist:
- `GET /v1/health` (unauthenticated)
- `POST /mcp` (Bearer token only; 6 tools: `list_bots`, `send_message`, `answer_input`, `get_run`, `read_messages`, `cancel_run`)

All management UI lives in Desktop DSH (`Settings -> External Access`) via the local `edge-admin` controller registered while holding a real `locked` write lease.

## Usage

Install into `dk-dsh-bots`'s data directory (`~/.dsh/dk-dsh-gateway/addon/releases/<sig>/` + atomic `current.json`) via `dk-dsh-bots`'s `bin/edge-addon.mjs`:

```bash
node ../../bin/edge-addon.mjs install --port 17900
node ../../bin/edge-addon.mjs status
node ../../bin/edge-addon.mjs cli user add --id alice --name Alice --rate 30 --daily 200 --concurrent 4
node ../../bin/edge-addon.mjs cli token create --user alice --label laptop
node ../../bin/edge-addon.mjs cli grant add --user alice --bot researcher
node ../../bin/edge-addon.mjs cli thread list --user alice
node ../../bin/edge-addon.mjs cli connect-info --user alice --url "https://bot.example.com"
```

When run outside a git checkout, `bin/edge-addon.mjs install` downloads this directory from `Dikui/dk-dsh-bots` (supports `--source <dir|.tgz|url>`, `--ref <tag|sha>`, and `DK_EDGE_ADDON_URL`). `dk-dsh-bots` verifies both `addonApiVersion === 2` and manifest `dkBotsAddonApiVersion === 2` before calling `apply()`.

Disable or remove the addon separately when retiring it:

```bash
node ../../bin/edge-addon.mjs cli disable
node ../../bin/edge-addon.mjs uninstall
```

Local Remote MCP demo (does not touch `~/.dsh` or port `17900`):

```bash
node src/demo-server.mjs
```

See `../../docs/edge-mobile-guide.md` for Caddyfile and client setup templates (Claude Code, Codex, `dsh`, and `mcp-remote`).

## Verification

```bash
npm test
```
