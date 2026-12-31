import type { CatalogUpdate } from '../shared/catalog'
import {
  getStoredConnector,
  isToolLoadingMode,
  type ConnectorConfig,
  type StoredConnector,
  type ToolLoadingMode,
} from '../shared/config'
import {
  buildStoredCustomAuth,
  CUSTOM_CONNECTOR_REVISION,
  isValidCustomConnectorId,
  validateCustomAuthInput,
  validateCustomHeaderSecret,
  validateCustomMeta,
  validateCustomRemoteUrl,
  type ConnectorSource,
  type CustomConnectorInput,
  type CustomConnectorMeta,
} from '../shared/custom-connector'
import {
  getSessionPolicy,
  SessionPolicyError,
  validateSessionId,
  type SessionConnectorItem,
  type SessionConnectorsResponse,
} from '../shared/session-policy'
import type { ConnectorDiagnostic, ConnectorErrorCode, ConnectorProbeResult } from '../shared/status'
import {
  evaluateToolPolicy,
  normalizeToolPolicy,
  validateToolPolicy,
  type ConnectorToolInfo,
  type ConnectorToolPolicy,
  type UpstreamToolSummary,
} from '../shared/tool-policy'
import { CatalogService, type CatalogResult } from './catalog'
import { catalogUpdates } from './catalog-updates'
import { probeApiKeyConnector, probeConnector, probeNoneConnector, probeOAuthConnector } from './health'
import { MountManager, type ConnectorMountSnapshot } from './mounts'
import { maskAccountName } from './oauth-account'
import type { OAuthTokenRefresher } from './oauth-refresh'
import { OAuthManager, type OAuthAttemptView, type OAuthStartResult } from './oauth'
import { redactUrl, safeErrorMessage } from './redact'
import { SecretFormatError, type ConnectorSecret, type OAuthSecret, type SecretStore } from './secrets'
import type { SessionConnectorEnforcer } from './session-enforcement'
import type { SessionPolicyStore } from './session-store'
import type { ConnectorStore } from './store'
import { publicToolName } from './tools-compat'

export class ConnectorHubError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message)
    this.name = 'ConnectorHubError'
  }
}

export interface ConnectorView extends ConnectorMountSnapshot {
  catalogRevision: string
  source: ConnectorSource
  customMeta: CustomConnectorMeta | null
  addedAt: string
  remote: StoredConnector['remote']
  auth: StoredConnector['auth']
  toolPolicy: ConnectorToolPolicy | null
  availableTools: ConnectorToolInfo[]
  runtimeToolCount: number
  gatewayToolCount: number
  lastProbe: ConnectorProbeResult | null
  diagnostic: ConnectorDiagnostic | null
  account?: string | null
  catalogUpdate: Omit<CatalogUpdate, 'id'> | null
}

export interface CatalogUpdateApplicationOptions {
  applyCatalogUpdate?: boolean
}

interface GatewayEndpoints {
  endpoint(id: string): { url: string, headers: Record<string, string> }
  getDiscoveredTools?(id: string): UpstreamToolSummary[]
  clearDiscoveredTools?(id: string): void
  lastError?(id: string): { code: ConnectorErrorCode | null, summary: string, updatedAt: string } | null
  clearLastError?(id: string): void
  pruneErrors?(activeIds: ReadonlySet<string>): void
}

export interface ConnectorHubServiceOptions {
  catalog: CatalogService
  store: ConnectorStore
  secrets: SecretStore
  mounts: MountManager
  gateway: GatewayEndpoints
  sessionStore?: SessionPolicyStore
  enforcer?: SessionConnectorEnforcer
  oauth?: OAuthManager
  oauthTokens?: OAuthTokenRefresher
  reauthRequired?: Set<string>
  probeCandidate?: (id: string, connector: StoredConnector, key: string) => Promise<ConnectorProbeResult>
  probeCustomNone?: (id: string, connector: StoredConnector) => Promise<ConnectorProbeResult>
  probeOAuthCandidate?: (id: string, connector: StoredConnector, secret: OAuthSecret) => Promise<ConnectorProbeResult>
  probeMounted?: (id: string, connector: StoredConnector) => Promise<ConnectorProbeResult>
  now?: () => Date
}

/** Transactional connector lifecycle shared by all Host routes. */
export class ConnectorHubService {
  private readonly catalog: CatalogService
  private readonly store: ConnectorStore
  private readonly secrets: SecretStore
  private readonly mounts: MountManager
  private readonly gateway: GatewayEndpoints
  private readonly sessionStore?: SessionPolicyStore
  private readonly enforcer?: SessionConnectorEnforcer
  private readonly oauth?: OAuthManager
  private readonly oauthTokens?: OAuthTokenRefresher
  private readonly reauthRequired: Set<string>
  private readonly probeCandidate: NonNullable<ConnectorHubServiceOptions['probeCandidate']>
  private readonly probeCustomNone: NonNullable<ConnectorHubServiceOptions['probeCustomNone']>
  private readonly probeOAuthCandidate: NonNullable<ConnectorHubServiceOptions['probeOAuthCandidate']>
  private readonly probeMounted: NonNullable<ConnectorHubServiceOptions['probeMounted']>
  private readonly now: () => Date
  private readonly probes = new Map<string, ConnectorProbeResult>()
  private readonly pendingProbes = new Map<string, Promise<ConnectorProbeResult>>()
  private readonly configurationGenerations = new Map<string, number>()
  private queue: Promise<void> = Promise.resolve()

  constructor(options: ConnectorHubServiceOptions) {
    this.catalog = options.catalog
    this.store = options.store
    this.secrets = options.secrets
    this.mounts = options.mounts
    this.gateway = options.gateway
    this.sessionStore = options.sessionStore
    this.enforcer = options.enforcer
    this.oauth = options.oauth
    this.oauthTokens = options.oauthTokens
    this.reauthRequired = options.reauthRequired ?? new Set()
    this.probeCandidate = options.probeCandidate ?? probeApiKeyConnector
    this.probeCustomNone = options.probeCustomNone ?? probeNoneConnector
    this.probeOAuthCandidate = options.probeOAuthCandidate ?? probeOAuthConnector
    this.probeMounted = options.probeMounted ?? (async id => {
      const connector = getStoredConnector(options.store.snapshot()?.connectors, id)
      const probeConfig = connector?.remote.probe
      const probeDisabled = probeConfig !== undefined
        && connector?.toolPolicy?.disabledTools?.includes(probeConfig.tool) === true
      const activeSecrets: Array<string | undefined> = []
      if (connector && connector.auth.type !== 'none') {
        const storedSecret = await options.secrets.read(id).catch(() => null)
        if (storedSecret && 'apiKey' in storedSecret) activeSecrets.push(storedSecret.apiKey)
        if (storedSecret && 'tokens' in storedSecret) {
          activeSecrets.push(storedSecret.tokens.access_token, storedSecret.tokens.refresh_token)
        }
      }
      const sensitiveKeys = connector?.auth.type === 'api-key' ? [connector.auth.name] : []
      return probeConnector(id, options.gateway.endpoint(id), {
        probe: probeDisabled ? undefined : probeConfig,
        secrets: activeSecrets,
        sensitiveKeys,
      })
    })
    this.now = options.now ?? (() => new Date())
  }

  async start(): Promise<void> {
    const config = await this.store.read()
    await this.sessionStore?.read()
    await this.mounts.reconcile(config.connectors)
    this.enforcer?.syncAll()
  }

  async getCatalog(): Promise<CatalogResult & { updates: CatalogUpdate[] }> {
    const result = await this.catalog.load()
    const config = this.store.snapshot() ?? await this.store.read()
    return { ...result, updates: catalogUpdates(config, result.catalog) }
  }

  refreshCatalog(): Promise<CatalogResult & { updates: CatalogUpdate[] }> {
    return this.serialize(async () => {
      const result = await this.catalog.load(true)
      const config = await this.store.read()
      return { ...result, updates: catalogUpdates(config, result.catalog) }
    })
  }

  listConnectors(): Promise<ConnectorView[]> {
    return this.serialize(async () => {
      const config = await this.sync()
      return this.views(config)
    })
  }

  connectApiKey(id: string, key?: string, options: CatalogUpdateApplicationOptions = {}): Promise<ConnectorView> {
    return this.serialize(async () => {
      const config = await this.sync()
      const applyCatalogUpdate = options.applyCatalogUpdate === true
      const { candidate, existing } = await this.connectionCandidate(config, id, applyCatalogUpdate)
      if (candidate.auth.type !== 'api-key') throw new ConnectorHubError('Connector does not use API Key authentication')
      let candidateKey = key
      if (candidateKey === undefined && applyCatalogUpdate && existing) {
        const secret = await this.secrets.read(id)
        if (secret && 'apiKey' in secret) candidateKey = secret.apiKey
      }
      if (!candidateKey) throw new ConnectorHubError('API Key must not be empty')
      if (candidate.source === 'custom') {
        validateCustomHeaderSecret(candidateKey, candidate.auth.in, message => new ConnectorHubError(message))
      }
      const probe = await this.probeCandidate(id, candidate, candidateKey)
      if (!probe.ok) {
        throw new ConnectorHubError(
          safeErrorMessage(probe.error ?? 'API Key probe failed', 300, [candidateKey], [candidate.auth.name]),
        )
      }
      return this.commitCandidate(config, id, candidate, { v: 1, apiKey: candidateKey }, probe)
    })
  }

  connectCustom(input: CustomConnectorInput): Promise<ConnectorView> {
    return this.serialize(async () => {
      if (input.confirmTrust !== true) {
        throw new ConnectorHubError('You must confirm the custom connector trust warning before connecting')
      }
      if (!isValidCustomConnectorId(input.id)) {
        throw new ConnectorHubError('Custom connector id must start with "byo-" and contain only lowercase letters, digits, or hyphens (5-24 chars)')
      }
      const customMeta = validateCustomMeta(
        { name: input.name, ...(input.description !== undefined ? { description: input.description } : {}) },
        'customMeta',
        message => new ConnectorHubError(message),
      )
      const authInput = validateCustomAuthInput(input.auth, message => new ConnectorHubError(message))
      const url = validateCustomRemoteUrl(
        input.url,
        { queryAuthName: authInput.type === 'api-key' && authInput.in === 'query' ? authInput.name : undefined },
        message => new ConnectorHubError(message),
      )
      let candidateKey: string | undefined
      if (authInput.type === 'api-key') {
        if (typeof input.key !== 'string' || input.key.length === 0 || input.key.length > 16 * 1024) {
          throw new ConnectorHubError('Expected a non-empty string API Key')
        }
        validateCustomHeaderSecret(input.key, authInput.in, message => new ConnectorHubError(message))
        candidateKey = input.key
      } else if (input.key !== undefined && input.key.length > 0) {
        throw new ConnectorHubError('API Key must not be provided for auth type "none"')
      }
      const readOnly = input.readOnly !== false
      const allowResources = input.allowResources === true
      const initialPolicy = normalizeToolPolicy({ readOnly, allowResources })

      const config = await this.sync()
      if (getStoredConnector(config.connectors, input.id)) {
        throw new ConnectorHubError('A connector with this id already exists', 409)
      }
      const catalogResult = await this.catalog.load()
      if (catalogResult.catalog.connectors.some(connector => connector.id === input.id)) {
        throw new ConnectorHubError('Custom connector id conflicts with a catalog connector', 409)
      }

      const candidate: StoredConnector = {
        catalogRevision: CUSTOM_CONNECTOR_REVISION,
        source: 'custom',
        customMeta,
        remote: { type: 'streamable-http', url },
        auth: buildStoredCustomAuth(authInput),
        enabled: true,
        addedAt: this.now().toISOString(),
        ...(initialPolicy === undefined ? {} : { toolPolicy: initialPolicy }),
      }

      const probe = authInput.type === 'api-key'
        ? await this.probeCandidate(input.id, candidate, candidateKey!)
        : await this.probeCustomNone(input.id, candidate)
      if (!probe.ok) {
        throw new ConnectorHubError(
          safeErrorMessage(
            probe.error ?? 'Custom connector probe failed',
            300,
            [candidateKey],
            authInput.type === 'api-key' ? [authInput.name] : [],
          ),
        )
      }
      const secret: ConnectorSecret | null = authInput.type === 'api-key'
        ? { v: 1, apiKey: candidateKey! }
        : null
      return this.commitCandidate(config, input.id, candidate, secret, probe, { rejectIfExists: true })
    })
  }

  startOAuth(id: string, options: CatalogUpdateApplicationOptions = {}): Promise<OAuthStartResult> {
    return this.serialize(async () => {
      if (!this.oauth) throw new ConnectorHubError('OAuth support is unavailable', 500)
      const config = await this.sync()
      const { candidate } = await this.connectionCandidate(config, id, options.applyCatalogUpdate === true)
      if (candidate.auth.type !== 'oauth') throw new ConnectorHubError('Connector does not use OAuth authentication')
      return this.oauth.start(id, candidate, secret => this.completeOAuth(id, candidate, secret))
    })
  }

  private async connectionCandidate(
    config: ConnectorConfig,
    id: string,
    applyCatalogUpdate: boolean,
  ): Promise<{ candidate: StoredConnector, existing: StoredConnector | undefined }> {
    const catalogResult = await this.catalog.load()
    const existing = getStoredConnector(config.connectors, id)
    const item = catalogResult.catalog.connectors.find(connector => connector.id === id)
    if (applyCatalogUpdate) {
      if (existing?.source === 'custom') {
        throw new ConnectorHubError('Catalog updates do not apply to custom connectors')
      }
      const changed = existing && item && catalogUpdates(config, catalogResult.catalog)
        .some(update => update.id === id && update.kind === 'changed')
      if (!changed) throw new ConnectorHubError('Catalog update is not available for this connector')
    }
    const source = existing && !applyCatalogUpdate ? existing : item
    if (!source) throw new ConnectorHubError('Unknown connector id', 404)
    return {
      existing,
      candidate: {
        catalogRevision: existing && !applyCatalogUpdate ? existing.catalogRevision : catalogResult.catalog.revision,
        ...(existing?.source === 'custom' && !applyCatalogUpdate ? { source: 'custom' as const } : {}),
        ...(existing?.source === 'custom' && existing.customMeta && !applyCatalogUpdate
          ? { customMeta: structuredClone(existing.customMeta) }
          : {}),
        remote: structuredClone(source.remote),
        auth: structuredClone(source.auth),
        enabled: existing?.enabled ?? true,
        addedAt: existing?.addedAt ?? this.now().toISOString(),
        ...(existing?.toolPolicy === undefined ? {} : { toolPolicy: structuredClone(existing.toolPolicy) }),
        ...(existing?.toolLoading === undefined ? {} : { toolLoading: existing.toolLoading }),
      },
    }
  }

  oauthStatus(attemptId: string): OAuthAttemptView {
    if (!this.oauth) throw new ConnectorHubError('OAuth support is unavailable', 500)
    return this.oauth.status(attemptId)
  }

  cancelOAuth(attemptId: string): Promise<{ cancelled: true }> {
    if (!this.oauth) throw new ConnectorHubError('OAuth support is unavailable', 500)
    return this.oauth.cancel(attemptId)
  }

  private completeOAuth(id: string, candidate: StoredConnector, secret: OAuthSecret): Promise<void> {
    return this.serialize(async () => {
      const config = await this.sync()
      const existing = getStoredConnector(config.connectors, id)
      const nextCandidate: StoredConnector = {
        ...structuredClone(candidate),
        enabled: existing?.enabled ?? candidate.enabled,
        addedAt: existing?.addedAt ?? candidate.addedAt,
      }
      if (existing) {
        if (existing.toolPolicy === undefined) delete nextCandidate.toolPolicy
        else nextCandidate.toolPolicy = structuredClone(existing.toolPolicy)
        if (existing.toolLoading === undefined) delete nextCandidate.toolLoading
        else nextCandidate.toolLoading = existing.toolLoading
      }
      const probe = await this.probeOAuthCandidate(id, nextCandidate, secret)
      if (!probe.ok) throw new ConnectorHubError(probe.error ?? 'OAuth probe failed')
      await this.commitCandidate(config, id, nextCandidate, secret, probe)
    })
  }

  private async commitCandidate(
    config: ConnectorConfig,
    id: string,
    candidate: StoredConnector,
    secret: ConnectorSecret | null,
    probe: ConnectorProbeResult,
    options: { rejectIfExists?: boolean } = {},
  ): Promise<ConnectorView> {
    const existing = getStoredConnector(config.connectors, id)
    let previousSecret: ConnectorSecret | null = null
    if (existing && existing.auth.type !== 'none') {
      try {
        previousSecret = await this.secrets.read(id)
      } catch (error) {
        if (!(error instanceof SecretFormatError)) throw error
      }
    }
    const activeSecrets: Array<string | undefined> = secret && 'apiKey' in secret
      ? [secret.apiKey]
      : (secret && 'tokens' in secret ? [secret.tokens.access_token, secret.tokens.refresh_token] : [])
    const extraSensitiveKeys: Array<string | undefined> = candidate.auth.type === 'api-key'
      ? [candidate.auth.name]
      : []
    this.bumpConfiguration(id)
    if (existing && existing.remote.url !== candidate.remote.url) {
      this.gateway.clearDiscoveredTools?.(id)
    }
    let committedStore = false
    let wroteSecret = false
    try {
      let next: ConnectorConfig
      if (options.rejectIfExists) {
        // Reserve the ID atomically against concurrent disk writes before touching keychain.
        next = await this.store.update(draft => {
          if (Object.hasOwn(draft.connectors, id)) {
            throw new ConnectorHubError('A connector with this id already exists', 409)
          }
          draft.connectors[id] = candidate
        })
        committedStore = true
        if (secret !== null) {
          await this.secrets.write(id, secret)
          wroteSecret = true
        }
      } else {
        if (secret !== null) {
          await this.secrets.write(id, secret)
          wroteSecret = true
        }
        next = await this.store.update(draft => { draft.connectors[id] = candidate })
        committedStore = true
      }
      const mount = candidate.enabled
        ? await this.mounts.remount(id, candidate)
        : await this.unmounted(id)
      if (mount.status === 'failed') {
        throw new ConnectorHubError(
          safeErrorMessage(mount.error ?? 'MCP client mount failed', 300, activeSecrets, extraSensitiveKeys),
          502,
        )
      }
      this.reauthRequired.delete(id)
      this.oauthTokens?.clearError?.(id)
      this.gateway.clearLastError?.(id)
      this.probes.set(id, probe)
      return this.view(id, next.connectors[id])
    } catch (error) {
      if (committedStore) {
        await this.store.update(draft => {
          if (existing) draft.connectors[id] = existing
          else if (Object.hasOwn(draft.connectors, id)) delete draft.connectors[id]
        }).catch(() => {})
      }
      if (wroteSecret) {
        if (previousSecret) await this.secrets.write(id, previousSecret).catch(() => {})
        else await this.secrets.delete(id).catch(() => {})
      }
      if (existing?.enabled) await this.mounts.remount(id, existing).catch(() => {})
      else if (committedStore) await this.mounts.unmount(id).catch(() => {})
      throw error
    }
  }

  async probe(id: string): Promise<ConnectorView> {
    const connector = getStoredConnector(this.store.snapshot()?.connectors, id)
    if (!connector) throw new ConnectorHubError('Connector is not added', 404)
    const generation = this.configurationGeneration(id)
    const result = await this.sharedProbe(id)
    if (this.configurationGeneration(id) === generation) this.probes.set(id, result)
    const current = getStoredConnector(this.store.snapshot()?.connectors, id)
    if (!current) throw new ConnectorHubError('Connector is not added', 404)
    return this.view(id, current)
  }

  private configurationGeneration(id: string): number {
    return this.configurationGenerations.get(id) ?? 0
  }

  private bumpConfiguration(id: string): void {
    this.configurationGenerations.set(id, this.configurationGeneration(id) + 1)
  }

  private async sharedProbe(id: string): Promise<ConnectorProbeResult> {
    const pending = this.pendingProbes.get(id)
    if (pending) return pending
    const connector = getStoredConnector(this.store.snapshot()?.connectors, id)
    if (!connector) throw new ConnectorHubError('Connector is not added', 404)
    const promise = this.probeMounted(id, connector)
    this.pendingProbes.set(id, promise)
    try {
      return await promise
    } finally {
      if (this.pendingProbes.get(id) === promise) this.pendingProbes.delete(id)
    }
  }

  remount(id: string): Promise<ConnectorView> {
    return this.serialize(async () => {
      const config = await this.sync()
      const connector = getStoredConnector(config.connectors, id)
      if (!connector) throw new ConnectorHubError('Connector is not added', 404)
      if (!connector.enabled) throw new ConnectorHubError('Enable the connector before remounting', 409)
      if (this.reauthRequired.has(id)) throw new ConnectorHubError('Reauthorization is required before remounting', 409)
      this.oauthTokens?.clearError?.(id)
      this.gateway.clearLastError?.(id)
      await this.mounts.remount(id, connector)
      return this.view(id, connector)
    })
  }

  setEnabled(id: string, enabled: boolean): Promise<ConnectorView> {
    return this.serialize(async () => {
      await this.sync()
      const current = await this.store.read()
      if (!getStoredConnector(current.connectors, id)) throw new ConnectorHubError('Connector is not added', 404)
      if (enabled && this.reauthRequired.has(id)) throw new ConnectorHubError('Reauthorization is required before enabling', 409)
      this.bumpConfiguration(id)
      const next = await this.store.update(draft => {
        const target = getStoredConnector(draft.connectors, id)
        if (!target) throw new ConnectorHubError('Connector is not added', 404)
        target.enabled = enabled
      })
      const connector = getStoredConnector(next.connectors, id)
      if (!connector) throw new ConnectorHubError('Connector is not added', 404)
      if (enabled) {
        this.oauthTokens?.clearError?.(id)
        this.gateway.clearLastError?.(id)
        await this.mounts.remount(id, connector)
      } else await this.mounts.unmount(id)
      return this.view(id, connector)
    })
  }

  setToolPolicy(id: string, input: ConnectorToolPolicy): Promise<ConnectorView> {
    return this.serialize(async () => {
      const hasExplicitAllowResources = Object.hasOwn(input, 'allowResources') && input.allowResources !== undefined
      const normalized = validateToolPolicy(input, 'toolPolicy', message => new ConnectorHubError(message))
      const config = await this.sync()
      const existing = getStoredConnector(config.connectors, id)
      if (!existing) throw new ConnectorHubError('Connector is not added', 404)
      this.bumpConfiguration(id)
      try {
        const next = await this.store.update(draft => {
          const target = getStoredConnector(draft.connectors, id)
          if (!target) throw new ConnectorHubError('Connector is not added', 404)
          // Preserve existing fail-closed allowResources: false when a caller omits allowResources.
          const merged = normalizeToolPolicy({
            readOnly: normalized?.readOnly,
            disabledTools: normalized?.disabledTools,
            allowResources: hasExplicitAllowResources
              ? input.allowResources
              : target.toolPolicy?.allowResources,
          })
          if (merged === undefined) delete target.toolPolicy
          else target.toolPolicy = structuredClone(merged)
        })
        const connector = getStoredConnector(next.connectors, id)
        if (!connector) throw new ConnectorHubError('Connector is not added', 404)
        if (connector.enabled && !this.reauthRequired.has(id)) {
          const mount = await this.mounts.remount(id, connector)
          if (mount.status === 'failed') {
            const activeSecrets = await this.readActiveSecrets(id, connector)
            throw new ConnectorHubError(
              safeErrorMessage(mount.error ?? 'MCP client mount failed', 300, activeSecrets, connector.auth.type === 'api-key' ? [connector.auth.name] : []),
              502,
            )
          }
        }
        return this.view(id, connector)
      } catch (error) {
        await this.store.update(draft => {
          draft.connectors[id] = existing
        }).catch(() => {})
        if (existing.enabled && !this.reauthRequired.has(id)) {
          await this.mounts.remount(id, existing).catch(() => {})
        }
        throw error
      }
    })
  }

  setToolLoading(id: string, input: ToolLoadingMode): Promise<ConnectorView> {
    return this.serialize(async () => {
      if (!isToolLoadingMode(input)) throw new ConnectorHubError('toolLoading must be "eager" or "on-demand"')
      const config = await this.sync()
      const existing = getStoredConnector(config.connectors, id)
      if (!existing) throw new ConnectorHubError('Connector is not added', 404)
      if (input === 'on-demand' && !this.mounts.onDemandSupported) {
        throw new ConnectorHubError('On-demand tool loading requires DeepSeek Harness 0.3.0 or later', 409)
      }
      this.bumpConfiguration(id)
      try {
        const next = await this.store.update(draft => {
          const target = getStoredConnector(draft.connectors, id)
          if (!target) throw new ConnectorHubError('Connector is not added', 404)
          if (input === 'eager') delete target.toolLoading
          else target.toolLoading = 'on-demand'
        })
        const connector = getStoredConnector(next.connectors, id)
        if (!connector) throw new ConnectorHubError('Connector is not added', 404)
        if (connector.enabled && !this.reauthRequired.has(id)) {
          const mount = await this.mounts.remount(id, connector)
          if (mount.status === 'failed') {
            const activeSecrets = await this.readActiveSecrets(id, connector)
            throw new ConnectorHubError(
              safeErrorMessage(mount.error ?? 'MCP client mount failed', 300, activeSecrets, connector.auth.type === 'api-key' ? [connector.auth.name] : []),
              502,
            )
          }
        }
        return this.view(id, connector)
      } catch (error) {
        await this.store.update(draft => {
          draft.connectors[id] = existing
        }).catch(() => {})
        if (existing.enabled && !this.reauthRequired.has(id)) {
          await this.mounts.remount(id, existing).catch(() => {})
        }
        throw error
      }
    })
  }

  getSessionConnectors(rawSessionId: string): Promise<SessionConnectorsResponse> {
    return this.serialize(async () => {
      const sessionId = parseSessionIdOrThrow(rawSessionId)
      const config = await this.sync()
      await this.enforcer?.ensureLineageLoaded(sessionId)
      return this.buildSessionConnectorsResponse(config, sessionId)
    })
  }

  setSessionConnector(rawSessionId: string, id: string, enabled: boolean): Promise<SessionConnectorsResponse> {
    return this.serialize(async () => {
      if (!this.sessionStore) throw new ConnectorHubError('Session policy store is unavailable', 500)
      const sessionId = parseSessionIdOrThrow(rawSessionId)
      const config = await this.sync()
      if (!getStoredConnector(config.connectors, id)) {
        throw new ConnectorHubError('Connector is not added', 404)
      }
      await this.enforcer?.ensureLineageLoaded(sessionId)
      const policy = this.sessionPolicyFor(sessionId)
      const keepEmptyOverride = policy.inheritedFrom !== null || this.enforcer?.hasSubagentParent(sessionId) === true
      try {
        await this.sessionStore.setConnectorEnabled(sessionId, id, enabled, {
          seedDisabled: policy.disabled,
          keepEmptyOverride,
          protectedSessionIds: this.enforcer?.protectedSessionIds(),
        })
      } catch (error) {
        if (error instanceof SessionPolicyError) throw new ConnectorHubError(error.message)
        throw error
      }
      this.enforcer?.syncAll()
      return this.buildSessionConnectorsResponse(config, sessionId)
    })
  }

  remove(id: string): Promise<{ removed: true }> {
    return this.serialize(async () => {
      const config = await this.sync()
      const connector = getStoredConnector(config.connectors, id)
      if (!connector) throw new ConnectorHubError('Connector is not added', 404)
      const secret = connector.auth.type === 'none' ? null : await this.secrets.read(id).catch(() => null)
      this.bumpConfiguration(id)
      await this.oauth?.cancelConnector(id)
      await this.mounts.unmount(id)
      if (connector.auth.type !== 'none') await this.secrets.delete(id)
      await this.store.update(draft => {
        if (Object.hasOwn(draft.connectors, id)) delete draft.connectors[id]
      })
      if (this.sessionStore) {
        const snapshot = this.sessionStore.snapshot()
        if (snapshot && this.enforcer) {
          await Promise.all(
            Object.entries(snapshot.sessions)
              .filter(([, entry]) => entry.disabledConnectors.includes(id))
              .map(([sessionId]) => this.enforcer?.ensureLineageLoaded(sessionId)),
          )
        }
        const changed = await this.sessionStore.removeConnectorEverywhere(id, {
          shouldKeepEmpty: sessionId => this.enforcer?.hasSubagentParent(sessionId) ?? false,
          protectedSessionIds: this.enforcer?.protectedSessionIds(),
        })
        if (changed) this.enforcer?.syncAll()
      }
      this.reauthRequired.delete(id)
      this.oauthTokens?.clearError?.(id)
      this.gateway.clearLastError?.(id)
      this.probes.delete(id)
      this.gateway.clearDiscoveredTools?.(id)
      if (connector.auth.type === 'oauth' && secret && 'tokens' in secret) {
        await this.oauthTokens?.revoke(id, connector, secret).catch(() => {})
      }
      return { removed: true }
    })
  }

  private async sync(): Promise<ConnectorConfig> {
    const { config, changed } = await this.store.reloadIfChanged()
    if (changed) {
      const activeIds = new Set(Object.keys(config.connectors))
      this.oauthTokens?.pruneErrors?.(activeIds)
      this.gateway.pruneErrors?.(activeIds)
      await this.mounts.reconcile(config.connectors)
    }
    const sessionReload = await this.sessionStore?.reloadIfChanged()
    if (changed || sessionReload?.changed) this.enforcer?.syncAll()
    return config
  }

  private sessionPolicyFor(sessionId: string): { disabled: string[], inheritedFrom: string | null } {
    if (this.enforcer) {
      const effective = this.enforcer.effectivePolicy(sessionId)
      return { disabled: effective.disabled, inheritedFrom: effective.inheritedFrom }
    }
    const entry = getSessionPolicy(this.sessionStore?.snapshot()?.sessions, sessionId)
    return { disabled: entry ? [...entry.disabledConnectors] : [], inheritedFrom: null }
  }

  private buildSessionConnectorsResponse(config: ConnectorConfig, sessionId: string): SessionConnectorsResponse {
    const { disabled, inheritedFrom } = this.sessionPolicyFor(sessionId)
    const disabledSet = new Set(disabled)
    const connectors: SessionConnectorItem[] = Object.entries(config.connectors).map(([id, connector]) => {
      const probe = this.probes.get(id) ?? null
      const mount = this.mounts.list(
        { [id]: connector },
        probe ? { [id]: probe } : {},
        this.reauthRequired,
      )[0]
      const availableTools = this.availableTools(id, connector)
      const gatewayCount = connector.enabled ? gatewayToolCountFor(id, mount, availableTools) : 0
      const runtimeCount = connector.enabled ? mount.tools.length : 0
      return {
        id,
        source: connector.source ?? 'catalog',
        customName: connector.customMeta?.name ?? null,
        enabledInSession: !disabledSet.has(id),
        globallyEnabled: connector.enabled,
        status: mount.status,
        toolPolicy: normalizeToolPolicy(connector.toolPolicy) ?? null,
        toolLoading: mount.toolLoading,
        effectiveToolLoading: mount.effectiveToolLoading,
        tools: mount.tools,
        availableToolCount: gatewayCount,
        runtimeToolCount: runtimeCount,
        gatewayToolCount: gatewayCount,
      }
    })
    return {
      sessionId,
      inheritedFrom,
      connectors,
      liveTools: this.enforcer?.liveSessionTools(sessionId) ?? null,
    }
  }

  private async views(config: ConnectorConfig): Promise<ConnectorView[]> {
    const result = await this.catalog.load()
    const updates = catalogUpdates(config, result.catalog)
    return Promise.all(Object.keys(config.connectors).map(id => this.view(id, config.connectors[id], updates)))
  }

  private async view(id: string, connector: StoredConnector, updates?: CatalogUpdate[]): Promise<ConnectorView> {
    const probe = this.probes.get(id) ?? null
    const mount = this.mounts.list(
      { [id]: connector },
      probe ? { [id]: probe } : {},
      this.reauthRequired,
    )[0]
    let account: string | null = null
    if (connector.auth.type === 'oauth') {
      const secret = await this.secrets.read(id).catch(() => null)
      const name = secret && 'tokens' in secret ? secret.account?.name : undefined
      if (typeof name === 'string') account = maskAccountName(name)
    }
    const catalogResult = updates ? undefined : this.catalog.snapshotResult()
    const currentUpdates = updates ?? (catalogResult ? catalogUpdates({
      schemaVersion: 1,
      connectors: { [id]: connector },
    }, catalogResult.catalog) : [])
    const catalogUpdate = currentUpdates.find(update => update.id === id) ?? null
    const toolPolicy = normalizeToolPolicy(connector.toolPolicy) ?? null
    const availableTools = this.availableTools(id, connector)
    const runtimeToolCount = mount.tools.length
    const gatewayToolCount = gatewayToolCountFor(id, mount, availableTools)
    const gatewayError = this.gateway.lastError?.(id) ?? null
    const oauthError = this.oauthTokens?.lastError?.(id) ?? null
    const diagnostic = this.buildDiagnostic(mount, probe, oauthError, gatewayError)
    return {
      ...mount,
      catalogRevision: connector.catalogRevision,
      source: connector.source ?? 'catalog',
      customMeta: connector.customMeta ? structuredClone(connector.customMeta) : null,
      addedAt: connector.addedAt,
      remote: {
        ...connector.remote,
        url: redactUrl(
          connector.remote.url,
          connector.auth.type === 'api-key' && connector.auth.in === 'query' ? [connector.auth.name] : [],
        ),
      },
      auth: structuredClone(connector.auth),
      toolPolicy,
      availableTools,
      runtimeToolCount,
      gatewayToolCount,
      lastProbe: probe,
      diagnostic,
      account,
      catalogUpdate: catalogUpdate
        ? { kind: catalogUpdate.kind, fields: [...catalogUpdate.fields] }
        : null,
    }
  }

  private buildDiagnostic(
    mount: ConnectorMountSnapshot,
    probe: ConnectorProbeResult | null,
    oauthError: ConnectorDiagnostic | null,
    gatewayError: { code: ConnectorErrorCode | null, summary: string, updatedAt: string } | null,
  ): ConnectorDiagnostic | null {
    if (!mount.enabled) return null
    if (mount.status === 'reauth-required') {
      return oauthError?.code === 'oauth-reauth-required'
        ? oauthError
        : {
            code: 'oauth-reauth-required',
            summary: 'Reauthorization is required',
            updatedAt: this.now().toISOString(),
          }
    }
    if (mount.status !== 'failed' || !mount.errorCode) return null
    const oauthMatch = oauthError && oauthError.code === mount.errorCode ? oauthError : null
    const gatewayMatch = gatewayError && gatewayError.code === mount.errorCode
      ? { code: gatewayError.code, summary: gatewayError.summary, updatedAt: gatewayError.updatedAt }
      : null
    if (oauthMatch && gatewayMatch) {
      const oauthTs = Date.parse(oauthMatch.updatedAt)
      const gatewayTs = Date.parse(gatewayMatch.updatedAt)
      if (Number.isFinite(gatewayTs) && (!Number.isFinite(oauthTs) || gatewayTs > oauthTs)) {
        return gatewayMatch
      }
      return oauthMatch
    }
    if (oauthMatch) return oauthMatch
    if (gatewayMatch) return gatewayMatch
    return {
      code: mount.errorCode,
      summary: mount.error ?? '',
      updatedAt: probe && !probe.ok
        ? probe.checkedAt
        : (mount.mountedAt ?? this.now().toISOString()),
    }
  }

  private availableTools(id: string, connector: StoredConnector): ConnectorToolInfo[] {
    const discovered = this.gateway.getDiscoveredTools?.(id) ?? []
    const byName = new Map<string, UpstreamToolSummary>(discovered.map(tool => [tool.name, tool]))
    for (const disabled of connector.toolPolicy?.disabledTools ?? []) {
      if (!byName.has(disabled)) byName.set(disabled, { name: disabled })
    }
    const knownReadOnlyTools = connector.remote.probe
      ? new Set([connector.remote.probe.tool])
      : undefined
    return [...byName.values()]
      .sort((left, right) => left.name.localeCompare(right.name))
      .map(tool => {
        const evaluation = evaluateToolPolicy(tool, connector.toolPolicy, {
          knownReadOnlyTools,
          discovered: true,
          untrustedAnnotations: connector.source === 'custom',
        })
        return {
          name: tool.name,
          publicName: publicToolName(id, tool.name),
          description: tool.description ?? null,
          ...evaluation,
        }
      })
  }

  private async unmounted(id: string): Promise<ConnectorMountSnapshot> {
    await this.mounts.unmount(id)
    return this.mounts.list({})[0] ?? {
      id, enabled: false, status: 'disabled', phase: null, generation: null,
      mountedAt: null, tools: [], error: null, errorCode: null, reconnect: null,
      toolLoading: 'eager', effectiveToolLoading: 'eager',
      onDemandSupported: this.mounts.onDemandSupported,
    }
  }

  private async readActiveSecrets(id: string, connector: StoredConnector): Promise<Array<string | undefined>> {
    if (connector.auth.type === 'none') return []
    const storedSecret = await this.secrets.read(id).catch(() => null)
    if (!storedSecret) return []
    if ('apiKey' in storedSecret) return [storedSecret.apiKey]
    return [storedSecret.tokens.access_token, storedSecret.tokens.refresh_token]
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation)
    this.queue = result.then(() => undefined, () => undefined)
    return result
  }
}

function gatewayToolCountFor(
  id: string,
  mount: ConnectorMountSnapshot,
  availableTools: readonly ConnectorToolInfo[],
): number {
  if (availableTools.length > 0) {
    const loaderPublicName = mount.effectiveToolLoading === 'on-demand'
      ? publicToolName(id, 'load_tools')
      : null
    return availableTools.filter(tool => (
      tool.allowed && (loaderPublicName === null || tool.publicName !== loaderPublicName)
    )).length
  }
  return mount.effectiveToolLoading === 'eager' ? mount.tools.length : 0
}

function parseSessionIdOrThrow(value: unknown): string {
  try {
    return validateSessionId(value)
  } catch (error) {
    throw new ConnectorHubError(error instanceof Error ? error.message : 'Invalid session id')
  }
}
