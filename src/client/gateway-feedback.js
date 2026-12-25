import { t } from './i18n.js'

/**
 * Maps an edge-admin unavailable/read-only reason code into a user-facing hint.
 */
export function unavailableReasonText(reason) {
  switch (String(reason ?? '').trim()) {
    case 'addon-missing':
    case 'not-installed':
    case 'no-controller':
    case 'unavailable':
    case 'edge-gateway-unavailable':
      return t('The Remote MCP gateway addon is not installed or not running.')
    case 'addon-disabled':
    case 'disabled':
      return t('The Remote MCP gateway is disabled.')
    case 'read-only':
    case 'bot/read-only':
    case 'unlocked':
      return t('This window is read-only or does not hold the team write lease.')
    case 'Edge gateway write lease lost.':
    case 'ELOCKLOST':
    case 'lock-lost':
      return t('The team write lease was lost. Wait for reconnection or reopen Settings.')
    case 'HTTP_401':
      return t('Your DSH session expired. Sign in again.')
    case 'HTTP_403':
      return t('DSH rejected this request. Check your permissions and request origin.')
    case 'bot/forbidden':
    case 'bot/refused':
      return t('Sign in as the DSH owner to manage external access.')
    case 'bot/not-found':
      return t('The gateway admin endpoint is unavailable.')
    default:
      return reason ? String(reason) : t('External access gateway is currently unavailable.')
  }
}

// The host can return a successful RPC envelope even when no operation ran.
export async function gatewayResult(request) {
  const result = await request
  if (result?.available === false) {
    const reason = result.reason || 'unavailable'
    throw Object.assign(new Error(unavailableReasonText(reason)), { gatewayReason: reason })
  }
  if (result?.ok === false) throw new Error(result.message || result.error?.message || t('Request failed'))
  return result
}

export function gatewayReason(error) {
  if (error?.gatewayReason) return error.gatewayReason
  if (['HTTP_401', 'HTTP_403', 'ELOCKLOST', 'bot/read-only', 'bot/forbidden', 'bot/refused', 'edge-gateway-unavailable'].includes(error?.code)) return error.code
  return undefined
}

export function accessErrorText(error) {
  const reason = gatewayReason(error)
  return reason ? unavailableReasonText(reason) : error?.message ?? String(error)
}

export function gatewayWritable(status) {
  const lease = status?.writeLease?.access ?? status?.lease?.access
  return status?.available === true && status.writable !== false && (lease == null || lease === 'locked')
}
