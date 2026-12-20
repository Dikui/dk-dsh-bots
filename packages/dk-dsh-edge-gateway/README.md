# dk-dsh-edge-gateway

Optional `dk-dsh-bots` addon providing the loopback Edge mobile gateway (`127.0.0.1:17900`), mobile Web PWA (`src/web/`), Feishu OAuth & one-way reminder card push, Bark push, and HMAC-signed Webhook push on top of the `dkBots` Cordis service exposed by `dk-dsh-bots`.

Not installed by default with `dk-dsh-bots` and **not** a standalone DSH plugin (DSH only installs `dk-dsh-bots`). Zero external npm dependencies (uses Node 24 built-ins including `node:sqlite`).

## Usage

Install this addon into `dk-dsh-bots`'s data directory (`~/.dsh/dk-dsh-gateway/addon/`) and manage it with `bin/edge-cli.mjs`:

```bash
node bin/edge-cli.mjs install --port 17900
node bin/edge-cli.mjs user add --id alice --name Alice
node bin/edge-cli.mjs token create --user alice --label iphone
node bin/edge-cli.mjs grant add --user alice --bot <botId>
node bin/edge-cli.mjs status
```

Restart Desktop DSH after `install`. `dk-dsh-bots` automatically loads the addon from `~/.dsh/dk-dsh-gateway/addon/` on startup and preserves it across future `dk-dsh-bots` upgrades. To remove it:

```bash
node bin/edge-cli.mjs uninstall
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
