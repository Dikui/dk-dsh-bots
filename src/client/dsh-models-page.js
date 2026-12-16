import { createElement as h, useState } from 'react'
import { isLocalRoute } from './agent-routes.js'
import { t } from './i18n.js'
import { SettingRow, SettingSection } from './ui/controls.js'

// Use the same catalog as the picker, including non-configurable DSH adapters.
export function DshModelsPage({ roster, actions }) {
  const [refreshing, setRefreshing] = useState(false)
  const refresh = async () => {
    setRefreshing(true)
    try { await actions.refreshModels() } finally { setRefreshing(false) }
  }
  const groups = new Map()
  for (const model of roster.models ?? []) {
    if (isLocalRoute(model.ref)) continue
    const id = model.provider ?? model.ref.split('/')[0]
    if (!groups.has(id)) groups.set(id, [])
    groups.get(id).push(model)
  }
  const action = actions.refreshModels && h('button', {
    type: 'button', className: 'bt-soft bt-soft-sm', disabled: refreshing, onClick: refresh,
  }, refreshing ? t('Loading…') : t('Refresh'))
  return h(SettingSection, { title: t('Model providers · {count}', { count: groups.size }), action, tour: 'provider-list' },
    h(SettingRow, { label: t('Manage models and API keys in DSH Settings.') }),
    [...groups].map(([id, models]) => h('details', { key: id, className: 'bt-dsh-model-group' },
      h('summary', null, `${models[0].providerName || id} · ${models.length}`),
      models.map(model => h(SettingRow, { key: model.ref, label: model.name || model.id || model.ref, hint: model.ref },
        model.needsKey ? h('span', { className: 'bt-note' }, t('Needs an API key')) : null)))))
}

export const DSH_MODELS_CSS = `
.bt-dsh-model-group{border-top:1px solid var(--bt-line);overflow-wrap:anywhere}
.bt-dsh-model-group summary{padding:14px 16px;cursor:pointer;font-weight:500}
.bt-dsh-model-group summary:hover{background:var(--bt-hover)}
.bt-dsh-model-group .bt-set-row{padding-left:32px}
`
