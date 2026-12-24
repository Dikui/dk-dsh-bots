// Default DSH native tools auto-selected when creating a new Bot.
// Excludes hard-conflict tools (job_list, job_kill, job_output, session_search)
// and Bot-managed tools (schedule_create, schedule_edit, schedule_list, schedule_view, skill).

export const DEFAULT_NEW_BOT_DSH_TOOLS = Object.freeze([
  'apply_patch',
  'edit',
  'read',
  'read_image',
  'write',
  'glob',
  'grep',
  'present',
  'web_search',
  'web_fetch',
  'bash',
  'pwsh',
  'terminal_open',
  'terminal_send',
  'terminal_read',
  'terminal_list',
  'terminal_signal',
  'terminal_close',
  'document_convert',
  'document_recalculate',
  'document_render',
  'session_event_read',
  'session_event_search',
  'session_event_trace',
  'cordis_inspect',
  'load_workspace_dependencies',
  'list_host',
  'todo_write',
])

export const DEFAULT_NEW_BOT_DSH_TOOL_SET = new Set(DEFAULT_NEW_BOT_DSH_TOOLS)

/** Filter available host tool names to the default new-Bot `dsh:tool:<name>` selection IDs in canonical order. */
export function defaultNewBotSelectedIds(availableToolNames) {
  const available = new Set()
  for (const name of availableToolNames ?? []) {
    if (typeof name === 'string' && name !== '') available.add(name)
  }
  return DEFAULT_NEW_BOT_DSH_TOOLS
    .filter(name => available.has(name))
    .map(name => `dsh:tool:${name}`)
}
