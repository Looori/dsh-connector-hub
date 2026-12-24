import type { AuthConfig, RemoteConfig } from './catalog'
import {
  CUSTOM_CONNECTOR_PREFIX,
  isValidCustomConnectorId,
  validateCustomMeta,
  validateCustomRemoteUrl,
  validateStoredCustomAuth,
  type ConnectorSource,
  type CustomConnectorMeta,
} from './custom-connector'
import { validateToolPolicy, type ConnectorToolPolicy } from './tool-policy'

export const CONNECTOR_CONFIG_VERSION = 1
export const CONNECTOR_ID_PATTERN = /^[a-z0-9-]{1,24}$/
const FORBIDDEN_CONNECTOR_IDS = new Set(['__proto__', 'constructor', 'prototype'])
export const TOOL_LOADING_MODES = ['eager', 'on-demand'] as const
export type ToolLoadingMode = typeof TOOL_LOADING_MODES[number]

export function isToolLoadingMode(value: unknown): value is ToolLoadingMode {
  return value === 'eager' || value === 'on-demand'
}

export function normalizeToolLoading(value: ToolLoadingMode | undefined): ToolLoadingMode {
  return value === 'on-demand' ? 'on-demand' : 'eager'
}

const HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
const FORBIDDEN_REMOTE_HEADERS = new Set([
  'accept', 'authorization', 'connection', 'content-encoding', 'content-length', 'content-type', 'cookie',
  'host', 'keep-alive', 'last-event-id', 'mcp-protocol-version', 'mcp-session-id', 'proxy-authenticate',
  'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'x-connector-hub-key',
])

export interface StoredConnector {
  catalogRevision: string
  source?: ConnectorSource
  customMeta?: CustomConnectorMeta
  remote: RemoteConfig
  auth: AuthConfig
  enabled: boolean
  addedAt: string
  toolPolicy?: ConnectorToolPolicy
  toolLoading?: ToolLoadingMode
}

export interface ConnectorConfig {
  schemaVersion: 1
  connectors: Record<string, StoredConnector>
}

export type ConfigMigration = (value: unknown) => unknown

export class ConnectorConfigError extends Error {
  constructor(
    message: string,
    readonly code: 'invalid' | 'unsupported-version' | 'missing-migration',
  ) {
    super(message)
    this.name = 'ConnectorConfigError'
  }
}

export function emptyConnectorConfig(): ConnectorConfig {
  return { schemaVersion: CONNECTOR_CONFIG_VERSION, connectors: {} }
}

/** Own-property lookup that prevents prototype keys like "constructor" from matching. */
export function getStoredConnector(
  connectors: Readonly<Record<string, StoredConnector>> | undefined,
  id: string,
): StoredConnector | undefined {
  return connectors && Object.hasOwn(connectors, id) ? connectors[id] : undefined
}

/** Migrate an unknown on-disk value to the current version without mutating it. */
export function migrateConnectorConfig(
  value: unknown,
  migrations: Readonly<Record<number, ConfigMigration>> = {},
): unknown {
  if (!isRecord(value)) throw invalid('config must be an object')
  let current = value
  let version = readVersion(current)

  while (version < CONNECTOR_CONFIG_VERSION) {
    const migrate = migrations[version]
    if (!migrate) {
      throw new ConnectorConfigError(`No migration registered for config schemaVersion ${version}`, 'missing-migration')
    }
    const next = migrate(current)
    if (!isRecord(next)) throw invalid(`Migration from schemaVersion ${version} must return an object`)
    const nextVersion = readVersion(next)
    if (nextVersion <= version) throw invalid(`Migration from schemaVersion ${version} did not advance the version`)
    current = next
    version = nextVersion
  }

  if (version !== CONNECTOR_CONFIG_VERSION) {
    throw new ConnectorConfigError(`Unsupported config schemaVersion ${version}`, 'unsupported-version')
  }
  return current
}

export function parseConnectorConfig(
  value: unknown,
  migrations: Readonly<Record<number, ConfigMigration>> = {},
): ConnectorConfig {
  const config = migrateConnectorConfig(value, migrations)
  if (!isRecord(config)) throw invalid('config must be an object')
  if (!isRecord(config.connectors)) throw invalid('config.connectors must be an object')

  for (const [id, connector] of Object.entries(config.connectors)) {
    const path = `config.connectors.${id}`
    if (!CONNECTOR_ID_PATTERN.test(id) || FORBIDDEN_CONNECTOR_IDS.has(id)) throw invalid(`${path}: invalid connector id`)
    if (!isRecord(connector)) throw invalid(`${path} must be an object`)
    if (typeof connector.catalogRevision !== 'string' || connector.catalogRevision.length === 0) {
      throw invalid(`${path}.catalogRevision must be a non-empty string`)
    }
    if (typeof connector.enabled !== 'boolean') throw invalid(`${path}.enabled must be a boolean`)
    if (typeof connector.addedAt !== 'string' || connector.addedAt.length === 0) {
      throw invalid(`${path}.addedAt must be a non-empty string`)
    }
    validateRemote(connector.remote, path)
    if (!isRecord(connector.auth) || !['oauth', 'api-key', 'none'].includes(String(connector.auth.type))) {
      throw invalid(`${path}.auth has an unsupported type`)
    }
    if (connector.auth.type === 'api-key' && Object.hasOwn(connector.auth, 'valueTemplate')
      && (typeof connector.auth.valueTemplate !== 'string'
        || connector.auth.valueTemplate.split('${value}').length !== 2)) {
      throw invalid(`${path}.auth.valueTemplate must contain exactly one \${value} placeholder`)
    }
    if (connector.source !== undefined && connector.source !== 'catalog' && connector.source !== 'custom') {
      throw invalid(`${path}.source must be "catalog" or "custom"`)
    }
    if (id.startsWith(CUSTOM_CONNECTOR_PREFIX) && connector.source !== 'custom') {
      throw invalid(`${path}: "byo-" connector ids require source "custom"`)
    }
    if (connector.source === 'custom') {
      if (!isValidCustomConnectorId(id)) {
        throw invalid(`${path}: custom connector id must match byo-<slug>`)
      }
      validateCustomMeta(connector.customMeta, `${path}.customMeta`, invalid)
      validateStoredCustomAuth(connector.auth, path, invalid)
      const queryAuthName = isRecord(connector.auth) && connector.auth.type === 'api-key'
        && connector.auth.in === 'query' && typeof connector.auth.name === 'string'
        ? connector.auth.name
        : undefined
      validateCustomRemoteUrl(
        isRecord(connector.remote) ? connector.remote.url : undefined,
        { queryAuthName },
        message => invalid(`${path}.remote.url: ${message}`),
      )
      if (isRecord(connector.remote) && connector.remote.headers !== undefined) {
        throw invalid(`${path}.remote.headers is not supported for custom connectors`)
      }
      if (isRecord(connector.remote) && connector.remote.probe !== undefined) {
        throw invalid(`${path}.remote.probe is not supported for custom connectors`)
      }
    } else if (connector.customMeta !== undefined) {
      throw invalid(`${path}.customMeta is only allowed for custom connectors`)
    }
    if (connector.toolPolicy !== undefined) {
      validateToolPolicy(connector.toolPolicy, `${path}.toolPolicy`, invalid)
    }
    if (connector.toolLoading !== undefined && !isToolLoadingMode(connector.toolLoading)) {
      throw invalid(`${path}.toolLoading must be "eager" or "on-demand"`)
    }
    assertNoSecrets(connector, path)
  }
  return config as unknown as ConnectorConfig
}

function validateRemote(remote: unknown, path: string): void {
  if (!isRecord(remote) || remote.type !== 'streamable-http' || typeof remote.url !== 'string') {
    throw invalid(`${path}.remote must be a streamable-http remote`)
  }
  let url: URL
  try {
    url = new URL(remote.url)
  } catch {
    throw invalid(`${path}.remote.url must be a valid URL`)
  }
  const loopbackHttp = url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  if (url.protocol !== 'https:' && !loopbackHttp) throw invalid(`${path}.remote.url must use HTTPS`)
  if (remote.probe !== undefined) {
    if (!isRecord(remote.probe) || typeof remote.probe.tool !== 'string'
      || remote.probe.tool.length === 0 || remote.probe.tool.length > 128) {
      throw invalid(`${path}.remote.probe.tool must be a non-empty string of at most 128 characters`)
    }
    if (remote.probe.arguments !== undefined && (!isRecord(remote.probe.arguments)
      || JSON.stringify(remote.probe.arguments).length > 4096)) {
      throw invalid(`${path}.remote.probe.arguments must be an object of at most 4096 JSON characters`)
    }
  }
  if (remote.headers === undefined) return
  if (!isRecord(remote.headers) || Object.keys(remote.headers).length > 16) {
    throw invalid(`${path}.remote.headers must be an object with at most 16 entries`)
  }
  for (const [name, value] of Object.entries(remote.headers)) {
    if (!HEADER_NAME_PATTERN.test(name) || FORBIDDEN_REMOTE_HEADERS.has(name.toLowerCase())) {
      throw invalid(`${path}.remote.headers contains an invalid or reserved header name`)
    }
    if (typeof value !== 'string' || value.length === 0 || value.length > 4096) {
      throw invalid(`${path}.remote.headers values must be non-empty strings of at most 4096 characters`)
    }
  }
}

function assertNoSecrets(value: unknown, path: string): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoSecrets(item, `${path}[${index}]`))
    return
  }
  if (!isRecord(value)) return
  for (const [key, child] of Object.entries(value)) {
    const normalized = key.toLowerCase().replace(/[_-]/g, '')
    if (['token', 'accesstoken', 'refreshtoken', 'apikey', 'secret', 'clientsecret', 'password'].includes(normalized)) {
      throw invalid(`${path}.${key}: credentials are not allowed in connector config`)
    }
    assertNoSecrets(child, `${path}.${key}`)
  }
}

function readVersion(value: Record<string, unknown>): number {
  if (!Number.isInteger(value.schemaVersion) || Number(value.schemaVersion) < 0) {
    throw invalid('config.schemaVersion must be a non-negative integer')
  }
  return Number(value.schemaVersion)
}

function invalid(message: string): ConnectorConfigError {
  return new ConnectorConfigError(message, 'invalid')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
