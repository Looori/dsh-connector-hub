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
  deriveConnectorStatus,
  type ConnectorStatus,
  type MountPhase,
  type ProbeStatusInput,
} from '../shared/status'
import { safeErrorMessage } from './redact'
import { tryListRegisteredToolNames, type ToolRuntimeCompat } from './tools-compat'

type MountFiber = Fiber & PromiseLike<Fiber>
type McpClientPlugin = typeof defaultMcpClient

interface GatewayEndpoints {
  endpoint(id: string): { url: string, headers: Record<string, string> }
}

type ToolRegistry = Pick<ToolRuntimeCompat, 'schemas' | 'getAll'>

export interface MountManagerOptions {
  context: Context
  gateway: GatewayEndpoints
  /** Test seam; production uses DSH's own mcp-client peer dependency. */
  mcpClient?: McpClientPlugin
  now?: () => Date
  onChanged?: () => void
}

interface MountEntry {
  id: string
  connector: StoredConnector
  fiber?: MountFiber
  generation: number
  mountedAt: string
  settled: boolean
  error?: string
  errorCode?: ConnectorMountErrorCode
}

export type ConnectorMountErrorCode = 'server-name-conflict'

export interface ConnectorMountSnapshot {
  id: string
  enabled: boolean
  status: ConnectorStatus
  phase: MountPhase | null
  generation: number | null
  mountedAt: string | null
  tools: string[]
  error: string | null
  errorCode: ConnectorMountErrorCode | null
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
  private readonly mounts = new Map<string, MountEntry>()
  private queue: Promise<void> = Promise.resolve()
  private generation = 0

  constructor(options: MountManagerOptions) {
    this.context = options.context
    this.gateway = options.gateway
    this.mcpClient = options.mcpClient ?? defaultMcpClient
    this.onDemandSupported = supportsOnDemandToolLoading(this.mcpClient)
    this.now = options.now ?? (() => new Date())
    this.onChanged = options.onChanged
  }

  mount(id: string, connector: StoredConnector): Promise<ConnectorMountSnapshot> {
    return this.serialize(async () => {
      this.mountInternal(id, connector)
      return this.snapshot(id, connector)
    })
  }

  unmount(id: string): Promise<void> {
    return this.serialize(() => this.unmountInternal(id))
  }

  /** Dispose first, then mount the same serverName and wait until startup succeeds or fails. */
  remount(id: string, connector: StoredConnector): Promise<ConnectorMountSnapshot> {
    return this.serialize(async () => {
      await this.unmountInternal(id)
      const entry = this.mountInternal(id, connector)
      await settle(entry.fiber)
      return this.snapshot(id, connector)
    })
  }

  /** Reconcile shared config changes without disturbing unchanged live connections. */
  reconcile(connectors: Readonly<Record<string, StoredConnector>>): Promise<void> {
    return this.serialize(async () => {
      for (const id of [...this.mounts.keys()]) {
        if (!getStoredConnector(connectors, id)?.enabled) await this.unmountInternal(id)
      }
      for (const [id, connector] of Object.entries(connectors)) {
        if (!connector.enabled) continue
        const current = this.mounts.get(id)
        if (!current) this.mountInternal(id, connector)
        else if (!sameMountConfig(current.connector, connector)) {
          await this.unmountInternal(id)
          this.mountInternal(id, connector)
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
    return this.serialize(async () => {
      for (const id of [...this.mounts.keys()]) await this.unmountInternal(id)
    })
  }

  private mountInternal(id: string, connector: StoredConnector): MountEntry {
    const existing = this.mounts.get(id)
    if (existing) throw new Error(`Connector ${id} is already mounted`)

    const entry: MountEntry = {
      id,
      connector: structuredClone(connector),
      generation: ++this.generation,
      mountedAt: this.now().toISOString(),
      settled: false,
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
          entry.settled = true
          this.onChanged?.()
        },
        (error: unknown) => {
          entry.settled = true
          entry.error = safeErrorMessage(error)
          entry.errorCode = mountErrorCode(entry.error)
          this.context.logger.warn('connector-hub: %s mount failed: %s', id, entry.error)
          this.onChanged?.()
        },
      )
    } catch (error) {
      entry.settled = true
      entry.error = safeErrorMessage(error)
      entry.errorCode = mountErrorCode(entry.error)
      this.context.logger.warn('connector-hub: %s mount failed: %s', id, entry.error)
    }
    return entry
  }

  private async unmountInternal(id: string): Promise<void> {
    const entry = this.mounts.get(id)
    if (!entry) return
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
    return {
      id,
      enabled: connector.enabled,
      status: derived.status,
      phase,
      generation: entry?.generation ?? null,
      mountedAt: entry?.mountedAt ?? null,
      tools: registeredTools ?? [],
      error: derived.error,
      errorCode: entry?.errorCode ?? null,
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

function mountErrorCode(message: string): ConnectorMountErrorCode | undefined {
  return /serverName "[^"]+" is already in use/.test(message) ? 'server-name-conflict' : undefined
}

async function settle(fiber: MountFiber | undefined): Promise<void> {
  if (!fiber) return
  await fiber.then(() => undefined, () => undefined)
}
