// Static re-exports of Settings sub-pages for single-file plugin builds and synchronous
// unit tests. The desktop Vite build aliases this module to `app/ui/src/settings-pages-lazy.js`
// so each Settings page loads on demand when navigated to.
export { AppearancePage } from './appearance-page.js'
export { BotModelsPage } from './bot-models-page.js'
export { BotSettingsForm } from './bot-settings.js'
export { CapabilitiesPage } from './capability-settings.js'
export { CreateBot } from './create-bot.js'
export { GroupSettingsForm, NewGroupForm } from './group-settings.js'
export { KeptPrivateSection } from './kept-private.js'
export { DshModelsPage } from './dsh-models-page.js'
export { SchedulesPage } from './schedules.js'
export { SecretsPage } from './secret-card.js'
export { OverviewPage } from './settings-overview.js'
export { SettingsPalette } from './settings-palette.js'
export { ShortcutsPage } from './shortcuts-page.js'
