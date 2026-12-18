const SENSITIVE_QUERY_KEYS = new Set([
  'key', 'ak', 'token', 'accesstoken', 'refreshtoken', 'apikey', 'secret', 'clientsecret', 'code',
])

/** Redact credentials while preserving a useful, non-sensitive upstream location. */
export function redactUrl(input: string | URL): string {
  let url: URL
  try {
    url = new URL(input)
  } catch {
    return 'REDACTED_INVALID_URL'
  }

  if (url.username) url.username = 'REDACTED'
  if (url.password) url.password = 'REDACTED'
  for (const key of [...new Set(url.searchParams.keys())]) {
    if (SENSITIVE_QUERY_KEYS.has(normalizeKey(key))) url.searchParams.set(key, 'REDACTED')
  }
  url.hash = ''
  return url.toString()
}

/** Remove common credential shapes from errors before they reach logs or status responses. */
export function redactSensitiveText(input: string): string {
  return input
    .replace(/Raw body:[\s\S]*$/i, 'Raw body: [REDACTED]')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 REDACTED')
    .replace(/(^|[\s?&;,"'(])((?:key|ak|token|access_token|refresh_token|api_key|apikey|secret|client_secret|id_token|code|password)=)[^\s&#;,"')]+/gi, '$1$2REDACTED')
    .replace(/((?:\\"|")(?:access_token|refresh_token|accessToken|refreshToken|token|apiKey|api_key|client_secret|clientSecret|secret|id_token|password|authorization|x-api-key|x-connector-hub-key|x-tencent-meeting-token|cookie)(?:\\"|")\s*:\s*(?:\\"|"))[^"\\]*((?:\\"|"))/gi, '$1REDACTED$2')
    .replace(/\bmcp_token=[^\s,&;"]+/gi, 'mcp_token=REDACTED')
    .replace(/\b((?:access_token|refresh_token|client_secret|id_token|token|api[_-]?key|x-api-key|x-connector-hub-key|x-tencent-meeting-token|authorization|cookie)\s*:\s*)[^\s,;]+/gi, '$1REDACTED')
}

/** Scrub exact active secret strings from text before storing or returning diagnostics. */
export function scrubLiteralSecrets(input: string, secrets: ReadonlyArray<string | undefined>): string {
  let result = input
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 6) {
      result = result.split(secret).join('REDACTED')
    }
  }
  return result
}

export function safeErrorMessage(
  error: unknown,
  maxLength = 300,
  secrets: ReadonlyArray<string | undefined> = [],
): string {
  const raw = errorWithCause(error)
  const safe = scrubLiteralSecrets(redactSensitiveText(raw), secrets) || 'Unknown error'
  return safe.length > maxLength ? `${safe.slice(0, maxLength)}…` : safe
}

function errorWithCause(error: unknown, depth = 0): string {
  let message = error instanceof Error ? error.message : String(error)
  if (error && typeof error === 'object') {
    if ('code' in error && typeof error.code === 'string' && /^[A-Z0-9_]{3,64}$/.test(error.code)
      && !message.includes(error.code)) {
      message = `${message} (${error.code})`
    }
    const hasStatusText = 'statusText' in error && typeof error.statusText === 'string'
    const status = hasStatusText && 'status' in error && typeof error.status === 'number' ? error.status : undefined
    const statusText = hasStatusText ? error.statusText : ''
    if (status !== undefined && !message.includes(`HTTP ${status}`)) {
      message = `${message} (HTTP ${status}${statusText ? ` ${statusText}` : ''})`
    }
  }
  if (depth >= 3 || !(error instanceof Error) || error.cause === undefined) return message
  const cause = errorWithCause(error.cause, depth + 1)
  return cause && cause !== message ? `${message}: ${cause}` : message
}

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[_-]/g, '')
}
