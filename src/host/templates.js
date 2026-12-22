// User-managed Bot role templates (UI-only; not exposed as Bot tools).
import { randomUUID } from 'node:crypto'
import {
  TEMPLATE_INSTRUCTIONS_MAX,
  TEMPLATE_MAX_COUNT,
  TEMPLATE_NAME_MAX,
  TEMPLATE_ROLE_MAX,
  defaultBotTemplates,
} from '../shared/bot-templates.js'
import { normalize } from './text.js'

const templateError = (message, code) => Object.assign(new Error(message), { code })

export function templateRoutes(rt) {
  let queue = Promise.resolve()
  const withTemplateLock = (fn) => {
    const run = queue.then(fn, fn)
    queue = run.catch(() => {})
    return run
  }

  const ensureList = () => {
    if (!Array.isArray(rt.state.templates)) rt.state.templates = defaultBotTemplates()
    return rt.state.templates
  }

  return {
    'template-save': {
      readOnly: false,
      handler: ({ body }) => withTemplateLock(async () => {
        await rt.load()
        const list = ensureList()
        const rawId = typeof body?.id === 'string' ? body.id.trim() : ''
        const hasId = rawId !== ''
        let existingIndex = -1
        if (hasId) {
          if (rawId === 'blank') throw templateError('Template not found', 'bot/not-found')
          existingIndex = list.findIndex(entry => entry.id === rawId)
          if (existingIndex < 0) throw templateError('Template not found', 'bot/not-found')
        }
        const name = String(body?.name ?? '').replace(/\s+/g, ' ').trim().slice(0, TEMPLATE_NAME_MAX)
        if (!name) throw templateError('Enter a template name', 'bot/invalid')
        const role = String(body?.role ?? '').trim().slice(0, TEMPLATE_ROLE_MAX)
        const instructions = String(body?.instructions ?? '').trim().slice(0, TEMPLATE_INSTRUCTIONS_MAX)
        if (!role && !instructions) throw templateError('Enter a label or instructions for the template', 'bot/invalid')
        const nameKey = normalize(name)
        if (list.some(entry => entry.id !== (hasId ? rawId : undefined) && normalize(entry.name) === nameKey)) {
          throw templateError(`Another template is already called "${name}"`, 'bot/invalid')
        }
        if (!hasId && list.length >= TEMPLATE_MAX_COUNT) {
          throw templateError(`At most ${TEMPLATE_MAX_COUNT} templates can be saved`, 'bot/invalid')
        }
        let targetId = rawId
        if (!hasId) {
          const takenIds = new Set(list.map(entry => entry.id))
          do {
            targetId = `tpl-${randomUUID().slice(0, 8)}`
          } while (takenIds.has(targetId))
        }
        const saved = { id: targetId, name, role, instructions }
        const prev = rt.state.templates
        const next = hasId
          ? list.map((entry, idx) => (idx === existingIndex ? saved : entry))
          : [...list, saved]
        rt.state.templates = next
        try {
          await rt.save()
        } catch (error) {
          rt.state.templates = prev
          throw error
        }
        return saved
      }),
    },
    'template-delete': {
      readOnly: false,
      handler: ({ body }) => withTemplateLock(async () => {
        await rt.load()
        const list = ensureList()
        const id = typeof body?.id === 'string' ? body.id.trim() : ''
        if (!id || id === 'blank' || !list.some(entry => entry.id === id)) {
          throw templateError('Template not found', 'bot/not-found')
        }
        const prev = rt.state.templates
        rt.state.templates = list.filter(entry => entry.id !== id)
        try {
          await rt.save()
        } catch (error) {
          rt.state.templates = prev
          throw error
        }
        return { id }
      }),
    },
  }
}
