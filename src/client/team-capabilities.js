export * from './capability-catalog-model.js'
export { TeamCapabilityPicker } from './bot-capabilities-view.js'
export { TeamCapabilitiesPage } from './team-capabilities-page.js'
export { TeamCapabilityDraftPicker } from './create-bot-capabilities.js'

export const TEAM_CAPABILITIES_CSS = `
.bt-tc { display: flex; flex-direction: column; gap: 10px; }
.bt-tc-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; }
.bt-tc-head > h3 { margin: 0; font-size: 12.5px; line-height: 18px; font-weight: 500; color: var(--bt-ink-2); font-variant-numeric: tabular-nums; }
.bt-tc-toolbar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.bt-tc-search { position: relative; display: flex; align-items: center; flex: 1 1 200px; min-width: 160px; }
.bt-tc-search-icon { position: absolute; left: 10px; display: flex; color: var(--bt-ink-3); pointer-events: none; }
.bt-tc-search-input { width: 100%; padding-left: 30px; }
.bt-tc-select { flex: 0 1 auto; min-width: 106px; max-width: 190px; }

.bt-tc-pills { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 4px; }
.bt-tc-pill { display: inline-flex; align-items: center; gap: 4px; padding: 4px 10px; border: 1px solid var(--bt-line); border-radius: 999px; background: var(--bt-card); color: var(--bt-ink-2); font: inherit; font-size: 0.84em; line-height: 1.3; cursor: pointer; white-space: nowrap; transition: background .14s ease, border-color .14s ease, color .14s ease; }
.bt-tc-pill:hover { background: var(--bt-hover); color: var(--bt-ink); border-color: var(--bt-line-2); }
.bt-tc-pill-active, .bt-tc-pill[aria-pressed="true"] { background: var(--bt-accent-soft); border-color: color-mix(in srgb, var(--bt-accent) 45%, transparent); color: var(--bt-accent); font-weight: 600; }
.bt-tc-pill:focus-visible { outline: 2px solid var(--bt-accent); outline-offset: 2px; }

.bt-tc-banner { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; padding: 10px 12px; border: 1px solid var(--bt-line); border-radius: 10px; background: var(--bt-card); font-size: 0.88em; line-height: 1.45; color: var(--bt-ink-2); }
.bt-tc-banner-warn { border-color: color-mix(in srgb, var(--bt-warn) 38%, transparent); background: color-mix(in srgb, var(--bt-warn) 10%, var(--bt-card)); color: var(--bt-warn); }
.bt-tc-banner-info { border-color: color-mix(in srgb, var(--bt-accent) 34%, transparent); background: color-mix(in srgb, var(--bt-accent) 8%, var(--bt-card)); color: var(--bt-ink); }

.bt-tc-list { display: flex; flex-direction: column; }
.bt-tc-row { display: flex; flex-direction: column; gap: 8px; padding: 14px 0; transition: background .12s ease; }
.bt-tc-row[data-paused="true"] { opacity: 0.78; }
.bt-tc-row-denied { opacity: 0.82; background: color-mix(in srgb, var(--bt-danger) 5%, transparent); border-left: 2px solid color-mix(in srgb, var(--bt-danger) 55%, transparent); }
.bt-tc-row-pending { background: color-mix(in srgb, var(--bt-warn) 6%, transparent); border-left: 2px solid color-mix(in srgb, var(--bt-warn) 58%, transparent); }
.bt-tc-row-main { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.bt-tc-row-info { min-width: 0; flex: 1 1 200px; display: flex; flex-direction: column; gap: 4px; }
.bt-tc-row-title { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; }
.bt-tc-name { font-weight: 600; color: var(--bt-ink); overflow-wrap: anywhere; }
.bt-tc-label { color: var(--bt-ink-2); font-size: 0.9em; overflow-wrap: anywhere; }
.bt-tc-badge { white-space: nowrap; }
.bt-tc-badge[data-source="dsh"] { border-color: color-mix(in srgb, var(--bt-accent) 42%, transparent); color: var(--bt-accent); }
.bt-tc-badge-paused, .bt-tc-badge-blocked { color: var(--bt-danger); border-color: color-mix(in srgb, var(--bt-danger) 35%, transparent); background: var(--bt-danger-soft); }
.bt-tc-badge-global { border-color: color-mix(in srgb, var(--bt-accent) 42%, transparent); color: var(--bt-accent); background: var(--bt-accent-soft); }
.bt-tc-readonly { color: var(--bt-ink-3); }
.bt-tc-desc { color: var(--bt-ink-2); font-size: 0.9em; line-height: 1.45; overflow-wrap: anywhere; }

.bt-tc-chevron { display: inline-flex; align-items: center; flex: none; color: var(--bt-ink-3); }
.bt-tc-members { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; font-size: 0.85em; color: var(--bt-ink-3); }
.bt-tc-members-collapsible { flex-direction: column; align-items: flex-start; gap: 6px; margin-top: 2px; }
.bt-tc-members-toggle { display: inline-flex; align-items: center; gap: 4px; padding: 2px 8px 2px 4px; border: 1px solid var(--bt-line); border-radius: 999px; background: var(--bt-tag-bg); color: var(--bt-ink-2); font: inherit; font-size: 0.95em; line-height: 1.3; cursor: pointer; transition: background .12s ease, color .12s ease; }
.bt-tc-members-toggle:hover { background: var(--bt-hover); color: var(--bt-ink); }
.bt-tc-members-toggle:focus-visible { outline: 2px solid var(--bt-accent); outline-offset: 2px; }
.bt-tc-members-chips { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; }
.bt-tc-members-label { margin-right: 2px; }
.bt-tc-member { overflow-wrap: anywhere; }
.bt-tc-member-blocked { color: var(--bt-danger); border-color: color-mix(in srgb, var(--bt-danger) 35%, transparent); }

.bt-tc-hint { color: var(--bt-ink-3); font-size: 0.85em; line-height: 1.4; }
.bt-tc-hint-blocked { color: var(--bt-danger); }
.bt-tc-dsh-note { color: var(--bt-ink-2); }
.bt-tc-assigned-line { margin-top: 2px; }
.bt-tc-assigned { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 4px; }
.bt-tc-assigned-empty { color: var(--bt-ink-3); }
.bt-tc-bot-chip[data-denied="true"], .bt-tc-bot-chip-denied { color: var(--bt-danger); }
.bt-tc-bot-chip-global { color: var(--bt-accent); }
.bt-tc-row-actions { display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 6px; }
.bt-tc-page > .bt-la-sec-head > h3 { font-size: 16px; line-height: 1.2; font-weight: 600; color: var(--bt-ink); }
.bt-tc-intro { margin: -6px 0 10px; font-size: 13px; line-height: 1.7; text-wrap: pretty; }
.bt-tc-page .bt-tc-row-main { align-items: center; }
.bt-tc-page .bt-tc-row-main:has(.bt-tc-desc[lang=en]) { align-items: flex-start; }
.bt-tc-page .bt-tc-row-title { font-size: 14px; line-height: 21px; }
.bt-tc-tool-id { margin-inline: 3px; font: .875em/1.5 var(--bt-mono); overflow-wrap: anywhere; }
.bt-tc-intro, .bt-tc-tool-id, .bt-tc-page .bt-tc-desc { color: color-mix(in srgb, var(--bt-ink) 30%, var(--bt-ink-2)); }
.bt-tc-page .bt-tc-desc { font-size: 13px; line-height: 1.7; text-wrap: pretty; }
.bt-tc-page .bt-tc-desc[lang=en] { line-height: 1.55; max-width: 65ch; }
.bt-tc-page .bt-tc-expand { gap: 9px; height: 32px; font-size: 13px; }
.bt-tc-count { color: var(--bt-ink-2); font-variant-numeric: tabular-nums; }
.bt-tc:is(.bt-tc-page,.bt-tc-drawer) .bt-tc-pill { background: var(--bt-hover); border: 0; border-radius: 8px; min-height: 28px; }
.bt-tc:is(.bt-tc-page,.bt-tc-drawer) .bt-tc-pill:hover { background: var(--bt-active); }
.bt-tc:is(.bt-tc-page,.bt-tc-drawer) .bt-tc-pill[aria-pressed=true] { background: var(--bt-accent-soft); }

.bt-tc-group { border: 1px solid var(--bt-line); border-radius: 12px; background: var(--bt-card); overflow: hidden; }
.bt-tc-group-head { width: 100%; display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 10px 12px; border: 0; background: transparent; color: var(--bt-ink); font: inherit; font-weight: 600; font-size: 0.92em; text-align: left; cursor: pointer; transition: background .12s ease; }
.bt-tc-group-head:hover { background: var(--bt-hover); }
.bt-tc-group-head:focus-visible { outline: 2px solid var(--bt-accent); outline-offset: -2px; }
.bt-tc-tool-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(175px, 1fr)); gap: 6px; padding: 8px 12px 12px; border-top: 1px solid var(--bt-line); }
.bt-tc-mini-tool { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-width: 0; padding: 6px 8px; border: 1px solid var(--bt-line-weak); border-radius: 8px; background: var(--bt-main); font-size: 0.85em; }
.bt-tc-mini-tool .bt-tc-name { font-family: var(--bt-mono); font-weight: 500; font-size: 0.94em; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

.bt-tc-ext-panel { display: flex; flex-direction: column; gap: 6px; padding: 8px 10px; border: 1px solid var(--bt-line); border-radius: 10px; background: var(--bt-main); }
.bt-tc-ext-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; padding: 6px 8px; border: 1px solid var(--bt-line-weak); border-radius: 8px; background: var(--bt-card); font-size: 0.85em; min-width: 0; }
.bt-tc-ext-row-pending { border-color: color-mix(in srgb, var(--bt-warn) 42%, transparent); background: color-mix(in srgb, var(--bt-warn) 8%, var(--bt-card)); }
.bt-tc-ext-other { display: flex; flex-direction: column; gap: 6px; padding: 10px 12px; border: 1px solid var(--bt-line); border-radius: 10px; background: var(--bt-card); }

.bt-tc-bots { display: flex; flex-direction: column; gap: 6px; padding: 8px 10px; margin: 2px 0 4px; border: 1px solid var(--bt-line); border-radius: 10px; background: var(--bt-card); }
.bt-tc-bot-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; padding: 4px 0; }
.bt-tc-bot-copy { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.bt-tc-bot-controls { display: flex; align-items: center; flex-wrap: wrap; gap: 12px; }
.bt-tc-switch { display: inline-flex; align-items: center; gap: 6px; }
.bt-tc-switch-label { color: var(--bt-ink-2); font-size: 0.86em; white-space: nowrap; }
.bt-tc-mode-select { min-width: 112px; }

.bt-tc-quick-picks { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.bt-tc-quick-pick { display: inline-flex; align-items: center; gap: 5px; padding: 5px 10px; border: 1px solid var(--bt-line-2); border-radius: 999px; background: var(--bt-card); color: var(--bt-ink-2); font: inherit; font-size: 0.85em; cursor: pointer; transition: background .14s ease, border-color .14s ease, color .14s ease; }
.bt-tc-quick-pick:hover { background: var(--bt-hover); color: var(--bt-ink); }
.bt-tc-quick-pick[aria-pressed="true"] { border-color: color-mix(in srgb, var(--bt-accent) 48%, transparent); background: var(--bt-accent-soft); color: var(--bt-accent); font-weight: 600; }
.bt-tc-quick-pick:focus-visible { outline: 2px solid var(--bt-accent); outline-offset: 2px; }
.bt-tc-extras { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }

.bt-tc-sys { margin-top: 4px; border: 1px solid var(--bt-line); border-radius: 12px; background: var(--bt-card); overflow: hidden; }
.bt-tc-sys-toggle { width: 100%; display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; padding: 9px 12px; border: 0; background: transparent; color: var(--bt-ink-2); font: inherit; font-size: 0.86em; text-align: left; cursor: pointer; transition: background .12s ease, color .12s ease; }
.bt-tc-sys-toggle:hover { background: var(--bt-hover); color: var(--bt-ink); }
.bt-tc-sys-toggle:focus-visible { outline: 2px solid var(--bt-accent); outline-offset: -2px; }
.bt-tc-sys-title { font-weight: 600; color: var(--bt-ink-2); flex: 1 1 auto; min-width: 0; }
.bt-tc-sys-summary { color: var(--bt-ink-3); font-size: 0.94em; white-space: nowrap; }
.bt-tc-sys-body { display: flex; flex-direction: column; gap: 10px; padding: 10px 12px 12px; border-top: 1px solid var(--bt-line); background: var(--bt-main); }
.bt-tc-sys-intro { margin: 0; color: var(--bt-ink-2); font-size: 0.85em; line-height: 1.45; }
.bt-tc-conflict-group { display: flex; flex-direction: column; gap: 4px; }
.bt-tc-conflict-head { display: flex; align-items: center; gap: 6px; font-weight: 600; font-size: 0.85em; color: var(--bt-ink); }
.bt-tc-conflict-count { color: var(--bt-ink-3); font-weight: 500; font-size: 0.92em; font-variant-numeric: tabular-nums; }
.bt-tc-conflict-note { margin: 0; color: var(--bt-ink-3); font-size: 0.82em; line-height: 1.4; }
.bt-tc-conflict-chips { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 2px; }
.bt-tc-conflict-chip { font-family: var(--bt-mono); font-size: 0.78em; color: var(--bt-ink-2); background: var(--bt-tag-bg); border-color: var(--bt-line); overflow-wrap: anywhere; }

.bt-tc-error { color: var(--bt-danger); font-size: 0.88em; }
.bt-tc-catalog-error { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
.bt-tc-drawer { gap: 10px; }
.bt-tc-drawer .bt-tc-tool-grid { grid-template-columns: repeat(auto-fill, minmax(145px, 1fr)); }
.bt-tc-drawer .bt-tc-sys-summary { white-space: normal; }
.bt-tc:is(.bt-tc-page,.bt-tc-drawer) :is(.bt-tc-sys-toggle,.bt-tc-sys-summary,.bt-tc-sys-intro,.bt-tc-conflict-head,.bt-tc-conflict-note) { font-size: 12px; line-height: 1.65; }
.bt-tc:is(.bt-tc-page,.bt-tc-drawer) :is(.bt-tc-sys-summary,.bt-tc-conflict-note) { color: var(--bt-ink-2); }
.bt-tc-pick-row { padding: 10px 2px; }
.bt-tc-picker .bt-tc-search { flex: 1 1 130px; min-width: 120px; }
.bt-tc-picker .bt-tc-search-icon { left: 9px; }
.bt-tc-picker .bt-tc-search-icon svg { width: 14px; height: 14px; }
.bt-tc-picker .bt-tc-search-input { height: 30px; padding-left: 28px; font-size: 12.5px; }
.bt-tc-picker .bt-tc-pill { height: 28px; padding: 0 10px; font-size: 12px; }
.bt-tc-picker .bt-tc-select { height: 30px; }
.bt-tc-picker .bt-tc-list { gap: 6px; }
.bt-tc-picker .bt-tc-pick-row { min-height: 42px; padding: 9px 12px; border: 1px solid var(--bt-line); border-radius: 12px; background: color-mix(in srgb, var(--bt-card) 72%, transparent); justify-content: center; transition: background .12s ease, border-color .12s ease; }
.bt-tc-picker .bt-tc-pick-row:hover { border-color: var(--bt-line-2); background: color-mix(in srgb, var(--bt-card) 94%, transparent); }
.bt-tc-picker .bt-tc-pick-row.bt-tc-row-denied { border: 1px solid color-mix(in srgb, var(--bt-danger) 35%, transparent); background: color-mix(in srgb, var(--bt-danger) 6%, var(--bt-card)); }
.bt-tc-picker .bt-tc-pick-row.bt-tc-row-pending { border: 1px solid color-mix(in srgb, var(--bt-warn) 42%, transparent); background: color-mix(in srgb, var(--bt-warn) 8%, var(--bt-card)); }
.bt-tc-picker .bt-tc-row-main { flex-direction: row; align-items: center; justify-content: space-between; gap: 8px 10px; flex-wrap: wrap; }
.bt-tc-picker .bt-tc-row-info { flex: 1 1 120px; min-width: 0; }
.bt-tc-picker .bt-tc-row-actions { flex: 0 1 auto; max-width: 100%; justify-content: flex-end; }
.bt-tc-picker .bt-tc-pick-row .bt-tc-name { font-weight: 500; }
.bt-tc-drawer .bt-tc-head > h3 { color: var(--bt-ink); margin: 0; }
.bt-tc-drawer .bt-tc-select { flex: 1 1 106px; max-width: none; }
.bt-tc-drawer .bt-tc-switch-label, .bt-tc-drawer .bt-tc-hint { font-size: 12px; }
.bt-tc-drawer .bt-tc-list { gap: 2px; }
.bt-tc-drawer .bt-tc-pick-row { box-sizing: border-box; min-height: 44px; padding: 8px 3px; justify-content: center; border: 0; border-radius: 8px; background: transparent; }
.bt-tc-drawer .bt-tc-pick-row:hover { background: var(--bt-hover); }
.bt-tc-drawer .bt-tc-row-title { gap: 5px; }
.bt-tc-drawer .bt-tc-badge { padding-inline: 4px; }
.bt-tc-drawer .bt-tc-name { font-size: 13px; }
.bt-tc-advanced { margin-top: 10px; border: 1px solid var(--bt-line); border-radius: 12px; padding: 8px 12px; }
.bt-tc-advanced > summary { cursor: pointer; font-weight: 600; color: var(--bt-ink-2); padding: 4px 0; }
.bt-tc-advanced > summary:hover { color: var(--bt-ink); }
.bt-tc-advanced[open] > summary { margin-bottom: 8px; }
.bt-tc-confirm { display: flex; flex-direction: column; gap: 8px; padding: 10px 12px; border: 1px solid color-mix(in srgb, var(--bt-accent) 48%, transparent); border-radius: 10px; background: var(--bt-card); }
.bt-tc-allow-line { margin-top: 2px; }
.bt-tc-allow { display: inline-flex; align-items: center; flex-wrap: wrap; gap: 6px; min-width: 0; }
.bt-tc-allow-hint { overflow-wrap: anywhere; }
.bt-tc-allow-confirm { margin: 2px 0 4px; }
.bt-tc-confirm-text { margin: 0; color: var(--bt-ink-2); font-size: 0.88em; line-height: 1.5; }
.bt-tc-confirm-actions { display: flex; flex-wrap: wrap; gap: 8px; justify-content: flex-end; }
.bt-tc-confirm-save { font-weight: 600; }

@media (max-width: 640px) {
  .bt-tc-row-main { flex-direction: column; }
  .bt-tc-page .bt-tc-row-main { align-items: flex-start; }
  .bt-tc-row-info { flex: 0 0 auto; width: 100%; }
  .bt-tc-row-actions { justify-content: flex-start; }
  .bt-tc-picker .bt-tc-row-main { flex-direction: row; }
  .bt-tc-picker .bt-tc-row-info { flex: 1 1 120px; width: auto; }
  .bt-tc-picker .bt-tc-row-actions { justify-content: flex-end; }
  .bt-tc-select { max-width: none; flex: 1 1 120px; }
  .bt-tc-tool-grid { grid-template-columns: 1fr; }
  .bt-tc-sys-toggle { align-items: flex-start; }
  .bt-tc-sys-summary { white-space: normal; }
}
`
