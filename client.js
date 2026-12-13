/**
 * Stage 0 probe client extension for `dk-dsh-bots`.
 * Registers purely through official DSH 0.3.0-rc.1 slots:
 * - `sidebar.session.action` (HOC): injects collapsible `Bots` section into left sidebar
 * - `sidebar.panellist` + `sidebar.panellist.trailing` + `main`: Workbench entry & view
 * - `ctx.sidebarRightTabs` + `sidebar.right.pane.tab` + `sidebar.right.pane.tab.title`: Right panel tab
 *
 * Uses zero `@deepseek-ai/dsh-client-ui-primitives` imports and styles solely via `--dsw-*` tokens.
 *
 * @module dk-dsh-bots/client
 */
window.__ModuleLoader__.load({
  id: 'dk-dsh-bots',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { Fragment, useCallback, useEffect, useState } = React

    const NS = 'dk-dsh-bots'
    const PANEL_ID = 'dk-dsh-bots'
    const BOARD_TAB_ID = 'dk-dsh-bots:board'
    const BOARD_TAB_KIND = 'dk-bots-board'
    const API_BASE = '/api/dk-dsh-bots/probe'
    const STYLE_ATTR = 'data-dk-dsh-bots-style'

    const messages = {
      en: {
        sidebarHeading: 'Bots',
        workbenchTitle: 'Bots Workbench',
        boardTabTitle: 'Bot Board',
        boardTabDesc: 'Preview shared task board, layered memory, and Stage 0 probe status.',
        openWorkbench: 'Workbench',
        probeReady: 'Stage 0 probe ready',
        loading: 'Loading probe status…',
        refresh: 'Refresh',
        createSession: 'New dk-bot session',
        runHandoff: 'Test segment handoff + FTS5 recall',
        openChat: 'Open chat',
        presetStatus: 'Preset isolation',
        stewardStatus: 'Custom steward',
        sqliteStatus: 'SQLite FTS5 trigram',
        recallHits: 'Recall hits',
        needsYouBadge: '{count} pending',
        readyLabel: 'Verified',
        pendingLabel: 'Pending',
        boardPreviewHint: 'Board & memory workbench shell ready for Stage 1–3.',
      },
      zh: {
        sidebarHeading: 'Bots',
        workbenchTitle: 'Bot 工作台',
        boardTabTitle: 'Bot 看板',
        boardTabDesc: '查看人机共享任务看板、分层记忆状态与阶段 0 探针结果。',
        openWorkbench: '工作台',
        probeReady: '阶段 0 探针已就绪',
        loading: '正在读取探针状态…',
        refresh: '刷新',
        createSession: '新建 dk-bot 会话',
        runHandoff: '测试换段交接 + FTS5 回查',
        openChat: '打开会话',
        presetStatus: 'Preset 隔离',
        stewardStatus: '自定义上下文管家',
        sqliteStatus: 'SQLite FTS5 trigram',
        recallHits: '回查命中',
        needsYouBadge: '{count} 待确认',
        readyLabel: '已验证',
        pendingLabel: '待验证',
        boardPreviewHint: '阶段 0 探针右侧栏骨架已挂载，阶段 1–3 将接入真实看板与记忆面板。',
      },
    }

    const CSS_TEXT = `
[data-dk-bots-sidebar]{margin:6px 0 4px;padding:6px 4px 2px;border-top:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.18))}
[data-dk-bots-header]{display:flex;align-items:center;justify-content:space-between;padding:2px 6px 4px;font-size:12px;font-weight:500;color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary,currentColor))}
[data-dk-bots-toggle]{display:inline-flex;align-items:center;gap:4px;border:0;padding:0;background:transparent;color:inherit;font:inherit;cursor:pointer;-webkit-app-region:no-drag}
[data-dk-bots-action]{border:0;padding:2px 6px;border-radius:var(--dsw-radius-sm,4px);background:transparent;color:var(--dsw-alias-label-secondary,currentColor);font-size:11px;cursor:pointer;-webkit-app-region:no-drag}
[data-dk-bots-action]:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12));color:var(--dsw-alias-label-primary,currentColor)}
[data-dk-bots-list]{display:flex;flex-direction:column;gap:2px}
[data-dk-bots-row]{display:flex;align-items:center;gap:8px;width:100%;height:30px;padding:0 8px;border:0;border-radius:var(--dsw-radius-md,6px);background:transparent;color:var(--dsw-alias-label-primary,currentColor);font:inherit;font-size:13px;text-align:start;cursor:pointer;-webkit-app-region:no-drag}
[data-dk-bots-row]:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12))}
[data-dk-bots-dot]{width:7px;height:7px;border-radius:50%;flex:none;background:var(--dsw-alias-state-business-primary,#4d6bfe)}
[data-dk-bots-name]{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
[data-dk-bots-pill]{padding:0 6px;border-radius:999px;font-size:11px;line-height:18px;background:var(--dsw-alias-state-warn-bg,rgba(217,138,0,.16));color:var(--dsw-alias-state-warn-primary,#d98a00)}
[data-dk-bots-panel]{padding:20px 24px;height:100%;overflow:auto;box-sizing:border-box;color:var(--dsw-alias-label-primary,currentColor);background:var(--dsw-alias-bg-base,transparent)}
[data-dk-bots-card]{margin-top:12px;padding:12px 14px;border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.22));border-radius:var(--dsw-radius-lg,10px);background:var(--dsw-alias-bg-layer-1,rgba(127,127,127,.05))}
[data-dk-bots-btn]{padding:6px 12px;border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.28));border-radius:var(--dsw-radius-md,6px);background:var(--dsw-alias-bg-layer-2,transparent);color:var(--dsw-alias-label-primary,currentColor);font:inherit;font-size:13px;cursor:pointer}
[data-dk-bots-btn]:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12))}
[data-dk-bots-grid]{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:10px;margin-top:12px}
[data-dk-bots-kv]{display:flex;flex-direction:column;gap:4px;padding:10px;border-radius:var(--dsw-radius-md,8px);border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.18))}
[data-dk-bots-label]{font-size:12px;color:var(--dsw-alias-label-secondary,currentColor)}
[data-dk-bots-val]{font-size:14px;font-weight:600}
`

    /** Install theme-token CSS cleanly and remove on disposal. */
    function installStyles() {
      if (typeof document === 'undefined' || !document.head) return () => {}
      const stale = document.head.querySelectorAll(`[${STYLE_ATTR}]`)
      for (const node of stale) node.remove()
      const style = document.createElement('style')
      style.setAttribute(STYLE_ATTR, '')
      style.textContent = CSS_TEXT
      document.head.appendChild(style)
      return () => { style.remove() }
    }

    /** Minimal inline SVG icon for panel & right-tab guide entries. */
    function BotGlyphIcon(props) {
      const size = typeof props?.size === 'number' ? props.size : 16
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.8,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
      },
        h('rect', { x: 4, y: 6, width: 16, height: 13, rx: 3 }),
        h('path', { d: 'M12 3v3' }),
        h('circle', { cx: 9.5, cy: 12, r: 1.2, fill: 'currentColor', stroke: 'none' }),
        h('circle', { cx: 14.5, cy: 12, r: 1.2, fill: 'currentColor', stroke: 'none' }),
        h('path', { d: 'M9 15.5h6' }),
      )
    }

    /** Shared lightweight HTTP client for probe routes. */
    async function requestProbe(path, method = 'GET', body) {
      const response = await fetch(`${API_BASE}/${path}`, {
        method,
        ...(body === undefined ? {} : {
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }),
      })
      return response.json()
    }

    /** Left sidebar `Bots` section rendered inside `sidebar.session.action` HOC. */
    function createBotsSidebarSection(ctx, tr, sharedState) {
      return function BotsSidebarSection(props) {
        const { wide, children } = props ?? {}
        const [collapsed, setCollapsed] = useState(false)
        const [bots, setBots] = useState(sharedState.bots)
        const [busyBot, setBusyBot] = useState(null)

        const sync = useCallback(async () => {
          try {
            const data = await requestProbe('status')
            if (data?.ok && Array.isArray(data.bots)) {
              sharedState.setStatus(data)
              setBots(data.bots)
            }
          } catch {
            // Keep placeholder bots if host probe status is temporarily unreachable.
          }
        }, [])

        useEffect(() => {
          if (!wide) return undefined
          void sync()
          return sharedState.subscribe(() => {
            setBots(sharedState.bots)
          })
        }, [wide, sync])

        if (!wide) return children

        const openBot = async (bot) => {
          if (busyBot) return
          setBusyBot(bot.id)
          try {
            let sessionId = bot.currentSessionId
            if (!sessionId) {
              const created = await requestProbe('create-bot-session', 'POST', { botId: bot.id })
              if (created?.ok && created.sessionId) {
                sessionId = created.sessionId
                await sync()
              }
            }
            if (sessionId) {
              ctx.uiWorkspace?.openSession?.(sessionId)
            }
          } finally {
            setBusyBot(null)
          }
        }

        return h(Fragment, null,
          children,
          h('div', { 'data-dk-bots-sidebar': '' },
            h('div', { 'data-dk-bots-header': '' },
              h('button', {
                type: 'button',
                'data-dk-bots-toggle': '',
                'aria-expanded': !collapsed,
                onClick: () => setCollapsed(v => !v),
              },
                h('span', null, collapsed ? '▸' : '▾'),
                h('span', null, tr('sidebarHeading')),
              ),
              h('button', {
                type: 'button',
                'data-dk-bots-action': '',
                onClick: () => ctx.layout?.selectPanel?.(PANEL_ID),
              }, tr('openWorkbench')),
            ),
            !collapsed && h('div', { 'data-dk-bots-list': '' },
              ...bots.map(bot => h('button', {
                key: bot.id,
                type: 'button',
                'data-dk-bots-row': '',
                disabled: busyBot === bot.id,
                onClick: () => { void openBot(bot) },
              },
                h('span', { 'data-dk-bots-dot': '' }),
                h('span', { 'data-dk-bots-name': '' }, bot.name),
                bot.needsYouCount > 0
                  ? h('span', { 'data-dk-bots-pill': '' }, String(bot.needsYouCount))
                  : null,
              )),
            ),
          ),
        )
      }
    }

    /** Main column Workbench panel (`main` slot, key `dk-dsh-bots`). */
    function createWorkbenchPanel(ctx, tr, sharedState) {
      return function BotsWorkbenchPanel() {
        const [status, setStatus] = useState(sharedState.status)
        const [handoffResult, setHandoffResult] = useState(null)
        const [busy, setBusy] = useState(false)

        const refresh = useCallback(async () => {
          const data = await requestProbe('status')
          sharedState.setStatus(data)
          setStatus(data)
        }, [])

        useEffect(() => {
          void refresh().catch(() => {})
        }, [refresh])

        const handleCreate = async () => {
          setBusy(true)
          try {
            const res = await requestProbe('create-bot-session', 'POST', { botId: 'research-bot' })
            await refresh()
            if (res?.ok && res.sessionId) {
              ctx.uiWorkspace?.openSession?.(res.sessionId)
            }
          } finally {
            setBusy(false)
          }
        }

        const handleHandoff = async () => {
          setBusy(true)
          try {
            const res = await requestProbe('handoff', 'POST', { botId: 'research-bot', query: '否决方案' })
            setHandoffResult(res)
            await refresh()
          } finally {
            setBusy(false)
          }
        }

        return h('div', { 'data-dk-bots-panel': '' },
          h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center' } },
            h('h2', { style: { margin: 0, fontSize: '18px' } }, tr('workbenchTitle')),
            h('button', {
              type: 'button',
              'data-dk-bots-btn': '',
              onClick: () => { void refresh() },
            }, tr('refresh')),
          ),
          !status
            ? h('p', null, tr('loading'))
            : h(Fragment, null,
              h('div', { 'data-dk-bots-grid': '' },
                h('div', { 'data-dk-bots-kv': '' },
                  h('span', { 'data-dk-bots-label': '' }, tr('presetStatus')),
                  h('span', { 'data-dk-bots-val': '' }, status.dkBotPresetReady ? tr('readyLabel') : tr('pendingLabel')),
                ),
                h('div', { 'data-dk-bots-kv': '' },
                  h('span', { 'data-dk-bots-label': '' }, tr('stewardStatus')),
                  h('span', { 'data-dk-bots-val': '' }, `${status.steward?.compactionOwner ?? '-'} (${status.steward?.stewardActivatedCount ?? 0})`),
                ),
                h('div', { 'data-dk-bots-kv': '' },
                  h('span', { 'data-dk-bots-label': '' }, tr('sqliteStatus')),
                  h('span', { 'data-dk-bots-val': '' }, status.sqliteFts5Trigram ? tr('readyLabel') : tr('pendingLabel')),
                ),
              ),
              h('div', { 'data-dk-bots-card': '' },
                h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
                  h('button', {
                    type: 'button',
                    'data-dk-bots-btn': '',
                    disabled: busy,
                    onClick: () => { void handleCreate() },
                  }, tr('createSession')),
                  h('button', {
                    type: 'button',
                    'data-dk-bots-btn': '',
                    disabled: busy,
                    onClick: () => { void handleHandoff() },
                  }, tr('runHandoff')),
                ),
                handoffResult
                  ? h('pre', { style: { marginTop: '12px', fontSize: '12px', whiteSpace: 'pre-wrap' } }, JSON.stringify(handoffResult, null, 2))
                  : null,
              ),
            ),
        )
      }
    }

    /** Right-sidebar board preview tab (`sidebar.right.pane.tab`). */
    function createRightBoardTabBody(tr, sharedState) {
      return function RightBoardTabBody() {
        const [bots, setBots] = useState(sharedState.bots)
        useEffect(() => {
          void requestProbe('status').then((data) => {
            if (data?.ok) {
              sharedState.setStatus(data)
              setBots(data.bots)
            }
          }).catch(() => {})
          return sharedState.subscribe(() => setBots(sharedState.bots))
        }, [])
        return h('div', { 'data-dk-bots-panel': '' },
          h('h3', { style: { margin: '0 0 8px', fontSize: '15px' } }, tr('boardTabTitle')),
          h('p', { style: { margin: '0 0 12px', fontSize: '13px', opacity: 0.8 } }, tr('boardPreviewHint')),
          ...bots.map(bot => h('div', { key: bot.id, 'data-dk-bots-card': '' },
            h('strong', null, bot.name),
            h('div', { style: { fontSize: '12px', marginTop: '4px', opacity: 0.8 } }, `${bot.role} · ${bot.needsYouCount > 0 ? tr('needsYouBadge').replace('{count}', String(bot.needsYouCount)) : tr('probeReady')}`),
          )),
        )
      }
    }

    const plugin = {
      name: NS,
      inject: ['locale', 'slots', 'layout', 'uiWorkspace'],
      apply(ctx) {
        const effect = (fn, label) => (typeof ctx.effect === 'function' ? ctx.effect(fn, label) : fn())

        effect(() => ctx.locale.register(NS, messages), 'dk-dsh-bots: locale')
        const bound = typeof ctx.locale.bind === 'function' ? ctx.locale.bind(NS) : null
        const tr = (key) => {
          if (bound) {
            try {
              const value = bound(key)
              if (typeof value === 'string' && value.length > 0 && value !== key) return value
            } catch {
              // Fall back to default copy.
            }
          }
          const active = typeof ctx.locale?.getSnapshot === 'function' ? String(ctx.locale.getSnapshot()?.active ?? '') : ''
          const lang = active.toLowerCase().startsWith('zh') ? 'zh' : 'en'
          return messages[lang][key] ?? messages.en[key] ?? key
        }

        effect(installStyles, 'dk-dsh-bots: styles')

        const listeners = new Set()
        const sharedState = {
          status: null,
          bots: [
            { id: 'research-bot', name: 'Research Bot', role: 'Deep research & codebase review', needsYouCount: 1, currentSessionId: null, pastSessionIds: [] },
            { id: 'writer-bot', name: 'Writer Bot', role: 'Notes & synthesis', needsYouCount: 0, currentSessionId: null, pastSessionIds: [] },
          ],
          setStatus(next) {
            sharedState.status = next
            if (Array.isArray(next?.bots)) sharedState.bots = next.bots
            for (const listener of listeners) listener()
          },
          subscribe(listener) {
            listeners.add(listener)
            return () => { listeners.delete(listener) }
          },
        }

        const BotsSidebarSection = createBotsSidebarSection(ctx, tr, sharedState)
        const WorkbenchPanel = createWorkbenchPanel(ctx, tr, sharedState)
        const RightBoardTabBody = createRightBoardTabBody(tr, sharedState)

        effect(() => ctx.slots.inject('sidebar.session.action', () => ctx.slots.register({
          name: 'sidebar.session.action',
          id: 'dk-dsh-bots-sidebar',
          order: 10,
        }, BotsSidebarSection)), 'dk-dsh-bots: sidebar.session.action')

        effect(() => ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 25,
          label: () => tr('workbenchTitle'),
        }, BotGlyphIcon)), 'dk-dsh-bots: sidebar.panellist')

        effect(() => ctx.slots.inject('sidebar.panellist.trailing', () => ctx.slots.register({
          name: 'sidebar.panellist.trailing',
          id: PANEL_ID,
          order: 10,
        }, () => {
          const pending = sharedState.bots.reduce((sum, b) => sum + (b.needsYouCount ?? 0), 0)
          return pending > 0 ? h('span', { 'aria-hidden': 'true', style: { fontSize: '11px', opacity: 0.8 } }, String(pending)) : null
        })), 'dk-dsh-bots: sidebar.panellist.trailing')

        effect(() => ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: PANEL_ID,
        }, WorkbenchPanel)), 'dk-dsh-bots: main workbench')

        // Optional right sidebar tab: only mounts when `sidebarRightTabs` is active.
        if (typeof ctx.inject === 'function') {
          const handle = ctx.inject(['sidebarRightTabs', 'slots'], (scoped) => {
            scoped.effect(() => scoped.sidebarRightTabs.register({
              id: BOARD_TAB_ID,
              kind: BOARD_TAB_KIND,
              multiple: false,
              keepMounted: false,
              title: () => tr('boardTabTitle'),
              guide: [{
                id: 'board',
                order: 60,
                title: () => tr('boardTabTitle'),
                description: () => tr('boardTabDesc'),
                icon: BotGlyphIcon,
              }],
            }), 'dk-dsh-bots: sidebarRightTabs')

            scoped.effect(() => scoped.slots.inject('sidebar.right.pane.tab', () => scoped.slots.register({
              name: 'sidebar.right.pane.tab',
              key: BOARD_TAB_ID,
            }, RightBoardTabBody)), 'dk-dsh-bots: right pane tab body')

            scoped.effect(() => scoped.slots.inject('sidebar.right.pane.tab.title', () => scoped.slots.register({
              name: 'sidebar.right.pane.tab.title',
              key: BOARD_TAB_ID,
            }, () => h('span', null, tr('boardTabTitle')))), 'dk-dsh-bots: right pane tab title')
          })
          effect(() => () => { void handle?.dispose?.() }, 'dk-dsh-bots: sidebarRightTabs scope')
        }
      },
    }

    Object.defineProperty(plugin, '__test', {
      value: { messages, PANEL_ID, BOARD_TAB_ID, BOARD_TAB_KIND },
    })

    return plugin
  },
})
