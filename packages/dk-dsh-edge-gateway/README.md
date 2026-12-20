# dk-dsh-edge-gateway

Optional `dk-dsh-bots` addon providing the loopback Edge mobile gateway (`127.0.0.1:17900`), mobile Web PWA (`src/web/`), Feishu OAuth & one-way reminder card push, Bark push, and HMAC-signed Webhook push on top of the `dkBots` Cordis service exposed by `dk-dsh-bots`.

Not installed by default with `dk-dsh-bots` and **not** a standalone DSH plugin (DSH only installs `dk-dsh-bots`). Zero external npm dependencies (uses Node 24 built-ins including `node:sqlite`).

## Usage

Install this addon into `dk-dsh-bots`'s data directory (`~/.dsh/dk-dsh-gateway/addon/`) via `dk-dsh-bots`'s `bin/edge-addon.mjs` (or directly via `bin/edge-cli.mjs install` inside a repo checkout):

```bash
node ../../bin/edge-addon.mjs install --port 17900
node ../../bin/edge-addon.mjs status
node ../../bin/edge-addon.mjs cli user add --id alice --name Alice
node ../../bin/edge-addon.mjs cli token create --user alice --label iphone
node ../../bin/edge-addon.mjs cli grant add --user alice --bot <botId>
```

When run outside a git checkout, `bin/edge-addon.mjs install` downloads this directory from the public GitHub repository `Dikui/dk-dsh-bots` (supports `--source <dir|.tgz|url>`, `--ref <tag|sha>`, and `DK_EDGE_ADDON_URL`). `dk-dsh-bots` hot-loads, hot-reloads on `config.json`/addon changes, and hot-unloads automatically without restarting Desktop DSH, and preserves `~/.dsh/dk-dsh-gateway/addon/` across upgrades. To pass Feishu secrets safely without CLI history exposure, use `--app-secret-stdin` or `DK_EDGE_FEISHU_APP_SECRET`. To remove the addon:

```bash
node ../../bin/edge-addon.mjs uninstall
```

Local interactive demo (does not touch `~/.dsh` or port `17900`):

```bash
node src/demo-server.mjs
```

See `../../docs/edge-mobile-guide.md` for full mobile Web, Feishu Web App + one-way push, and reverse proxy guidance.

## Verification

```bash
npm test
```
