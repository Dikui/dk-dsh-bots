# dk-dsh-edge-gateway

Optional standalone DeepSeek Harness (DSH) plugin providing the loopback Edge mobile gateway (`127.0.0.1:17900`), mobile Web PWA (`src/web/`), Feishu OAuth & one-way reminder card push, Bark push, and HMAC-signed Webhook push on top of the `dkBots` Cordis service exposed by `dk-dsh-bots`.

Not installed by default with `dk-dsh-bots`. Zero external npm dependencies (uses Node 24 built-ins including `node:sqlite`).

## Usage

Install `packages/dk-dsh-edge-gateway` into your DSH profile alongside `dk-dsh-bots`, then enable and manage it with `bin/edge-cli.mjs`:

```bash
node bin/edge-cli.mjs enable --port 17900
node bin/edge-cli.mjs user add --id alice --name Alice
node bin/edge-cli.mjs token create --user alice --label iphone
node bin/edge-cli.mjs grant add --user alice --bot <botId>
node bin/edge-cli.mjs status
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
