---
name: setup-edge-feishu
description: Install the optional dk-dsh-edge-gateway addon for dk-dsh-bots and configure public HTTPS access plus a Feishu Web App with team auto-provision end to end. Use when the user asks to install the Edge gateway addon, connect dk-dsh-bots to Feishu, or let Feishu teammates open and use Bots directly.
---

# Install Edge Gateway Addon and Configure Feishu

Carry out the setup end to end, skipping any step whose target state is already verified.

## Hard Rules

1. **Single DSH plugin**: Never install `dk-dsh-edge-gateway` into `~/.dsh/profiles/*`. Always install it through `dk-dsh-bots`'s `bin/edge-addon.mjs` into `$DSH_HOME/dk-dsh-gateway/addon/`.
2. **Safe secrets**: Never pass `App Secret` as a CLI flag argument and never print it. Always pipe it via `--app-secret-stdin` (or `DK_EDGE_FEISHU_APP_SECRET`).
3. **Least-privilege shared Bots**: Never expose the user's personal Main Bot (`Chief` or similar full-access Bot) by default. Ask the user to confirm or create a dedicated shared Bot with reduced host permissions and its own workspace folder.
4. **Auth & approval boundaries**: Never ask for passwords or bypass login/CAPTCHA gates. When Feishu requires QR sign-in, admin approval, or app publication confirmation, pause and ask the user to complete that step in the browser.

## Steps

### 1. Inspect current state
- Locate `<dk-dsh-bots>/bin/edge-addon.mjs` (in the installed plugin folder or repo root).
- Run `node <edge-addon> status` to check `installed`, `enabled`, `port`, `feishuConfigured`, and `feishuAutoProvision`.
- Check whether `http://127.0.0.1:17900/v1/health` responds, whether a public HTTPS tunnel (such as `frpc` or Caddy) is already running, and list current Bots from `$DSH_HOME/dk-dsh-bots/state.json`.
- **Done when**: You know which of Steps 2–5 are already complete and which still need action.

### 2. Install and hot-start the Edge gateway addon
- If `installed` is `false` (or the user asked to upgrade), run:
  `node <edge-addon> install --port 17900`
  (Local repo installs copy directly; standalone plugin installs download from public `https://github.com/Dikui/dk-dsh-bots`. Pass `--source <dir|.tgz|url>` for offline/mirror installs.)
- Poll `http://127.0.0.1:17900/v1/health` for a few seconds (`dk-dsh-bots` hot-loads within ~2s without restarting DSH).
- **Exception**: If the running `dk-dsh-bots` version predates hot-loading, ask the user to update/restart Desktop DSH once and re-check `/v1/health`.
- **Done when**: `GET http://127.0.0.1:17900/v1/health` returns `{"ok":true,"writable":true}`.

### 3. Verify public HTTPS tunnel
- Confirm the public HTTPS domain (for example `https://bot.example.com`) forwards strictly to `127.0.0.1:17900` and never exposes DSH's desktop port (`3180`).
- If no tunnel exists yet, guide the user to point their reverse proxy/tunnel (`Caddy + frps/frpc` or equivalent; see `docs/edge-mobile-guide.md`) at `127.0.0.1:17900`.
- **Done when**: `GET https://<domain>/v1/health` returns `{"ok":true,"writable":true}`.

### 4. Configure the Feishu custom enterprise app
- Skip if `feishu status` already shows `configured: true`, `webBaseUrl: "https://<domain>"`, and `hasSecret: true` (unless updating scope or rotating credentials).
- Open `https://open.feishu.cn/app` (if login is required, pause for the user to scan QR). Create or select one enterprise custom app and configure:
  1. **Web App**: set both desktop and mobile home URLs to `https://<domain>/`.
  2. **Security Settings → Redirect URL**: add `https://<domain>/v1/auth/feishu/callback`.
  3. **Bot**: enable Bot and grant `im:message:send_as_bot` (no event subscription or WebSocket needed).
  4. **Availability & Publish**: set the availability scope to the target teammates/departments and submit/publish the version (pause for admin confirmation if needed).
- Pipe the app credentials into `edge-cli` without echoing the secret:
  ```bash
  printf '%s' "$APP_SECRET" | node <edge-addon> cli feishu set \
    --app-id "<cli_xxx>" \
    --app-secret-stdin \
    --link-mode web_app \
    --web-url "https://<domain>"
  ```
- **Done when**: `node <edge-addon> cli feishu status` reports `configured: true`, `hasSecret: true`, and `webBaseUrl: "https://<domain>"`.

### 5. Configure shared team Bot(s) and auto-provision
- Ask the user which Bot ID(s) to expose (recommend creating a dedicated low-privilege team Bot with an isolated workspace folder).
- Enable Feishu team auto-provision (quotas `0` mean unlimited; pass positive integers if the user wants limits):
  ```bash
  node <edge-addon> cli feishu auto-provision \
    --enable \
    --bots "<botId1>,<botId2>" \
    --rate 0 \
    --daily 0 \
    --concurrent 0 \
    --push-privacy minimal
  ```
- Wait ~2s for hot-reload (no DSH restart needed).
- **Done when**: `node <edge-addon> cli feishu status` reports `autoProvision: true` with the confirmed `defaultBotIds`.

### 6. Verify end to end and report
- Run:
  - `curl -sS https://<domain>/v1/health` → `{"ok":true,"writable":true}`
  - `curl -sS https://<domain>/v1/auth/config` → includes `"authMode":"feishu","feishuEnabled":true,"feishuAutoProvision":true`
  - `curl -sS -o /dev/null -w "%{http_code} %{redirect_url}\n" https://<domain>/` → `302` redirecting to `/v1/auth/feishu/start`
- If the user has logged in once (or bound their `open_id`), optionally verify `node <edge-addon> cli push test --user <userId>`.
- **Done when**: All three HTTPS checks pass and you report the ready URL, shared Bot ID(s), and commands for disabling a member (`cli user disable --id feishu_<open_id>` + `cli session revoke --user feishu_<open_id>`) or turning off auto-provision (`cli feishu auto-provision --disable`).
