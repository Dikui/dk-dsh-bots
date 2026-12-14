// DS-Bot design tokens derived from host --dsw-alias-* CSS variables + complete shell/drawer/dialog CSS.
import { INKS } from './avatar/blueprints.js'

export const STYLE_ATTR = 'data-dk-dsh-bots-style'

const inkVarsLight = Object.entries(INKS)
  .map(([id, k]) => `--bt-ink-${id}:${k.light};`)
  .join('')

const inkVarsDark = Object.entries(INKS)
  .map(([id, k]) => `--bt-ink-${id}:${k.dark};`)
  .join('')

export const SHELL_CSS = `
:root {
  --bt-ink: var(--dsw-alias-label-primary, #141414);
  --bt-ink-2: var(--dsw-alias-label-secondary, rgba(20, 20, 20, 0.62));
  --bt-ink-3: var(--dsw-alias-label-tertiary, rgba(20, 20, 20, 0.42));
  --bt-main: var(--dsw-alias-bg-base, #fcfcfc);
  --bt-sidebar: var(--dsw-alias-bg-sidebar, #f7f7f7);
  --bt-card: var(--dsw-alias-bg-card, #ffffff);
  --bt-bubble: var(--dsw-alias-bg-elevated, #eeeeee);
  --bt-line: var(--dsw-alias-border-subtle, rgba(20, 20, 20, 0.08));
  --bt-line-2: var(--dsw-alias-border-strong, rgba(20, 20, 20, 0.16));
  --bt-hover: rgba(127, 127, 127, 0.10);
  --bt-active: rgba(127, 127, 127, 0.18);
  --bt-accent: var(--dsw-alias-state-brand-primary, #4d6bfe);
  --bt-accent-soft: color-mix(in srgb, var(--bt-accent) 16%, transparent);
  --bt-green: #00c972;
  --bt-star: #ff9800;
  --bt-warn: #b4690e;
  --bt-danger: #e02135;
  --bt-danger-soft: color-mix(in srgb, var(--bt-danger) 15%, transparent);
  --bt-tag-bg: rgba(20, 20, 20, 0.06);
  --bt-tag-ink: rgba(20, 20, 20, 0.58);
  --bt-seg-track: rgba(20, 20, 20, 0.06);
  --bt-seg-thumb: #ffffff;
  --bt-seg-shadow: 0 1px 3px rgba(0, 0, 0, 0.09);
  --bt-glass-bg: color-mix(in srgb, var(--bt-main) 80%, transparent);
  --bt-glass-rim: rgba(20, 20, 20, 0.10);
  --bt-glass-shadow: 0 10px 28px -6px rgba(0, 0, 0, 0.10), 0 2px 6px -1px rgba(0, 0, 0, 0.05), inset 0 1px 0 rgba(255, 255, 255, 0.72);
  --bt-island-shadow: 0 20px 50px -14px rgba(15, 23, 42, 0.16), 0 6px 18px -6px rgba(15, 23, 42, 0.08), inset 0 1px 0 rgba(255, 255, 255, 0.88);
  --bt-dialog-shadow: 0 28px 90px -12px rgba(0, 0, 0, 0.24), 0 8px 24px -4px rgba(0, 0, 0, 0.10);
  --bt-font: var(--dsw-font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
  --bt-mono: ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, monospace;
  ${inkVarsLight}
}

:root[data-theme="dark"],
:root[data-dsh-theme="dark"],
body[data-ds-dark-theme] {
  --bt-ink: var(--dsw-alias-label-primary, #f2f2f2);
  --bt-ink-2: var(--dsw-alias-label-secondary, rgba(242, 242, 242, 0.62));
  --bt-ink-3: var(--dsw-alias-label-tertiary, rgba(242, 242, 242, 0.40));
  --bt-main: var(--dsw-alias-bg-base, #141414);
  --bt-sidebar: var(--dsw-alias-bg-sidebar, #1b1b1b);
  --bt-card: var(--dsw-alias-bg-card, #1f1f1f);
  --bt-bubble: var(--dsw-alias-bg-elevated, #262626);
  --bt-line: var(--dsw-alias-border-subtle, rgba(255, 255, 255, 0.08));
  --bt-line-2: var(--dsw-alias-border-strong, rgba(255, 255, 255, 0.15));
  --bt-hover: rgba(160, 160, 160, 0.12);
  --bt-active: rgba(160, 160, 160, 0.20);
  --bt-accent: var(--dsw-alias-state-brand-primary, #5b7bff);
  --bt-accent-soft: color-mix(in srgb, var(--bt-accent) 18%, transparent);
  --bt-warn: #f0b84a;
  --bt-danger: #ff6b72;
  --bt-tag-bg: rgba(255, 255, 255, 0.09);
  --bt-tag-ink: rgba(242, 242, 242, 0.62);
  --bt-seg-track: rgba(0, 0, 0, 0.34);
  --bt-seg-thumb: #2c2c2e;
  --bt-seg-shadow: 0 1px 3px rgba(0, 0, 0, 0.34), inset 0 0.5px 0 rgba(255, 255, 255, 0.10);
  --bt-glass-bg: color-mix(in srgb, var(--bt-main) 76%, transparent);
  --bt-glass-rim: rgba(255, 255, 255, 0.12);
  --bt-glass-shadow: 0 12px 32px -6px rgba(0, 0, 0, 0.45), 0 2px 8px -1px rgba(0, 0, 0, 0.30), inset 0 1px 0 rgba(255, 255, 255, 0.12);
  --bt-island-shadow: 0 26px 64px -14px rgba(0, 0, 0, 0.68), 0 8px 24px -6px rgba(0, 0, 0, 0.42), inset 0 1px 0 rgba(255, 255, 255, 0.16);
  --bt-dialog-shadow: 0 32px 96px -12px rgba(0, 0, 0, 0.65), 0 10px 28px -4px rgba(0, 0, 0, 0.45), inset 0 1px 0 rgba(255, 255, 255, 0.10);
  ${inkVarsDark}
}

@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]):not([data-dsh-theme="light"]) {
    --bt-ink: var(--dsw-alias-label-primary, #f2f2f2);
    --bt-ink-2: var(--dsw-alias-label-secondary, rgba(242, 242, 242, 0.62));
    --bt-ink-3: var(--dsw-alias-label-tertiary, rgba(242, 242, 242, 0.40));
    --bt-main: var(--dsw-alias-bg-base, #141414);
    --bt-sidebar: var(--dsw-alias-bg-sidebar, #1b1b1b);
    --bt-card: var(--dsw-alias-bg-card, #1f1f1f);
    --bt-bubble: var(--dsw-alias-bg-elevated, #262626);
    --bt-line: var(--dsw-alias-border-subtle, rgba(255, 255, 255, 0.08));
    --bt-line-2: var(--dsw-alias-border-strong, rgba(255, 255, 255, 0.15));
    --bt-hover: rgba(160, 160, 160, 0.12);
    --bt-active: rgba(160, 160, 160, 0.20);
    --bt-accent: var(--dsw-alias-state-brand-primary, #5b7bff);
    --bt-accent-soft: color-mix(in srgb, var(--bt-accent) 18%, transparent);
    --bt-warn: #f0b84a;
    --bt-danger: #ff6b72;
    --bt-tag-bg: rgba(255, 255, 255, 0.09);
    --bt-tag-ink: rgba(242, 242, 242, 0.62);
    --bt-seg-track: rgba(0, 0, 0, 0.34);
    --bt-seg-thumb: #2c2c2e;
    --bt-seg-shadow: 0 1px 3px rgba(0, 0, 0, 0.34), inset 0 0.5px 0 rgba(255, 255, 255, 0.10);
    --bt-glass-bg: color-mix(in srgb, var(--bt-main) 76%, transparent);
    --bt-glass-rim: rgba(255, 255, 255, 0.12);
    --bt-glass-shadow: 0 12px 32px -6px rgba(0, 0, 0, 0.45), 0 2px 8px -1px rgba(0, 0, 0, 0.30), inset 0 1px 0 rgba(255, 255, 255, 0.12);
    --bt-island-shadow: 0 26px 64px -14px rgba(0, 0, 0, 0.68), 0 8px 24px -6px rgba(0, 0, 0, 0.42), inset 0 1px 0 rgba(255, 255, 255, 0.16);
    --bt-dialog-shadow: 0 32px 96px -12px rgba(0, 0, 0, 0.65), 0 10px 28px -4px rgba(0, 0, 0, 0.45), inset 0 1px 0 rgba(255, 255, 255, 0.10);
    ${inkVarsDark}
  }
}

/* Compact Agent-mode footer pill in sidebar.footer.action */
.bt-footer-pill {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 3px;
  height: 30px;
  width: fit-content;
  flex: none;
  box-sizing: border-box;
  padding: 0 6px;
  border-radius: 8px;
  border: 0;
  background: transparent;
  color: var(--bt-ink);
  font-family: var(--bt-font);
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  transition: background-color .14s ease, border-color .14s ease, transform .12s ease;
}
.bt-footer-pill:hover { background: var(--bt-hover); }
.bt-footer-pill:focus-visible { outline: 2px solid var(--bt-accent); }
.bt-footer-pill:active { transform: scale(.97); }
.bt-footer-pill.is-rail { min-width: 32px; height: 32px; padding: 0; gap: 1px; }
.bt-footer-pill .dkb-avatar {
  /* Redrawn SVG paths must not own a press across animation frames. */
  pointer-events: none;
  --bt-avatar-body: var(--bt-ink);
  --bt-avatar-eye: var(--bt-main);
}
:is(:root[data-theme="dark"], :root[data-dsh-theme="dark"], body[data-ds-dark-theme]) .bt-footer-pill .dkb-avatar {
  --bt-avatar-body: #fff;
  --bt-avatar-eye: #141414;
}
.bt-footer-badge {
  color: var(--bt-accent);
  font-size: 11px;
  line-height: 1;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

/* Context pill shown ONLY for dk-bot sessions in conversation.session.header.actions */
.bt-side {
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  min-height: 0;
  box-sizing: border-box;
  padding: 4px 10px 10px;
  container: bt-side / inline-size;
  background: var(--bt-sidebar);
  color: var(--bt-ink);
  font-family: var(--bt-font);
  user-select: none;
  -webkit-user-select: none;
}
.bt-side.is-rail { padding: 8px 6px 10px; align-items: center; }
html[data-platform='darwin']:not([data-fullscreen]) .bt-side-top { padding-inline-start: 72px; }
html[data-platform='darwin']:not([data-fullscreen]) .bt-side.is-rail { padding-top: 48px; }
.bt-side-top button, .bt-chat button { -webkit-app-region: no-drag; }
@container bt-side (max-width: 251px) {
  html[data-platform='darwin']:not([data-fullscreen]) .bt-brand svg { display: none; }
}
@container bt-side (max-width: 231px) {
  html[data-platform='darwin']:not([data-fullscreen]) .bt-brand { display: none; }
  .bt-side-top { justify-content: flex-end; }
}
.bt-side-top {
  display: flex;
  align-items: center;
  gap: 4px;
  height: 44px;
  padding: 0 4px;
  flex: none;
}
.bt-brand {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  margin-right: auto;
  padding: 4px 6px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--bt-ink);
  font-family: inherit;
  font-size: 14.5px;
  font-weight: 600;
  letter-spacing: -0.01em;
  cursor: pointer;
}
.bt-round {
  flex: none;
  width: 30px;
  height: 30px;
  border-radius: 50%;
  border: 0;
  background: transparent;
  color: var(--bt-ink-2);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  transition: background-color .12s ease, color .12s ease, transform .12s ease;
}
.bt-round:hover { background: var(--bt-hover); color: var(--bt-ink); }
.bt-round:active { transform: scale(.93); }
.bt-round-solid {
  width: 36px;
  height: 36px;
  border: 1px solid var(--bt-line);
  background: var(--bt-card);
  color: var(--bt-ink);
}
.bt-round-solid:hover { background: var(--bt-hover); border-color: var(--bt-line-2); }

.bt-list {
  display: flex;
  flex-direction: column;
  gap: 3px;
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  padding: 2px 0 8px;
}
.bt-tile-wrap { display: flex; justify-content: center; padding: 6px 0 12px; }
.bt-tile {
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  min-width: 112px;
  max-width: 100%;
  padding: 10px 14px 8px;
  border: 0;
  border-radius: 16px;
  background: transparent;
  color: var(--bt-ink);
  font-family: inherit;
  cursor: pointer;
  transition: background-color .12s ease;
}
.bt-tile:hover { background: var(--bt-hover); }
.bt-tile[aria-current="page"] { background: var(--bt-active); }
.bt-tile-name { font-size: 13px; line-height: 18px; font-weight: 500; }
.bt-chip {
  font-size: 11px;
  line-height: 16px;
  padding: 1px 7px;
  border-radius: 999px;
  background: var(--bt-tag-bg);
  color: var(--bt-ink-2);
  white-space: nowrap;
}

.bt-row {
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 54px;
  width: 100%;
  padding: 7px 10px;
  border: 0;
  border-radius: 12px;
  background: transparent;
  color: var(--bt-ink);
  text-align: left;
  font-family: inherit;
  cursor: pointer;
  box-sizing: border-box;
  transition: background-color .12s ease;
}
.bt-row:hover { background: var(--bt-hover); }
.bt-row-wrap { position: relative; flex-shrink: 0; }
.bt-row-wrap .bt-row { padding-right: 40px; }
.bt-row-wrap .bt-more { position: absolute; right: 6px; top: 50%; transform: translateY(-50%); opacity: 0; }
.bt-row-wrap:hover .bt-more, .bt-row-wrap:focus-within .bt-more { opacity: 1; }
@media (hover: none) { .bt-row-wrap .bt-more { opacity: 1; } }
.bt-row[aria-current="page"] { background: var(--bt-active); }
.bt-row[aria-current="page"] .bt-row-title { font-weight: 600; }
.bt-row-body { display: flex; flex-direction: column; min-width: 0; flex: 1 1 auto; gap: 2px; }
.bt-row-top { display: flex; align-items: center; gap: 6px; min-width: 0; }
.bt-row-title { font-size: 13.5px; line-height: 19px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.bt-row-sub { font-size: 11.5px; line-height: 15px; color: var(--bt-ink-3); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.bt-unread {
  flex: none;
  min-width: 18px;
  height: 18px;
  padding: 0 5px;
  border-radius: 999px;
  background: var(--bt-accent-soft);
  color: var(--bt-accent);
  font-size: 11px;
  line-height: 18px;
  text-align: center;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.bt-side-foot {
  flex: none;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding-top: 8px;
  border-top: 1px solid var(--bt-line);
}
.bt-side-nav {
  display: flex;
  align-items: center;
  gap: 8px;
  height: 36px;
  padding: 0 10px;
  border: 0;
  border-radius: 10px;
  background: transparent;
  color: var(--bt-ink-2);
  font-family: inherit;
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  transition: background-color .12s ease, color .12s ease;
}
.bt-side-nav:hover, .bt-side-nav[aria-current="page"] { background: var(--bt-hover); color: var(--bt-ink); }
.is-rail .bt-side-foot .bt-round { position: relative; }
.is-rail .bt-side-foot .bt-unread { position: absolute; right: -8px; top: -5px; background: var(--bt-accent); color: white; box-sizing: border-box; }
.bt-exit-pill {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 32px;
  width: 100%;
  border-radius: 999px;
  border: 1px solid var(--bt-line);
  background: var(--bt-card);
  color: var(--bt-ink-2);
  font-family: inherit;
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  transition: background-color .12s ease, color .12s ease, border-color .12s ease;
}
.bt-exit-pill:hover { background: var(--bt-hover); color: var(--bt-ink); border-color: var(--bt-line-2); }

/* Right Drawer (DetailsDrawer in sidebar.right.pane.tab) */
.bt-panel {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  width: 100%;
  background: var(--bt-main);
  color: var(--bt-ink);
  font-family: var(--bt-font);
  box-sizing: border-box;
  overflow-y: auto;
  padding: 16px;
  gap: 14px;
}
.bt-drawer-head {
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  gap: 8px;
  padding-bottom: 12px;
  border-bottom: 1px solid var(--bt-line);
}
.bt-drawer-name { font-size: 16px; font-weight: 600; color: var(--bt-ink); }
.bt-drawer-role { font-size: 12.5px; color: var(--bt-ink-2); max-width: 260px; }
.bt-drawer-stats { font-size: 11.5px; color: var(--bt-ink-3); font-variant-numeric: tabular-nums; }
.bt-drawer-actions { display: flex; align-items: center; justify-content: center; gap: 10px; margin-top: 4px; }
.bt-act-col { display: flex; flex-direction: column; align-items: center; gap: 4px; font-size: 11px; color: var(--bt-ink-3); }

/* DS-Bot Segmented pill switcher */
.bt-seg {
  display: flex;
  gap: 2px;
  padding: 3px;
  border-radius: 10px;
  background: var(--bt-seg-track);
  flex: none;
}
.bt-seg-btn {
  flex: 1 1 0;
  height: 28px;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: var(--bt-ink-2);
  font-family: inherit;
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  transition: background-color .14s ease, color .14s ease, box-shadow .14s ease;
}
.bt-seg-btn:hover { color: var(--bt-ink); }
.bt-seg-btn[aria-selected="true"] {
  background: var(--bt-seg-thumb);
  color: var(--bt-ink);
  box-shadow: var(--bt-seg-shadow);
}

.bt-card {
  border-radius: 12px;
  border: 1px solid var(--bt-line);
  background: var(--bt-card);
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.bt-card-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.bt-card-title { font-size: 13px; font-weight: 600; color: var(--bt-ink); }
.bt-card-meta { font-size: 11.5px; color: var(--bt-ink-3); }
.bt-card-body { font-size: 12.5px; line-height: 18px; color: var(--bt-ink-2); }

.bt-btn {
  height: 30px;
  padding: 0 12px;
  border-radius: 8px;
  border: 1px solid var(--bt-line);
  background: var(--bt-card);
  color: var(--bt-ink);
  font-family: inherit;
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  transition: background-color .12s ease, border-color .12s ease;
}
.bt-btn:hover { background: var(--bt-hover); border-color: var(--bt-line-2); }
.bt-btn-primary {
  background: var(--bt-accent);
  border-color: transparent;
  color: #ffffff;
}
.bt-btn-primary:hover { background: color-mix(in srgb, var(--bt-accent) 88%, #ffffff); border-color: transparent; }
.bt-btn-danger { color: var(--bt-danger); border-color: color-mix(in srgb, var(--bt-danger) 35%, transparent); }

.bt-task-row {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 8px 10px;
  border-radius: 10px;
  background: var(--bt-card);
  border: 1px solid var(--bt-line);
  font-size: 12.5px;
}
.bt-mem-row {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 9px 10px;
  border-radius: 10px;
  background: var(--bt-card);
  border: 1px solid var(--bt-line);
  cursor: pointer;
  text-align: left;
  font-family: inherit;
  color: var(--bt-ink);
}
.bt-mem-row:hover { background: var(--bt-hover); }
.bt-input {
  height: 32px;
  padding: 0 10px;
  border-radius: 8px;
  border: 1px solid var(--bt-line);
  background: var(--bt-bubble);
  color: var(--bt-ink);
  font-family: inherit;
  font-size: 12.5px;
  box-sizing: border-box;
  width: 100%;
}
.bt-input:focus { outline: 2px solid var(--bt-accent-soft); border-color: var(--bt-accent); }

/* Inbox Panel in main */
.bt-inbox {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  background: var(--bt-main);
  color: var(--bt-ink);
  font-family: var(--bt-font);
  padding: 24px 28px;
  box-sizing: border-box;
  overflow-y: auto;
  gap: 18px;
}
.bt-inbox-inner { max-width: 780px; width: 100%; margin: 0 auto; display: flex; flex-direction: column; gap: 16px; }
.bt-eyebrow { font-size: 11.5px; letter-spacing: 0.04em; text-transform: uppercase; color: var(--bt-ink-3); font-weight: 600; }
.bt-deepview {
  border-radius: 16px;
  border: 1px solid color-mix(in srgb, var(--bt-accent) 28%, var(--bt-line));
  background: color-mix(in srgb, var(--bt-accent) 6%, var(--bt-card));
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.bt-inbox-item {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 12px;
  padding: 12px 14px;
  border-radius: 12px;
  border: 1px solid var(--bt-line);
  background: var(--bt-card);
}
.bt-inbox-item-main { flex: 1 1 240px; min-width: 0; display: flex; flex-direction: column; gap: 3px; }

/* Native <dialog> Modals */
.bt-dialog {
  border: 1px solid var(--bt-glass-rim);
  border-radius: 18px;
  background: var(--bt-card);
  color: var(--bt-ink);
  font-family: var(--bt-font);
  box-shadow: var(--bt-dialog-shadow);
  padding: 20px;
  width: min(460px, 92vw);
  max-height: 84vh;
  overflow-y: auto;
}
.bt-dialog.is-wide { width: min(680px, 94vw); }
.bt-dialog::backdrop { background: rgba(0, 0, 0, 0.56); backdrop-filter: blur(4px); }
.bt-section-name { flex: none; padding: 12px 12px 4px; color: var(--bt-ink-3); font-size: 12px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.bt-unread-dot { display: inline-block; width: 8px; height: 8px; margin-inline-start: 4px; flex: none; background: var(--bt-accent); border-radius: 50%; }
.is-rail .bt-unread-dot { position: absolute; top: 4px; right: 4px; }
.bt-main-star { font-size: 12px; color: var(--bt-accent); }
.bt-menu-notice { position: fixed; left: 50%; bottom: 32px; transform: translateX(-50%); z-index: 40; padding: 10px 16px; border-radius: 12px; box-shadow: var(--bt-glass-shadow); background: var(--bt-card); color: var(--bt-ink); pointer-events: none; }
.bt-dialog-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 14px; }
.bt-dialog-title { font-size: 15.5px; font-weight: 600; }
.bt-picker-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; margin: 8px 0 12px; }
.bt-picker-item {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  padding: 10px 6px;
  border-radius: 12px;
  border: 1px solid var(--bt-line);
  background: var(--bt-main);
  color: var(--bt-ink);
  cursor: pointer;
  font-family: inherit;
  font-size: 12px;
}
.bt-picker-item[aria-pressed="true"] { border-color: var(--bt-accent); background: var(--bt-accent-soft); }
.bt-ink-row { display: flex; align-items: center; gap: 8px; margin-bottom: 14px; }
.bt-swatch {
  width: 24px;
  height: 24px;
  border-radius: 50%;
  border: 2px solid transparent;
  cursor: pointer;
  padding: 0;
}
.bt-swatch[aria-pressed="true"] { border-color: var(--bt-ink); transform: scale(1.1); }
`

export const CONVERSATION_CSS = `
.bt-chat, .bt-chat-body {
  position: relative; display: flex; flex-direction: column; min-width: 0; min-height: 0;
}
.bt-chat { height: 100%; flex: 1; color: var(--bt-ink); background: var(--bt-main); font-family: var(--bt-font); container: bt-chat / inline-size; }
.bt-chat-body { flex: 1; }
.bt-chat-body[inert] { opacity: .35; }
.bt-opening { position: absolute; top: 42%; align-self: center; z-index: 3; background: var(--bt-card); padding: 10px 18px; border-radius: 22px; box-shadow: var(--bt-glass-shadow); }
.bt-home-bar { display: grid; grid-template-columns: minmax(0, 1fr); align-items: center; min-height: 52px; padding-inline-start: var(--dsh-frame-leading-clearance, 0px); }
.bt-home-bar > * { grid-area: 1 / 1; }
.bt-welcome {
  position: absolute; inset: 0 0 16%; display: flex; flex-direction: column; align-items: center;
  justify-content: center; gap: 8px; padding: 16px; text-align: center; pointer-events: none;
  overflow: hidden; overflow-wrap: anywhere; z-index: 1;
}
.bt-chat[data-dk-chat='home'] .bt-welcome { inset: 0; overflow: auto; justify-content: safe center; pointer-events: auto; }
.bt-welcome h1 { margin: 6px 0 0; font: 600 24px/1.25 var(--bt-font); letter-spacing: -.025em; }
.bt-welcome p { margin: 0; max-width: 40ch; font-size: 14px; line-height: 1.55; color: var(--bt-ink-2); }
.bt-start-actions { display: flex; align-items: center; justify-content: center; gap: 10px; flex-wrap: wrap; margin-top: 14px; }
.bt-start-actions [role=alert] { flex-basis: 100%; color: var(--bt-danger); }
.bt-start { padding: 9px 18px; color: var(--bt-ink); background: var(--bt-hover); border: 0; border-radius: 22px; cursor: pointer; }
.bt-start:hover { background: var(--bt-active); }
.bt-start-actions .bt-start:first-of-type { background: var(--bt-ink); color: var(--bt-main); }
.bt-global-board { flex:1; min-width:0; overflow:auto; padding:clamp(12px,3vw,44px); }
.bt-global-board h2 { margin:0; font-size:20px; }
.bt-global-board > .bt-board-actions { margin:20px 0; }
.bt-board-actions { display:flex; gap:6px; flex-wrap:wrap; align-items:center; }
.bt-board-actions [aria-pressed=true] { color:var(--bt-accent); background:var(--bt-accent-soft); }
.bt-board-columns { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(230px,100%),1fr)); gap:12px; align-items:start; }
.bt-board-columns > section { background:var(--bt-sidebar); padding:12px; border-radius:14px; min-width:0; }
.bt-board-task { margin-top:10px; overflow-wrap:anywhere; min-width:0; }
.bt-board-task .bt-card-title { white-space:pre-wrap; overflow-wrap:anywhere; }
.bt-board-task .bt-board-actions { margin-top:6px; }
.bt-board-form,.bt-board-form label { display:grid; grid-template-columns:minmax(0,1fr); gap:10px; }
.bt-board-form select { min-width:0; width:100%; }
.bt-board-form summary { cursor:pointer; }
.bt-window[open] { display:flex; inset:0; margin:0; padding:0; border:0; max-width:none; max-height:none; width:100%; height:100%; pointer-events:auto; overflow:hidden; background:var(--bt-main); color:var(--bt-ink); font:14px var(--bt-font); }
.bt-window .bt-side { flex:0 0 var(--bt-left); border-right:1px solid var(--bt-line); }
.bt-window .bt-side.is-rail { flex-basis:60px; }
.bt-private-details { position:relative; width:min(var(--bt-right),100%); box-sizing:border-box; flex:none; overflow:auto; border-left:1px solid var(--bt-line); background:var(--bt-card); z-index:30; }
.bt-divider { position:relative; flex:0 0 10px; margin-inline:-5px; z-index:31; cursor:col-resize; touch-action:none; user-select:none; -webkit-app-region:no-drag; }
.bt-divider:is(:hover,:focus-visible,:active)::after { content:''; position:absolute; inset:0 4px; background:var(--bt-accent); }
.bt-private-details > button { position:absolute; right:12px; top:10px; z-index:1; }
.bt-threads { display:flex; align-items:center; justify-content:center; gap:10px; padding:8px; }
.bt-transcript { overflow:auto; padding:16px max(16px, (100% - 760px)/2); white-space:pre-wrap; overflow-wrap:anywhere; line-height:1.7; font-size:15px; }
.bt-user { width:fit-content; max-width:85%; margin:12px 0 12px auto; background:var(--bt-bubble); border-radius:18px; padding:9px 15px; }
.bt-answer { margin:14px 0 26px; }
.bt-compose { display:flex; flex-direction:column; flex:none; gap:6px; padding:10px 12px; margin:12px auto 20px; width:min(760px,92%); border-radius:20px; border:1px solid var(--bt-line-2); background:var(--bt-card); box-sizing:border-box; }
.bt-compose textarea { min-width:0; padding:5px; resize:vertical; max-height:30vh; color:inherit; background:none; border:none; font:15px/1.5 var(--bt-font); }
.bt-compose-actions { display:flex; align-items:center; justify-content:space-between; gap:8px; }
.bt-compose .bt-history { background:transparent; border-color:transparent; color:var(--bt-ink-2); gap:6px; }
.bt-compose .bt-history:hover { background:var(--bt-hover); color:var(--bt-ink); }
.bt-compose button:disabled { opacity:.5; }
@media(max-width:1100px){.bt-private-details { position:absolute; inset:0 0 0 auto; box-sizing:border-box; z-index:32; box-shadow:var(--bt-glass-shadow); } }
@media(max-width:720px){.bt-window .bt-side:not(.is-rail) { position:absolute; inset:0 auto 0 0; width:min(288px,100%); z-index:31; box-shadow:var(--bt-glass-shadow); } .bt-compose { margin:6px auto 8px; } }
@media (max-height: 480px) { .bt-chat:not([data-dk-chat='home']) .bt-welcome { display: none; } }
@container bt-chat (max-width: 540px) {
  .bt-chat .bt-island-go, .bt-chat .bt-epoch { display: none; }
  .bt-chat .bt-island-bar { padding-inline: 44px 34px; }
}
/* Dynamic Island Header (active ONLY when surface.mode === 'bot') */
.bt-island-bar {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 52px;
  padding: 6px 48px;
  width: 100%;
  box-sizing: border-box;
  font-family: var(--bt-font);
  z-index: 20;
}
.bt-island-stack {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  max-width: min(560px, 100%);
  min-width: 0;
}
.bt-island, .bt-island-pod { max-width: 100%; box-sizing: border-box; }
.bt-island-name, .bt-island-pod span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.bt-island-state, .bt-island-go { flex: none; }
.bt-island {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  height: 40px;
  padding: 0 14px 0 10px;
  border-radius: 999px;
  border: 1px solid var(--bt-glass-rim);
  background: var(--bt-glass-bg);
  backdrop-filter: blur(22px) saturate(1.65);
  -webkit-backdrop-filter: blur(22px) saturate(1.65);
  box-shadow: var(--bt-glass-shadow);
  color: var(--bt-ink);
  font-family: var(--bt-font);
  cursor: pointer;
  transition: transform .16s ease, box-shadow .16s ease, border-color .16s ease;
}
.bt-island:hover { transform: translateY(-0.5px); border-color: var(--bt-line-2); }
.bt-island:active { transform: scale(.985); }
.bt-island-name { font-size: 13.5px; font-weight: 600; color: var(--bt-ink); white-space: nowrap; }
.bt-island-state { font-size: 12px; color: var(--bt-ink-2); white-space: nowrap; }
.bt-island-go { font-size: 12px; color: var(--bt-ink-3); display: inline-flex; align-items: center; gap: 3px; }
.bt-island-pod {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 5px 12px;
  border-radius: 999px;
  border: 1px solid var(--bt-glass-rim);
  background: var(--bt-card);
  box-shadow: var(--bt-island-shadow);
  font-size: 12px;
  color: var(--bt-ink);
  cursor: pointer;
}
`

export function installStyleSheet(doc, key, cssText) {
  if (!doc || !doc.head) return () => {}
  let styleEl = doc.head.querySelector(`style[${STYLE_ATTR}="${key}"]`)
  if (!styleEl) {
    styleEl = doc.createElement('style')
    styleEl.setAttribute(STYLE_ATTR, key)
    doc.head.appendChild(styleEl)
  }
  styleEl.textContent = cssText
  return () => {
    if (styleEl && styleEl.parentNode) styleEl.parentNode.removeChild(styleEl)
  }
}
