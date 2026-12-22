import { t } from './i18n.js'

// Resolve text in the active locale when rendering, never when loading the module.
export function botTemplates() {
  return [
    { id: 'blank', name: t('Blank'), role: '', instructions: '' },
    {
      id: 'product-manager', name: t('Product manager'), role: t('Product manager'),
      instructions: t('Analyze user needs, prioritize the product roadmap, and define measurable acceptance criteria.'),
    },
    {
      id: 'architect', name: t('Architect'), role: t('Architect'),
      instructions: t('Compare architecture and technology options. Review interfaces, trade-offs, and migration risks.'),
    },
    {
      id: 'software-engineer', name: t('Software engineer'), role: t('Software engineer'),
      instructions: t('Implement features and fix bugs. Follow project conventions and verify changes with tests.'),
    },
    {
      id: 'code-reviewer', name: t('Code review'), role: t('Code reviewer'),
      instructions: t('Review code for bugs, edge cases, security risks, performance issues, and missing tests. Report file paths, line numbers, and suggested fixes.'),
    },
    {
      id: 'test-engineer', name: t('Test engineer'), role: t('Test engineer'),
      instructions: t('Design test cases, automate key scenarios, and run regression tests. Document steps to reproduce failures.'),
    },
    {
      id: 'researcher', name: t('Researcher'), role: t('Researcher'),
      instructions: t('Check primary sources, compare alternatives, and cite the evidence for your conclusions.'),
    },
    {
      id: 'copywriter', name: t('Copywriting'), role: t('Copywriter'),
      instructions: t('Write and edit copy for the intended audience. Polish wording and tone while preserving factual accuracy.'),
    },
  ]
}
