export type ConnectorStatus = 'connecting' | 'connected' | 'reauth-required' | 'failed' | 'disabled'

export const CONNECTOR_ERROR_CODES = [
  'server-name-conflict',
  'oauth-port-conflict',
  'oauth-refresh-failed',
  'oauth-reauth-required',
  'credential-missing',
  'keyring-unavailable',
  'upstream-auth-failed',
  'upstream-redirect-blocked',
  'upstream-unreachable',
  'upstream-timeout',
] as const

export type ConnectorErrorCode = typeof CONNECTOR_ERROR_CODES[number]

const CONNECTOR_ERROR_CODE_SET: ReadonlySet<string> = new Set(CONNECTOR_ERROR_CODES)

export function isConnectorErrorCode(value: unknown): value is ConnectorErrorCode {
  return typeof value === 'string' && CONNECTOR_ERROR_CODE_SET.has(value)
}

export interface MountRetryState {
  /** 1-based count of the scheduled or most recently attempted automatic reconnect. */
  attempt: number
  /** Maximum automatic reconnect attempts before giving up until manual remount. */
  maxAttempts: number
  /** ISO timestamp when the next automatic retry is scheduled, or null if not armed. */
  nextRetryAt: string | null
  /** True while an automatic reconnect timer is actively scheduled. */
  scheduled: boolean
  /** True when all automatic reconnect attempts were exhausted without recovery. */
  exhausted: boolean
}

export interface ConnectorDiagnostic {
  code: ConnectorErrorCode
  summary: string
  updatedAt: string
}

export interface ClassifiedConnectorError {
  code: ConnectorErrorCode | null
  retryable: boolean
}

export type MountPhase = 'pending' | 'loading' | 'active' | 'failed' | 'disposed' | 'unloading' | 'unknown'

export interface MountStatusInput {
  phase: MountPhase
  settled: boolean
  error?: string
}

export interface ProbeStatusInput {
  ok: boolean
  error?: string | null
}

export interface ConnectorStatusInput {
  enabled: boolean
  mount?: MountStatusInput
  /** Null means the DSH tool registry itself is unavailable; an empty list is valid. */
  tools: string[] | null
  probe?: ProbeStatusInput
  requiresReauth?: boolean
}

export interface DerivedConnectorStatus {
  status: ConnectorStatus
  error: string | null
}

/** Combine configuration, mcp-client lifecycle, tool registration and the latest gateway probe. */
export function deriveConnectorStatus(input: ConnectorStatusInput): DerivedConnectorStatus {
  if (!input.enabled) return { status: 'disabled', error: null }
  if (input.requiresReauth) return { status: 'reauth-required', error: null }

  const mount = input.mount
  if (mount?.error || mount?.phase === 'failed') {
    return { status: 'failed', error: mount.error ?? 'MCP client mount failed' }
  }
  if (!mount || !mount.settled || mount.phase === 'pending' || mount.phase === 'loading') {
    return { status: 'connecting', error: null }
  }
  if (mount.phase !== 'active') {
    return { status: 'failed', error: `MCP client is ${mount.phase}` }
  }
  if (input.tools === null) {
    return { status: 'failed', error: 'DSH tool registry is unavailable' }
  }
  if (input.probe && !input.probe.ok) {
    return { status: 'failed', error: input.probe.error || 'MCP probe failed' }
  }
  return { status: 'connected', error: null }
}

export interface ConnectorProbeResult {
  ok: boolean
  checkedAt: string
  durationMs: number
  /** Fully qualified names visible to the model. */
  tools: string[]
  server: { name: string, version: string } | null
  error: string | null
}

const TLS_ERROR_PATTERN = /(?:CERT_|ERR_TLS_|ERR_SSL_|UNABLE_TO_VERIFY|SELF_SIGNED|DEPTH_ZERO_SELF_SIGNED|UNABLE_TO_GET_ISSUER_CERT|certificate has expired|self-signed certificate|unable to get local issuer certificate|unable to verify (?:the first certificate|leaf signature)|does not match certificate'?s altnames|certificate verify failed|SSL routines|tlsv1 alert|handshake failure)/i
const PERMANENT_OAUTH_ERROR_PATTERN = /\b(?:HTTP\s+(?:400|401|403|404|405|422)|invalid_client|unauthorized_client|invalid_scope|invalid_request|unsupported_grant_type|access_denied|invalid_token)\b|Dynamic OAuth client registration is forbidden|public client identity is unavailable|IssuerMismatch|AuthorizationServerMismatch|InsecureTokenEndpoint/i
const TRANSIENT_NETWORK_PATTERN = /\b(?:ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ECONNRESET|EHOSTUNREACH|ENETUNREACH|EPIPE|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|TimeoutError|timed out|fetch failed|network error|temporarily_unavailable|server_error)\b|\bHTTP\s+(?:408|500|502|503|504)\b/i

export function isTlsErrorText(text: string): boolean {
  return TLS_ERROR_PATTERN.test(text)
}

export function isLocalServerNameConflict(text: string): boolean {
  return /^mcp-client:\s*serverName "[^"]+" is already in use/.test(text)
}

/**
 * Conservatively classify connector errors and decide whether startup auto-reconnect may retry.
 * Unknown errors, TLS/certificate errors, conflicts, revoked OAuth grants, missing credentials,
 * permanent OAuth errors, and upstream HTTP 401/403 rejections fail closed (retryable: false).
 */
export function classifyConnectorError(
  message: string | null | undefined,
  options: { requiresReauth?: boolean, existingCode?: ConnectorErrorCode | null } = {},
): ClassifiedConnectorError {
  const text = typeof message === 'string' ? message : ''
  const existing = options.existingCode ?? null

  if (existing === 'server-name-conflict' || isLocalServerNameConflict(text)) {
    return { code: 'server-name-conflict', retryable: false }
  }
  if (
    options.requiresReauth
    || existing === 'oauth-reauth-required'
    || /^OAuth (?:refresh token was rejected|refresh token is missing|access token was rejected); reauthorization is required$/i.test(text)
  ) {
    return { code: 'oauth-reauth-required', retryable: false }
  }
  if (existing === 'oauth-port-conflict' || /^Fixed OAuth callback port \d+ is already in use$/i.test(text)) {
    return { code: 'oauth-port-conflict', retryable: false }
  }
  if (
    existing === 'credential-missing'
    || /^(?:Connector credential is missing|OAuth credential is (?:missing|invalid)|API Key credential is invalid|Stored credential is corrupted or unsupported)$/i.test(text)
  ) {
    return { code: 'credential-missing', retryable: false }
  }
  if (
    existing === 'keyring-unavailable'
    || /^OS keyring unavailable:/i.test(text)
  ) {
    return { code: 'keyring-unavailable', retryable: false }
  }
  // Never silently retry TLS or certificate validation failures (checked BEFORE oauth-refresh-failed).
  if (isTlsErrorText(text)) {
    return { code: null, retryable: false }
  }
  if (existing === 'oauth-refresh-failed' || /^OAuth token refresh failed\b/i.test(text)) {
    const retryable = !PERMANENT_OAUTH_ERROR_PATTERN.test(text) && TRANSIENT_NETWORK_PATTERN.test(text)
    return { code: 'oauth-refresh-failed', retryable }
  }
  if (
    existing === 'upstream-redirect-blocked'
    || /^Custom connector upstream redirected/i.test(text)
  ) {
    return { code: 'upstream-redirect-blocked', retryable: false }
  }
  if (
    existing === 'upstream-auth-failed'
    || /\bHTTP\s+(?:401|403)\b/i.test(text)
    || /\bstatus(?: code)?\s*[:=]?\s*(?:401|403)\b/i.test(text)
  ) {
    return { code: 'upstream-auth-failed', retryable: false }
  }
  if (
    existing === 'upstream-timeout'
    || /\b(?:ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|TimeoutError|timed out)\b/i.test(text)
    || /\bHTTP\s+(?:408|504)\b/i.test(text)
  ) {
    return { code: 'upstream-timeout', retryable: true }
  }
  if (
    existing === 'upstream-unreachable'
    || /\b(?:ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ECONNRESET|EHOSTUNREACH|ENETUNREACH|EPIPE|fetch failed|network error)\b/i.test(text)
    || /\bHTTP\s+(?:500|502|503)\b/i.test(text)
  ) {
    return { code: 'upstream-unreachable', retryable: true }
  }
  return { code: existing, retryable: false }
}
