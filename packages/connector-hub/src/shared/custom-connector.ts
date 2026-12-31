import type { ApiKeyAuth, NoneAuth } from './catalog'

export const CUSTOM_CONNECTOR_PREFIX = 'byo-'
export const CUSTOM_CONNECTOR_ID_PATTERN = /^byo-[a-z0-9](?:[a-z0-9-]{0,18}[a-z0-9])?$/
export const CUSTOM_CONNECTOR_REVISION = 'custom'
export const CUSTOM_NAME_MAX_LENGTH = 64
export const CUSTOM_DESCRIPTION_MAX_LENGTH = 240
export const CUSTOM_URL_MAX_LENGTH = 2048
export const CUSTOM_VALUE_TEMPLATE_MAX_LENGTH = 128

const CUSTOM_HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
const CUSTOM_QUERY_NAME_PATTERN = /^[A-Za-z0-9._-]{1,64}$/
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f-\x9f]/
// Unicode bidi, zero-width, and format override controls capable of spoofing names.
const BIDI_OR_FORMAT_PATTERN = /[\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/
const NON_LATIN1_PATTERN = /[^\x00-\xff]/
const WHITESPACE_PATTERN = /\s/

const FORBIDDEN_CUSTOM_AUTH_HEADERS = new Set([
  'accept',
  'connection',
  'content-encoding',
  'content-length',
  'content-type',
  'cookie',
  'host',
  'keep-alive',
  'last-event-id',
  'mcp-protocol-version',
  'mcp-session-id',
  'metadata',
  'metadata-flavor',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'x-aws-ec2-metadata-token',
  'x-aws-ec2-metadata-token-ttl-seconds',
  'x-connector-hub-key',
  'x-google-metadata-request',
])

export const SENSITIVE_QUERY_KEYS = new Set([
  'key',
  'ak',
  'token',
  'accesstoken',
  'refreshtoken',
  'apikey',
  'secret',
  'clientsecret',
  'code',
  'password',
  'passwd',
  'pwd',
  'authorization',
  'auth',
  'mcptoken',
  'xapikey',
  'idtoken',
  'sessiontoken',
  'authtoken',
  'accesskey',
  'privatekey',
  'bearer',
  'sig',
  'signature',
  'credentials',
  'xamzsecuritytoken',
  'xamzsignature',
])

export function normalizeSensitiveKey(key: string): string {
  return key.toLowerCase().replace(/[\s._-]+/g, '')
}

const BLOCKED_METADATA_HOSTS = new Set([
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
])

export type ConnectorSource = 'catalog' | 'custom'

export interface CustomConnectorMeta {
  name: string
  description?: string
}

export type CustomConnectorAuthInput =
  | { type: 'none' }
  | {
    type: 'api-key'
    in: 'header' | 'query'
    name: string
    valueTemplate?: string
  }

export interface CustomConnectorInput {
  id: string
  name: string
  description?: string
  url: string
  auth: CustomConnectorAuthInput
  key?: string
  readOnly?: boolean
  allowResources?: boolean
  confirmTrust: boolean
}

export function isValidCustomConnectorId(value: unknown): value is string {
  return typeof value === 'string' && CUSTOM_CONNECTOR_ID_PATTERN.test(value)
}

export function validateCustomMeta(
  value: unknown,
  path: string,
  createError: (message: string) => Error = message => new Error(message),
): CustomConnectorMeta {
  if (!isRecord(value)) throw createError(`${path} must be an object`)
  for (const key of Object.keys(value)) {
    if (key !== 'name' && key !== 'description') {
      throw createError(`${path} contains an unsupported field: ${key}`)
    }
  }
  if (typeof value.name !== 'string') throw createError(`${path}.name must be a string`)
  const name = value.name.trim()
  if (name.length === 0 || name.length > CUSTOM_NAME_MAX_LENGTH || CONTROL_CHAR_PATTERN.test(name) || BIDI_OR_FORMAT_PATTERN.test(name)) {
    throw createError(`${path}.name must be 1-${CUSTOM_NAME_MAX_LENGTH} printable characters`)
  }
  if (value.description === undefined) return { name }
  if (typeof value.description !== 'string') throw createError(`${path}.description must be a string`)
  const description = value.description.trim()
  if (description.length > CUSTOM_DESCRIPTION_MAX_LENGTH || CONTROL_CHAR_PATTERN.test(description) || BIDI_OR_FORMAT_PATTERN.test(description)) {
    throw createError(`${path}.description must be at most ${CUSTOM_DESCRIPTION_MAX_LENGTH} printable characters`)
  }
  return description.length > 0 ? { name, description } : { name }
}

/**
 * Validate a user-supplied remote Streamable HTTP endpoint.
 * Allows HTTPS or exact loopback HTTP (`127.0.0.1`, `localhost`, `[::1]`), and blocks
 * embedded credentials, fragments, secret-bearing query params, unspecified addresses,
 * link-local ranges, and cloud metadata hosts (including IPv4-mapped IPv6).
 */
export function validateCustomRemoteUrl(
  rawUrl: unknown,
  options: { queryAuthName?: string } = {},
  createError: (message: string) => Error = message => new Error(message),
): string {
  if (typeof rawUrl !== 'string') throw createError('Remote URL must be a string')
  const trimmed = rawUrl.trim()
  if (
    trimmed.length === 0
    || trimmed.length > CUSTOM_URL_MAX_LENGTH
    || CONTROL_CHAR_PATTERN.test(trimmed)
    || WHITESPACE_PATTERN.test(trimmed)
  ) {
    throw createError('Remote URL must be a valid URL without whitespace or control characters')
  }
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    throw createError('Remote URL must be a valid URL')
  }
  const loopbackHttp = url.protocol === 'http:' && isExactLoopbackHost(url.hostname)
  if (url.protocol !== 'https:' && !loopbackHttp) {
    throw createError('Custom connector URL must use HTTPS (or http://127.0.0.1 / localhost / [::1] for local servers)')
  }
  if (url.username || url.password) {
    throw createError('Custom connector URL must not contain embedded credentials')
  }
  if (url.hash) {
    throw createError('Custom connector URL must not contain a fragment')
  }
  if (isBlockedCustomHost(url.hostname)) {
    throw createError('Custom connector URL host is blocked for security')
  }
  const reservedQuery = options.queryAuthName ? normalizeSensitiveKey(options.queryAuthName) : undefined
  for (const key of url.searchParams.keys()) {
    const normalized = normalizeSensitiveKey(key)
    if (SENSITIVE_QUERY_KEYS.has(normalized)) {
      throw createError(`Custom connector URL must not contain credential query parameter "${key}"`)
    }
    if (reservedQuery && normalized === reservedQuery) {
      throw createError(`Custom connector URL must not duplicate auth query parameter "${key}"`)
    }
  }
  return url.toString()
}

export function validateCustomAuthInput(
  value: unknown,
  createError: (message: string) => Error = message => new Error(message),
): CustomConnectorAuthInput {
  if (!isRecord(value)) throw createError('auth must be an object')
  if (value.type === 'none') {
    for (const key of Object.keys(value)) {
      if (key !== 'type') throw createError(`auth contains an unsupported field: ${key}`)
    }
    return { type: 'none' }
  }
  if (value.type !== 'api-key') {
    throw createError('Custom connectors support only "none" or "api-key" authentication')
  }
  for (const key of Object.keys(value)) {
    if (!['type', 'in', 'name', 'valueTemplate'].includes(key)) {
      throw createError(`auth contains an unsupported field: ${key}`)
    }
  }
  if (value.in !== 'header' && value.in !== 'query') {
    throw createError('auth.in must be "header" or "query"')
  }
  if (typeof value.name !== 'string') throw createError('auth.name must be a string')
  const name = value.name.trim()
  if (value.in === 'header') {
    if (name.length === 0 || name.length > 64 || !CUSTOM_HEADER_NAME_PATTERN.test(name)
      || FORBIDDEN_CUSTOM_AUTH_HEADERS.has(name.toLowerCase())) {
      throw createError('auth.name is not an allowed HTTP header name')
    }
  } else if (!CUSTOM_QUERY_NAME_PATTERN.test(name)) {
    throw createError('auth.name must be 1-64 characters matching [A-Za-z0-9._-]')
  }
  if (value.valueTemplate === undefined || value.valueTemplate === '') {
    return { type: 'api-key', in: value.in, name }
  }
  if (typeof value.valueTemplate !== 'string'
    || value.valueTemplate.length > CUSTOM_VALUE_TEMPLATE_MAX_LENGTH
    || CONTROL_CHAR_PATTERN.test(value.valueTemplate)
    || (value.in === 'header' && NON_LATIN1_PATTERN.test(value.valueTemplate))
    || value.valueTemplate.split('${value}').length !== 2) {
    throw createError('auth.valueTemplate must contain exactly one ${value} placeholder without control characters')
  }
  return { type: 'api-key', in: value.in, name, valueTemplate: value.valueTemplate }
}

export function buildStoredCustomAuth(input: CustomConnectorAuthInput): NoneAuth | ApiKeyAuth {
  if (input.type === 'none') return { type: 'none' }
  return {
    type: 'api-key',
    in: input.in,
    name: input.name,
    ...(input.valueTemplate === undefined ? {} : { valueTemplate: input.valueTemplate }),
    label: { zh: input.name, en: input.name },
    helpUrl: '',
  }
}

export function validateStoredCustomAuth(
  value: unknown,
  path: string,
  createError: (message: string) => Error = message => new Error(message),
): void {
  if (!isRecord(value)) throw createError(`${path}.auth must be an object`)
  if (value.type === 'none') return
  if (value.type !== 'api-key') {
    throw createError(`${path}.auth has an unsupported type for custom connector`)
  }
  const core: Record<string, unknown> = {
    type: value.type,
    in: value.in,
    name: value.name,
    ...(Object.hasOwn(value, 'valueTemplate') ? { valueTemplate: value.valueTemplate } : {}),
  }
  validateCustomAuthInput(core, message => createError(`${path}.${message}`))
  if (typeof value.helpUrl === 'string' && value.helpUrl.length > 0 && !isSafeHttpsUrl(value.helpUrl)) {
    throw createError(`${path}.auth.helpUrl must be empty or use HTTPS`)
  }
}

export function validateCustomHeaderSecret(
  key: string,
  location: 'header' | 'query',
  createError: (message: string) => Error = message => new Error(message),
): void {
  if (location === 'header' && (CONTROL_CHAR_PATTERN.test(key) || NON_LATIN1_PATTERN.test(key))) {
    throw createError('API Key must contain only valid HTTP header characters (Latin-1, no control chars)')
  }
}

export function isSafeHttpsUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0
    || CONTROL_CHAR_PATTERN.test(value) || WHITESPACE_PATTERN.test(value)) {
    return false
  }
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && !url.username && !url.password
  } catch {
    return false
  }
}

export function previewOrigin(rawUrl: string): string | null {
  try {
    const normalized = validateCustomRemoteUrl(rawUrl)
    return new URL(normalized).origin
  } catch {
    return null
  }
}

export function isExactLoopbackHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase()
  return normalized === '127.0.0.1' || normalized === 'localhost' || normalized === '[::1]'
}

export function isIpLiteral(hostname: string): boolean {
  const bare = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname
  return parseIpv4(bare) !== null || bare.includes(':')
}

export function isBlockedCustomHost(hostname: string): boolean {
  const stripped = hostname.toLowerCase().replace(/\.+$/, '')
  const bare = stripped.startsWith('[') && stripped.endsWith(']') ? stripped.slice(1, -1) : stripped
  if (BLOCKED_METADATA_HOSTS.has(bare)) return true
  if (isExactLoopbackHost(hostname)) return false
  return isBlockedIpAddress(bare, { allowLoopback: false })
}

export function isBlockedIpAddress(rawIp: string, options: { allowLoopback?: boolean } = {}): boolean {
  const allowLoopback = options.allowLoopback === true
  const bare = rawIp.toLowerCase().startsWith('[') && rawIp.endsWith(']')
    ? rawIp.slice(1, -1).toLowerCase()
    : rawIp.toLowerCase()

  const ipv4 = parseIpv4(bare)
  if (ipv4) return isBlockedIpv4(ipv4, allowLoopback)

  if (bare.includes(':')) {
    const groups = expandIpv6Groups(bare)
    if (groups) {
      if (groups.every(group => group === 0)) return true // ::
      const isIpv6Loopback = groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0
        && groups[4] === 0 && groups[5] === 0 && groups[6] === 0 && groups[7] === 1
      if (isIpv6Loopback) return !allowLoopback
      if ((groups[0] & 0xffc0) === 0xfe80) return true // fe80::/10 link-local
      // fd00:ec2::254 (AWS IPv6 instance metadata service)
      if (
        groups[0] === 0xfd00 && groups[1] === 0x0ec2
        && groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0
        && groups[6] === 0 && groups[7] === 0x0254
      ) {
        return true
      }
      const embedded = extractEmbeddedIpv4(groups)
      if (embedded) return isBlockedIpv4(embedded, allowLoopback)
    }
  }
  return false
}

function isBlockedIpv4(octets: [number, number, number, number], allowLoopback: boolean): boolean {
  const [a, b, c, d] = octets
  if (a === 0) return true // 0.0.0.0/8 unspecified
  if (!allowLoopback && a === 127) return true // 127.0.0.0/8 loopback (when resolved from non-loopback hostname)
  if (a === 169 && b === 254) return true // 169.254.0.0/16 link-local & cloud IMDS
  if (a === 100 && b === 100 && c === 100 && d === 200) return true // Alibaba Cloud IMDS
  if (a === 168 && b === 63 && c === 129 && d === 16) return true // Azure WireServer
  return false
}

function extractEmbeddedIpv4(groups: number[]): [number, number, number, number] | null {
  const tail = (): [number, number, number, number] => [
    (groups[6] >> 8) & 0xff,
    groups[6] & 0xff,
    (groups[7] >> 8) & 0xff,
    groups[7] & 0xff,
  ]
  const zeros0to3 = groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0
  // IPv4-compatible ::/96 (excluding :: and ::1 handled by caller)
  if (zeros0to3 && groups[4] === 0 && groups[5] === 0) return tail()
  // IPv4-mapped ::ffff:0:0/96
  if (zeros0to3 && groups[4] === 0 && groups[5] === 0xffff) return tail()
  // RFC 2765 IPv4-translated ::ffff:0:0:0/96
  if (zeros0to3 && groups[4] === 0xffff && groups[5] === 0) return tail()
  // RFC 6052 NAT64 64:ff9b::/96 and RFC 8215 NAT64 64:ff9b:1::/48
  if (groups[0] === 0x0064 && groups[1] === 0xff9b && groups[3] === 0 && groups[4] === 0 && groups[5] === 0
    && (groups[2] === 0 || groups[2] === 0x0001)) {
    return tail()
  }
  // RFC 3056 6to4 2002::/16
  if (groups[0] === 0x2002) {
    return [
      (groups[1] >> 8) & 0xff,
      groups[1] & 0xff,
      (groups[2] >> 8) & 0xff,
      groups[2] & 0xff,
    ]
  }
  // RFC 4380 Teredo 2001:0000::/32 (client IPv4 is XOR-inverted in groups[6..7])
  if (groups[0] === 0x2001 && groups[1] === 0x0000) {
    const hi = groups[6] ^ 0xffff
    const lo = groups[7] ^ 0xffff
    return [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff]
  }
  // RFC 5214 ISATAP (interface identifier ::0:5efe:a.b.c.d or ::200:5efe:a.b.c.d)
  if ((groups[4] === 0x0000 || groups[4] === 0x0200) && groups[5] === 0x5efe) {
    return tail()
  }
  return null
}

function parseIpv4(host: string): [number, number, number, number] | null {
  const parts = host.split('.')
  if (parts.length !== 4) return null
  const octets: number[] = []
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    const value = Number(part)
    if (value < 0 || value > 255) return null
    octets.push(value)
  }
  return octets as [number, number, number, number]
}

function expandIpv6Groups(host: string): number[] | null {
  const zoneIndex = host.indexOf('%')
  const clean = zoneIndex === -1 ? host : host.slice(0, zoneIndex)
  const halves = clean.split('::')
  if (halves.length > 2) return null

  const parseSide = (side: string): number[] | null => {
    if (side === '') return []
    const tokens = side.split(':')
    const result: number[] = []
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i]
      if (token.includes('.')) {
        if (i !== tokens.length - 1) return null
        const v4 = parseIpv4(token)
        if (!v4) return null
        result.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3])
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(token)) return null
        result.push(Number.parseInt(token, 16))
      }
    }
    return result
  }

  const left = parseSide(halves[0])
  if (!left) return null
  if (halves.length === 1) return left.length === 8 ? left : null
  const right = parseSide(halves[1])
  if (!right) return null
  const missing = 8 - left.length - right.length
  if (missing < 1) return null
  return [...left, ...new Array<number>(missing).fill(0), ...right]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
