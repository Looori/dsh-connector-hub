import { normalizeSensitiveKey, SENSITIVE_QUERY_KEYS } from '../shared/custom-connector'

// Any char outside unreserved token chars (excluding plain keywords like "token" / "password")
// can terminate a regex token match and must be pre-scrubbed before regex redaction runs.
const DELIMITER_SECRET_PATTERN = /[^A-Za-z0-9._~+-]/
const BUILTIN_QUERY_OR_PARAM_KEYS =
  'key|ak|token|access[._-]?token|refresh[._-]?token|api[._-]?key|x[._-]?api[._-]?key|x[._-]?connector[._-]?hub[._-]?key|x[._-]?tencent[._-]?meeting[._-]?token|secret|client[._-]?secret|id[._-]?token|session[._-]?token|auth[._-]?token|mcp[._-]?token|access[._-]?key|private[._-]?key|code|password|passwd|pwd|authorization|auth|bearer|sig|signature|credentials|x[._-]?amz[._-]?security[._-]?token|x[._-]?amz[._-]?signature'
const BUILTIN_JSON_KEYS =
  'access[._-]?token|refresh[._-]?token|accessToken|refreshToken|token|apiKey|api[._-]?key|x[._-]?api[._-]?key|client[._-]?secret|clientSecret|secret|id[._-]?token|session[._-]?token|auth[._-]?token|mcp[._-]?token|access[._-]?key|private[._-]?key|password|passwd|pwd|authorization|auth|bearer|sig|signature|credentials|x[._-]?amz[._-]?security[._-]?token|x[._-]?amz[._-]?signature|x[._-]?connector[._-]?hub[._-]?key|x[._-]?tencent[._-]?meeting[._-]?token|cookie'

/** Redact credentials while preserving a useful, non-sensitive upstream location. */
export function redactUrl(
  input: string | URL,
  extraSensitiveQueryKeys: ReadonlyArray<string | undefined> = [],
): string {
  let url: URL
  try {
    url = new URL(input)
  } catch {
    return 'REDACTED_INVALID_URL'
  }

  const extra = new Set(
    extraSensitiveQueryKeys
      .filter((key): key is string => typeof key === 'string' && key.length > 0)
      .map(normalizeSensitiveKey),
  )
  if (url.username) url.username = 'REDACTED'
  if (url.password) url.password = 'REDACTED'
  for (const key of [...new Set(url.searchParams.keys())]) {
    const normalized = normalizeSensitiveKey(key)
    if (SENSITIVE_QUERY_KEYS.has(normalized) || extra.has(normalized)) {
      url.searchParams.set(key, 'REDACTED')
    }
  }
  url.hash = ''
  return url.toString()
}

function scanPlainQuoted(input: string, start: number, quote: '"' | "'"): number {
  let i = start
  while (i < input.length) {
    const ch = input[i]
    if (ch === '\\') {
      i += i + 1 < input.length ? 2 : 1
      continue
    }
    if (ch === quote) return i + 1
    i += 1
  }
  return input.length
}

/**
 * Linear-time scanner for a JSON-escaped string value following `\"key\":\"`.
 * Treats `\"` (1 backslash) or raw `"` as closing delimiters, keeps escaped
 * inner quotes (`\\\"`, 3 backslashes, or any non-quote escape) inside the
 * redacted span, and consumes a lone trailing `\` at EOS without backtracking.
 */
function scanEscapedJsonValue(input: string, start: number): { end: number, closeToken: string } {
  let i = start
  while (i < input.length) {
    const ch = input[i]
    if (ch === '"') {
      return { end: i, closeToken: '' }
    }
    if (ch === '\\') {
      let bs = 0
      while (i + bs < input.length && input[i + bs] === '\\') bs += 1
      if (i + bs >= input.length) {
        return { end: input.length, closeToken: '' }
      }
      if (input[i + bs] === '"') {
        if (bs === 1) {
          return { end: i + 2, closeToken: '\\"' }
        }
        const afterQuote = i + bs + 1
        if (bs >= 5 && bs % 4 === 1 && (afterQuote >= input.length || /[,}\]\s]/.test(input[afterQuote]))) {
          return { end: afterQuote, closeToken: '\\"' }
        }
        i = afterQuote
        continue
      }
      i += bs + 1
      continue
    }
    i += 1
  }
  return { end: input.length, closeToken: '' }
}

/** Replace key=value, \"key\":\"value\", "key":"value", and key: value linearly in O(n). */
function redactKeyPatterns(input: string, keyGroup: string): string {
  // 1. Escaped JSON \"key\":\"value\"
  let result = ''
  let cursor = 0
  const escapedJsonHead = new RegExp(`\\\\"(?:${keyGroup})\\\\"\\s*:\\s*\\\\"`, 'gi')
  let match: RegExpExecArray | null
  while ((match = escapedJsonHead.exec(input)) !== null) {
    const valueStart = match.index + match[0].length
    const { end, closeToken } = scanEscapedJsonValue(input, valueStart)
    result += input.slice(cursor, valueStart) + 'REDACTED' + closeToken
    cursor = end
    escapedJsonHead.lastIndex = end
  }
  result += input.slice(cursor)

  // 2. Plain JSON "key":"value"
  const src2 = result
  result = ''
  cursor = 0
  const plainJsonHead = new RegExp(`"(?:${keyGroup})"\\s*:\\s*"`, 'gi')
  while ((match = plainJsonHead.exec(src2)) !== null) {
    const valueStart = match.index + match[0].length
    const end = scanPlainQuoted(src2, valueStart, '"')
    const hasCloseQuote = end > valueStart && src2[end - 1] === '"' && countPrecedingBackslashes(src2, end - 1) % 2 === 0
    result += src2.slice(cursor, valueStart) + 'REDACTED' + (hasCloseQuote ? '"' : '')
    cursor = end
    plainJsonHead.lastIndex = end
  }
  result += src2.slice(cursor)

  // 3. key=value (bare, single-quoted, double-quoted, or odd-backslash escaped-quoted `\"...`, `\\\"...`)
  const src3 = result
  result = ''
  cursor = 0
  const eqHead = new RegExp(`(?:^|(?<=[\\s?&;,"'()]))((?:${keyGroup})=)`, 'gi')
  while ((match = eqHead.exec(src3)) !== null) {
    const valueStart = match.index + match[0].length
    let end = valueStart
    let closeToken = ''
    let openBs = 0
    while (src3[valueStart + openBs] === '\\') openBs += 1
    if (openBs > 0 && openBs % 2 === 1 && src3[valueStart + openBs] === '"') {
      const scanned = scanEscapedJsonValue(src3, valueStart + openBs + 1)
      end = scanned.end
      closeToken = scanned.closeToken
    } else if (src3[valueStart] === '"' || src3[valueStart] === "'") {
      const quote = src3[valueStart] as '"' | "'"
      end = scanPlainQuoted(src3, valueStart + 1, quote)
      if (end > valueStart + 1 && src3[end - 1] === quote && countPrecedingBackslashes(src3, end - 1) % 2 === 0) {
        closeToken = quote
      }
    } else {
      while (end < src3.length && !/[\s&#;,"')]/.test(src3[end])) end += 1
    }
    if (end === valueStart) continue
    result += src3.slice(cursor, valueStart) + 'REDACTED' + closeToken
    cursor = end
    eqHead.lastIndex = end
  }
  result += src3.slice(cursor)

  // 4. Header-style key: value
  return result.replace(
    new RegExp(`(?<![A-Za-z0-9_-])((?:${keyGroup})\\s*:\\s*)[^\\s,;]+`, 'gi'),
    '$1REDACTED',
  )
}

function countPrecedingBackslashes(input: string, index: number): number {
  let count = 0
  for (let i = index - 1; i >= 0 && input[i] === '\\'; i -= 1) count += 1
  return count
}

/** Remove common credential shapes from errors before they reach logs or status responses. */
export function redactSensitiveText(
  input: string,
  extraSensitiveKeys: ReadonlyArray<string | undefined> = [],
): string {
  let result = input
    .replace(/Raw body:[\s\S]*$/i, 'Raw body: [REDACTED]')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 REDACTED')
    .replace(/\bmcp_token=[^\s,&;"]+/gi, 'mcp_token=REDACTED')
  result = redactKeyPatterns(result, BUILTIN_QUERY_OR_PARAM_KEYS)
  result = redactKeyPatterns(result, BUILTIN_JSON_KEYS)

  for (const keyName of extraSensitiveKeys) {
    if (typeof keyName !== 'string' || keyName.length === 0) continue
    result = redactKeyPatterns(result, escapeRegExp(keyName))
  }
  return result
}

/** Scrub exact active secret strings (raw, URL-encoded, and JSON-escaped forms) from text. */
export function scrubLiteralSecrets(input: string, secrets: ReadonlyArray<string | undefined>): string {
  let result = input
  for (const secret of secrets) {
    if (typeof secret !== 'string' || secret.length < 4) continue
    const variants = new Set<string>([secret])
    try {
      const encoded = encodeURIComponent(secret)
      variants.add(encoded)
      variants.add(encoded.replace(/%[0-9A-F]{2}/g, m => m.toLowerCase()))
    } catch { /* ignore lone surrogates */ }
    try {
      const formEncoded = new URLSearchParams({ k: secret }).toString().slice(2)
      variants.add(formEncoded)
      variants.add(formEncoded.replace(/%[0-9A-F]{2}/g, m => m.toLowerCase()))
    } catch { /* ignore */ }
    const jsonEscaped = JSON.stringify(secret).slice(1, -1)
    const jsonSlashEscaped = jsonEscaped.replaceAll('/', '\\/')
    const doubleJsonEscaped = JSON.stringify(jsonEscaped).slice(1, -1)
    const doubleJsonSlashEscaped = JSON.stringify(jsonSlashEscaped).slice(1, -1)
    variants.add(jsonEscaped)
    variants.add(secret.replaceAll('/', '\\/'))
    variants.add(jsonSlashEscaped)
    variants.add(doubleJsonEscaped)
    variants.add(doubleJsonEscaped.replaceAll('/', '\\/'))
    variants.add(doubleJsonSlashEscaped)
    variants.add(doubleJsonSlashEscaped.replaceAll('/', '\\/'))
    for (const variant of variants) {
      if (variant.length >= 6) {
        result = result.split(variant).join('REDACTED')
      } else if (variant.length >= 4) {
        result = result.replace(
          new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(variant)}(?![A-Za-z0-9])`, 'g'),
          'REDACTED',
        )
      }
    }
  }
  return result
}

/** Pre-scrub delimiter-bearing secrets, apply regex redaction, post-scrub all literals, then truncate. */
export function redactText(
  input: string,
  maxLength: number,
  secrets: ReadonlyArray<string | undefined> = [],
  extraSensitiveKeys: ReadonlyArray<string | undefined> = [],
): string {
  const delimiterSecrets = secrets.filter(
    (s): s is string => typeof s === 'string' && s.length >= 4 && DELIMITER_SECRET_PATTERN.test(s),
  )
  const preScrubbed = delimiterSecrets.length > 0 ? scrubLiteralSecrets(input, delimiterSecrets) : input
  const safe = scrubLiteralSecrets(redactSensitiveText(preScrubbed, extraSensitiveKeys), secrets)
  return safe.length > maxLength ? `${safe.slice(0, maxLength)}…` : safe
}

export function safeErrorMessage(
  error: unknown,
  maxLength = 300,
  secrets: ReadonlyArray<string | undefined> = [],
  extraSensitiveKeys: ReadonlyArray<string | undefined> = [],
): string {
  const raw = errorWithCause(error)
  const safe = redactText(raw, maxLength, secrets, extraSensitiveKeys)
  return safe || 'Unknown error'
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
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
