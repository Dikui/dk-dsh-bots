import { STARTER_BOT_TEMPLATES, suggestTemplateName } from '../shared/bot-templates.js'
import { t } from './i18n.js'

export { suggestTemplateName }

// Resolve starter copy in the active locale when rendering, never when loading the module.
function starterCopy() {
  return {
    'asset-manager': {
      name: t('Asset manager'),
      role: t('Asset manager'),
      instructions: t('Organize, catalog, and curate reusable assets, knowledge, references, and deliverables. Keep naming, structure, and indexes clean so the team can find and reuse assets quickly.'),
    },
    researcher: {
      name: t('Researcher'),
      role: t('Researcher'),
      instructions: t('Research primary sources, analyze findings, and synthesize information across materials. Compare options clearly and cite evidence and sources for conclusions.'),
    },
    'task-dispatcher': {
      name: t('Task dispatcher'),
      role: t('Task dispatcher'),
      instructions: t('Break down incoming requirements into clear tasks, check the team roster, and delegate each task to the best-suited Bot. Track progress, coordinate dependencies, and synthesize results back to the requester.'),
    },
  }
}

export function blankBotTemplate() {
  return { id: 'blank', name: t('Blank'), role: '', instructions: '', blank: true }
}

export function resolveBotTemplate(template) {
  if (!template) return blankBotTemplate()
  const copy = template.seed === true ? starterCopy()[template.id] : undefined
  if (copy) {
    return { id: template.id, name: copy.name, role: copy.role, instructions: copy.instructions, seed: true }
  }
  return {
    id: template.id,
    name: String(template.name ?? ''),
    role: String(template.role ?? ''),
    instructions: String(template.instructions ?? ''),
  }
}

export function savedTemplatesForRoster(roster) {
  const source = Array.isArray(roster?.templates) ? roster.templates : STARTER_BOT_TEMPLATES
  return source.map(resolveBotTemplate)
}

export function botTemplatesForRoster(roster) {
  return [blankBotTemplate(), ...savedTemplatesForRoster(roster)]
}

export function botTemplates(roster) {
  return botTemplatesForRoster(roster)
}
