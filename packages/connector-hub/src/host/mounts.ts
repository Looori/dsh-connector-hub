import type { Context, Fiber } from '@deepseek-ai/cordis'
import * as defaultMcpClient from '@deepseek-ai/dsh-mcp-client'
import {
  getStoredConnector,
  normalizeToolLoading,
  type StoredConnector,
  type ToolLoadingMode,
} from '../shared/config'
import { normalizeToolPolicy } from '../shared/tool-policy'
import {
  classifyConnectorError,
  deriveConnectorStatus,
  isLocalServerNameConflict,
  type ConnectorErrorCode,
  type ConnectorStatus,
  type MountPhase,
  type MountRetryState,
  type ProbeStatusInput,
} from '../shared/status'
import { safeErrorMessage } from './redact'
import { tryListRegisteredToolNames, type ToolRuntimeCompat } from './tools-compat'

export const DEFAULT_RECONNECT_MAX_ATTEMPTS = 4
export const DEFAULT_RECONNECT_BASE_DELAY_MS = 2_000
export const DEFAULT_RECONNECT_MAX_DELAY_MS = 30_000
export const DEFAULT_RECONNECT_JITTER_RATIO = 0.2

type MountFiber = Fiber & PromiseLike<Fiber>
type McpClientPlugin = typeof defaultMcpClient

interface GatewayEndpoints {
  endpoint(id: string): { url: string, headers: Record<string, string> }
  errorSeq?(): number
  lastError?(id: string): {
    seq?: number
    code: ConnectorErrorCode | null
    retryable?: boolean
    summary: string
    updatedAt: string
  } | null
}

type ToolRegistry = Pick<ToolRuntimeCompat, 'schemas' | 'getAll'>

export interface MountRetryPolicyOptions {
  maxAttempts?: number
  baseDelayMs?: number
  maxDelayMs?: number
  jitterRatio?: number
  random?: () => number
}

interface ResolvedRetryPolicy {
  maxAttempts: number
  baseDelayMs: number
  maxDelayMs: number
  jitterRatio: number
  random: () => number
}

export interface MountManagerOptions {
  context: Context
  gateway: GatewayEndpoints
  /** Test seam; production uses DSH's own mcp-client peer dependency. */
  mcpClient?: McpClientPlugin
  now?: () => Date
  onChanged?: () => void
  /** Return false to suppress automatic startup reconnect (e.g., disabled or reauth required). */
  shouldRetry?: (id: string) => boolean
  /** Optional secret resolver so mount errors scrub active credentials before truncating or logging. */
  getSecrets?: (id: string) => Promise<ReadonlyArray<string | undefined>>
  retryPolicy?: MountRetryPolicyOptions
}

interface MountEntry {
  id: string
  connector: StoredConnector
  fiber?: MountFiber
  pendingFailure?: Promise<void>
  generation: number
  startErrorSeq: number
  mountedAt: string
  settled: boolean
  error?: string
  errorCode?: ConnectorErrorCode | null
  autoRetry: boolean
  retryAttempts: number
  retryTimer?: NodeJS.Timeout
  retryState: MountRetryState | null
}

export type ConnectorMountErrorCode = ConnectorErrorCode

export interface ConnectorMountSnapshot {
  id: string
  enabled: boolean
  status: ConnectorStatus
  phase: MountPhase | null
  generation: number | null
  mountedAt: string | null
  tools: string[]
  error: string | null
  errorCode: ConnectorErrorCode | null
  reconnect: MountRetryState | null
  toolLoading: ToolLoadingMode
  effectiveToolLoading: ToolLoadingMode
  onDemandSupported: boolean
}

/** Detect whether the runtime @deepseek-ai/dsh-mcp-client supports `toolLoading: 'on-demand'` (>=0.3.0 / 0.2.3+). */
export function supportsOnDemandToolLoading(mcpClient: unknown): boolean {
  if (mcpClient === null || typeof mcpClient !== 'object') return false
  const candidate = mcpClient as {
    Config?: unknown
    capabilities?: { toolLoading?: unknown }
  }
  if (typeof candidate.capabilities?.toolLoading === 'boolean') {
    return candidate.capabilities.toolLoading
  }
  if (typeof candidate.Config !== 'function') return false
  try {
    const parse = candidate.Config as (value: Record<string, unknown>) => Record<string, unknown>
    const defaults = parse({
      transport: 'streamable-http',
      serverName: 'capability-probe',
      url: 'https://127.0.0.1/mcp',
    })
    const explicit = parse({
      transport: 'streamable-http',
      serverName: 'capability-probe',
      url: 'https://127.0.0.1/mcp',
      toolLoading: 'on-demand',
    })
    return defaults?.toolLoading === 'eager' && explicit?.toolLoading === 'on-demand'
  } catch {
    return false
  }
}

/** Owns all mcp-client child fibers so later session-scoped switches only change this module. */
export class MountManager {
  readonly onDemandSupported: boolean
  private readonly context: Context
  private readonly gateway: GatewayEndpoints
  private readonly mcpClient: McpClientPlugin
  private readonly now: () => Date
  private readonly onChanged?: () => void
  private readonly shouldRetry: (id: string) => boolean
  private readonly getSecrets?: (id: string) => Promise<ReadonlyArray<string | undefined>>
  private readonly retryPolicy: ResolvedRetryPolicy
  private readonly mounts = new Map<string, MountEntry>()
  private queue: Promise<void> = Promise.resolve()
  private generation = 0
  private disposed = false

  constructor(options: MountManagerOptions) {
    this.context = options.context
    this.gateway = options.gateway
    this.mcpClient = options.mcpClient ?? defaultMcpClient
    this.onDemandSupported = supportsOnDemandToolLoading(this.mcpClient)
    this.now = options.now ?? (() => new Date())
    this.onChanged = options.onChanged
    this.shouldRetry = options.shouldRetry ?? (() => true)
    this.getSecrets = options.getSecrets
    this.retryPolicy = resolveRetryPolicy(options.retryPolicy)
  }

  mount(id: string, connector: StoredConnector): Promise<ConnectorMountSnapshot> {
    return this.serialize(async () => {
      if (this.disposed) throw new Error('MountManager is disposed')
      this.mountInternal(id, connector, { autoRetry: false, retryAttempts: 0 })
      return this.snapshot(id, connector)
    })
  }

  unmount(id: string): Promise<void> {
    return this.serialize(() => this.unmountInternal(id))
  }

  /** Cancel any pending automatic reconnect timer without touching an active fiber. */
  cancelRetry(id: string): void {
    const entry = this.mounts.get(id)
    if (!entry) return
    const hadTimer = entry.retryTimer !== undefined
    if (entry.retryTimer !== undefined) {
      clearTimeout(entry.retryTimer)
      entry.retryTimer = undefined
    }
    const hadState = entry.retryState !== null
    entry.retryState = null
    if (hadTimer || hadState) this.onChanged?.()
  }

  /** Dispose first, then mount the same serverName and wait until startup succeeds or fails. */
  remount(id: string, connector: StoredConnector): Promise<ConnectorMountSnapshot> {
    return this.serialize(async () => {
      if (this.disposed) return this.snapshot(id, connector)
      await this.unmountInternal(id)
      const entry = this.mountInternal(id, connector, { autoRetry: false, retryAttempts: 0 })
      await settle(entry.fiber)
      if (entry.pendingFailure) await entry.pendingFailure
      return this.snapshot(id, connector)
    })
  }

  /** Reconcile shared config changes without disturbing unchanged live connections. */
  reconcile(connectors: Readonly<Record<string, StoredConnector>>): Promise<void> {
    return this.serialize(async () => {
      if (this.disposed) return
      for (const id of [...this.mounts.keys()]) {
        if (!getStoredConnector(connectors, id)?.enabled) await this.unmountInternal(id)
      }
      for (const [id, connector] of Object.entries(connectors)) {
        if (!connector.enabled) continue
        const current = this.mounts.get(id)
        if (!current) this.mountInternal(id, connector, { autoRetry: true, retryAttempts: 0 })
        else if (!sameMountConfig(current.connector, connector)) {
          await this.unmountInternal(id)
          this.mountInternal(id, connector, { autoRetry: true, retryAttempts: 0 })
        }
      }
    })
  }

  list(
    connectors: Readonly<Record<string, StoredConnector>>,
    probes: Readonly<Record<string, ProbeStatusInput>> = {},
    reauthRequired: ReadonlySet<string> = new Set(),
  ): ConnectorMountSnapshot[] {
    return Object.entries(connectors).map(([id, connector]) => this.snapshot(
      id,
      connector,
      Object.hasOwn(probes, id) ? probes[id] : undefined,
      reauthRequired.has(id),
    ))
  }

  dispose(): Promise<void> {
    this.disposed = true
    for (const entry of this.mounts.values()) {
      if (entry.retryTimer !== undefined) {
        clearTimeout(entry.retryTimer)
        entry.retryTimer = undefined
      }
      entry.retryState = null
    }
    return this.serialize(async () => {
      for (const id of [...this.mounts.keys()]) await this.unmountInternal(id)
    })
  }

  private mountInternal(
    id: string,
    connector: StoredConnector,
    options: { autoRetry: boolean, retryAttempts: number },
  ): MountEntry {
    const existing = this.mounts.get(id)
    if (existing) throw new Error(`Connector ${id} is already mounted`)

    const entry: MountEntry = {
      id,
      connector: structuredClone(connector),
      generation: ++this.generation,
      startErrorSeq: this.gateway.errorSeq?.() ?? 0,
      mountedAt: this.now().toISOString(),
      settled: false,
      autoRetry: options.autoRetry,
      retryAttempts: options.retryAttempts,
      retryState: options.retryAttempts > 0
        ? {
            attempt: options.retryAttempts,
            maxAttempts: this.retryPolicy.maxAttempts,
            nextRetryAt: null,
            scheduled: false,
            exhausted: false,
          }
        : null,
    }
    this.mounts.set(id, entry)

    try {
      const endpoint = this.gateway.endpoint(id)
      const effectiveToolLoading = this.effectiveToolLoadingFor(connector)
      const fiber = this.context.plugin(this.mcpClient, {
        transport: 'streamable-http',
        serverName: id,
        url: endpoint.url,
        headers: endpoint.headers,
        failOnStartupError: true,
        ...(effectiveToolLoading === 'on-demand' ? { toolLoading: 'on-demand' as const } : {}),
      })
      entry.fiber = fiber
      fiber.then(
        () => {
          if (this.mounts.get(id) !== entry) return
          entry.settled = true
          entry.error = undefined
          entry.errorCode = undefined
          this.clearEntryRetry(entry)
          this.onChanged?.()
        },
        (error: unknown) => {
          if (this.mounts.get(id) !== entry) return
          const failure = this.handleMountFailure(entry, error, true)
          if (failure) entry.pendingFailure = failure
        },
      )
    } catch (error) {
      const failure = this.handleMountFailure(entry, error, false)
      if (failure) entry.pendingFailure = failure
    }
    return entry
  }

  private handleMountFailure(entry: MountEntry, error: unknown, notify: boolean): Promise<void> | undefined {
    const sensitiveKeys = entry.connector.auth.type === 'api-key' ? [entry.connector.auth.name] : []
    if (!this.getSecrets || entry.connector.auth.type === 'none') {
      this.applyMountFailure(entry, error, notify, [], sensitiveKeys)
      return undefined
    }
    return this.getSecrets(entry.id)
      .catch(() => [] as ReadonlyArray<string | undefined>)
      .then(activeSecrets => {
        if (this.mounts.get(entry.id) !== entry) return
        this.applyMountFailure(entry, error, notify, activeSecrets, sensitiveKeys)
      })
  }

  private applyMountFailure(
    entry: MountEntry,
    error: unknown,
    notify: boolean,
    activeSecrets: ReadonlyArray<string | undefined>,
    sensitiveKeys: ReadonlyArray<string | undefined>,
  ): void {
    entry.settled = true
    entry.error = safeErrorMessage(error, 300, activeSecrets, sensitiveKeys)
    let classified: { code: ConnectorErrorCode | null, retryable: boolean }
    if (isLocalServerNameConflict(entry.error)) {
      classified = { code: 'server-name-conflict', retryable: false }
    } else {
      const gwError = this.gateway.lastError?.(entry.id) ?? null
      const freshGatewayError = gwError !== null && (
        gwError.seq !== undefined
          ? gwError.seq > entry.startErrorSeq
          : Date.parse(gwError.updatedAt) >= Date.parse(entry.mountedAt)
      )
      if (freshGatewayError && gwError !== null) {
        // Trust the gateway's authoritative outcome (including non-retryable 4xx, TLS, and tool-policy 502)
        // instead of regex-parsing attacker-controlled upstream response bodies.
        classified = gwError.retryable !== undefined
          ? { code: gwError.code, retryable: gwError.retryable }
          : classifyConnectorError(gwError.summary, { existingCode: gwError.code })
        if (entry.error.includes('Version negotiation failed') && gwError.summary) {
          entry.error = gwError.summary
        }
      } else {
        classified = classifyConnectorError(entry.error)
      }
    }
    entry.errorCode = classified.code
    this.context.logger.warn('connector-hub: %s mount failed: %s', entry.id, entry.error)

    let retryStateChanged = false
    if (
      entry.autoRetry
      && classified.retryable
      && !this.disposed
      && this.mounts.get(entry.id) === entry
      && entry.connector.enabled
      && this.shouldRetry(entry.id)
    ) {
      if (entry.retryAttempts < this.retryPolicy.maxAttempts) {
        const nextAttempt = entry.retryAttempts + 1
        const delayMs = computeBackoffDelayMs(entry.retryAttempts, this.retryPolicy)
        const nextRetryAt = new Date(this.now().getTime() + delayMs).toISOString()
        entry.retryState = {
          attempt: nextAttempt,
          maxAttempts: this.retryPolicy.maxAttempts,
          nextRetryAt,
          scheduled: true,
          exhausted: false,
        }
        entry.retryTimer = setTimeout(() => {
          void this.runScheduledRetry(entry.id, entry.generation, nextAttempt)
        }, delayMs)
        entry.retryTimer.unref?.()
        retryStateChanged = true
        const logger = this.context.logger as { info?: (...args: unknown[]) => void }
        logger.info?.(
          'connector-hub: %s scheduling reconnect attempt %d/%d in %dms',
          entry.id,
          nextAttempt,
          this.retryPolicy.maxAttempts,
          delayMs,
        )
      } else if (this.retryPolicy.maxAttempts > 0) {
        entry.retryState = {
          attempt: entry.retryAttempts,
          maxAttempts: this.retryPolicy.maxAttempts,
          nextRetryAt: null,
          scheduled: false,
          exhausted: true,
        }
        retryStateChanged = true
      }
    } else {
      this.clearEntryRetry(entry)
    }

    if (notify || retryStateChanged) this.onChanged?.()
  }

  private runScheduledRetry(id: string, expectedGeneration: number, attemptNumber: number): Promise<void> {
    return this.serialize(async () => {
      if (this.disposed) return
      const current = this.mounts.get(id)
      if (!current || current.generation !== expectedGeneration) return
      current.retryTimer = undefined
      if (!current.connector.enabled || !this.shouldRetry(id)) {
        this.clearEntryRetry(current)
        this.onChanged?.()
        return
      }
      const connector = structuredClone(current.connector)
      await this.unmountInternal(id)
      if (this.disposed || !this.shouldRetry(id)) return
      this.mountInternal(id, connector, { autoRetry: true, retryAttempts: attemptNumber })
      this.onChanged?.()
    })
  }

  private clearEntryRetry(entry: MountEntry): void {
    if (entry.retryTimer !== undefined) {
      clearTimeout(entry.retryTimer)
      entry.retryTimer = undefined
    }
    entry.retryState = null
  }

  private async unmountInternal(id: string): Promise<void> {
    const entry = this.mounts.get(id)
    if (!entry) return
    this.clearEntryRetry(entry)
    this.mounts.delete(id)
    await entry.fiber?.dispose()
    this.onChanged?.()
  }

  private effectiveToolLoadingFor(connector: StoredConnector): ToolLoadingMode {
    return this.onDemandSupported && normalizeToolLoading(connector.toolLoading) === 'on-demand'
      ? 'on-demand'
      : 'eager'
  }

  private snapshot(
    id: string,
    connector: StoredConnector,
    probe?: ProbeStatusInput,
    requiresReauth = false,
  ): ConnectorMountSnapshot {
    const entry = this.mounts.get(id)
    const registeredTools = this.toolNames(id)
    const phase = entry ? phaseOf(entry.fiber) : null
    const toolLoading = normalizeToolLoading(connector.toolLoading)
    const effectiveToolLoading = this.effectiveToolLoadingFor(connector)
    const derived = deriveConnectorStatus({
      enabled: connector.enabled,
      mount: entry ? { phase: phase ?? 'unknown', settled: entry.settled, error: entry.error } : undefined,
      tools: entry ? registeredTools : [],
      probe,
      requiresReauth,
    })
    const errorCode = !connector.enabled
      ? null
      : requiresReauth
        ? 'oauth-reauth-required'
        : derived.status === 'failed'
          ? (entry && entry.errorCode !== undefined
            ? entry.errorCode
            : classifyConnectorError(derived.error).code)
          : null
    return {
      id,
      enabled: connector.enabled,
      status: derived.status,
      phase,
      generation: entry?.generation ?? null,
      mountedAt: entry?.mountedAt ?? null,
      tools: registeredTools ?? [],
      error: derived.error,
      errorCode,
      reconnect: connector.enabled && !requiresReauth && entry?.retryState
        ? { ...entry.retryState }
        : null,
      toolLoading,
      effectiveToolLoading,
      onDemandSupported: this.onDemandSupported,
    }
  }

  private toolNames(id: string): string[] | null {
    const registry = this.context.get('tools') as ToolRegistry | undefined
    const registered = tryListRegisteredToolNames(registry)
    if (registered === null) return null
    const prefix = `mcp__${id}__`
    return registered
      .filter(name => name.startsWith(prefix))
      .sort()
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation)
    this.queue = result.then(() => undefined, () => undefined)
    return result
  }
}

export function phaseOf(fiber: Fiber | undefined): MountPhase {
  if (!fiber) return 'failed'
  return (['pending', 'loading', 'active', 'failed', 'disposed', 'unloading'] as const)[fiber.state] ?? 'unknown'
}

function sameMountConfig(left: StoredConnector, right: StoredConnector): boolean {
  return JSON.stringify({
    remote: left.remote,
    auth: left.auth,
    toolPolicy: normalizeToolPolicy(left.toolPolicy) ?? null,
    toolLoading: normalizeToolLoading(left.toolLoading),
  }) === JSON.stringify({
    remote: right.remote,
    auth: right.auth,
    toolPolicy: normalizeToolPolicy(right.toolPolicy) ?? null,
    toolLoading: normalizeToolLoading(right.toolLoading),
  })
}

function resolveRetryPolicy(options: MountRetryPolicyOptions = {}): ResolvedRetryPolicy {
  const maxAttempts = options.maxAttempts ?? DEFAULT_RECONNECT_MAX_ATTEMPTS
  const baseDelayMs = options.baseDelayMs ?? DEFAULT_RECONNECT_BASE_DELAY_MS
  const maxDelayMs = options.maxDelayMs ?? DEFAULT_RECONNECT_MAX_DELAY_MS
  const jitterRatio = options.jitterRatio ?? DEFAULT_RECONNECT_JITTER_RATIO
  const random = options.random ?? Math.random
  if (!Number.isInteger(maxAttempts) || maxAttempts < 0) {
    throw new RangeError('retryPolicy.maxAttempts must be a non-negative integer')
  }
  if (!Number.isFinite(baseDelayMs) || baseDelayMs <= 0) {
    throw new RangeError('retryPolicy.baseDelayMs must be a positive finite number')
  }
  if (!Number.isFinite(maxDelayMs) || maxDelayMs < baseDelayMs) {
    throw new RangeError('retryPolicy.maxDelayMs must be a finite number >= baseDelayMs')
  }
  if (!Number.isFinite(jitterRatio) || jitterRatio < 0 || jitterRatio > 0.5) {
    throw new RangeError('retryPolicy.jitterRatio must be between 0 and 0.5')
  }
  return { maxAttempts, baseDelayMs, maxDelayMs, jitterRatio, random }
}

function computeBackoffDelayMs(previousAttempts: number, policy: ResolvedRetryPolicy): number {
  const raw = Math.min(policy.maxDelayMs, policy.baseDelayMs * (2 ** previousAttempts))
  const sample = policy.random()
  const clamped = Number.isFinite(sample) ? Math.max(0, Math.min(1, sample)) : 0.5
  const factor = 1 + (clamped * 2 - 1) * policy.jitterRatio
  return Math.max(1, Math.min(policy.maxDelayMs, Math.round(raw * factor)))
}

async function settle(fiber: MountFiber | undefined): Promise<void> {
  if (!fiber) return
  await fiber.then(() => undefined, () => undefined)
}
