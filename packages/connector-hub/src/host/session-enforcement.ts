import { mkdirSync, watch, type FSWatcher } from 'node:fs'
import { dirname, basename } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { CONNECTOR_ID_PATTERN } from '../shared/config'
import {
  extractConnectorIdFromToolName,
  getSessionPolicy,
  isValidSessionId,
  MCP_RESOURCE_TOOL_NAMES,
  type SessionPolicyConfig,
} from '../shared/session-policy'
import { safeErrorMessage } from './redact'
import type { SessionPolicyStore } from './session-store'
import {
  supportsArbitraryDeny,
  tryListRegisteredToolNames,
  type ToolRuntimeCompat,
} from './tools-compat'

interface SessionHeaderLike {
  parentSession?: string
  origin?: string
}

export interface SessionAgentLike {
  readonly id: string
  readonly session?: {
    readonly header?: SessionHeaderLike
  }
  readonly ctx: {
    readonly tools?: ToolRuntimeCompat
  }
}

interface AgentRegistryLike {
  list?(): SessionAgentLike[]
  get?(id: string): SessionAgentLike | undefined
}

interface SessionStoreLike {
  get?(id: string): { header?: SessionHeaderLike } | undefined
}

interface SessionPersistenceLike {
  stat?(id: string): Promise<{ header?: SessionHeaderLike } | undefined>
}

interface TrackedAgent {
  agent: SessionAgentLike
  disposeGuard?: () => void
  disposeRestrict?: () => void
  appliedDenyKey: string
}

export interface EffectiveSessionPolicy {
  disabled: string[]
  inheritedFrom: string | null
  explicit: boolean
}

export interface SessionConnectorEnforcerOptions {
  knownToolNames?: () => readonly string[]
  pollIntervalMs?: number
}

const MAX_LINEAGE_DEPTH = 32
const DEFAULT_POLL_INTERVAL_MS = 2_000
const WATCH_DEBOUNCE_MS = 15
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/

/** Enforces per-session connector toggles via agent.ctx.tools.restrict() and fail-closed tools.guard(). */
export class SessionConnectorEnforcer {
  private readonly context: Context
  private readonly sessionStore: SessionPolicyStore
  private readonly knownToolNames?: () => readonly string[]
  private readonly pollIntervalMs: number
  private readonly tracked = new Map<string, TrackedAgent>()
  private readonly lineage = new Map<string, SessionHeaderLike>()
  private readonly disposers: Array<() => void> = []
  private agentsRegistry: AgentRegistryLike | undefined
  private watcher: FSWatcher | undefined
  private watchDebounce: ReturnType<typeof setTimeout> | undefined
  private pollTimer: ReturnType<typeof setInterval> | undefined
  private reconcilePromise: Promise<void> | undefined
  private reconcileQueued = false
  private inSelfMutation = false
  private disposed = false

  constructor(
    context: Context,
    sessionStore: SessionPolicyStore,
    options: SessionConnectorEnforcerOptions = {},
  ) {
    this.context = context
    this.sessionStore = sessionStore
    this.knownToolNames = options.knownToolNames
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
  }

  install(): void {
    this.disposed = false
    const offCreated = this.context.on('agent/created' as never, (async (payload: {
      agent?: SessionAgentLike
      source?: string
    }) => {
      if (!payload?.agent) return
      await this.onAgentCreated(payload.agent, payload.source)
    }) as never)

    const offDisposed = this.context.on('agent/disposed' as never, ((payload: {
      agent?: SessionAgentLike
    }) => {
      if (payload?.agent) this.onAgentDisposed(payload.agent)
    }) as never)

    const offToolsChange = this.context.on('tools/change' as never, (() => {
      if (this.inSelfMutation) return
      this.syncAll()
    }) as never)

    const offAgentsInject = this.context.inject(['agents' as never], ((scope: Context) => {
      const registry = scope.get('agents' as never) as AgentRegistryLike | undefined
      this.agentsRegistry = registry
      for (const agent of registry?.list?.() ?? []) {
        this.trackAgent(agent)
        void this.ensureLineageLoaded(agent.id).then(() => {
          if (!this.disposed) this.syncAgent(agent.id)
        }).catch(() => {})
      }
      this.syncAll()
      return () => {
        if (this.agentsRegistry === registry) this.agentsRegistry = undefined
      }
    }) as never)

    const offToolsInject = this.context.inject(['tools' as never], (() => {
      this.syncAll()
    }) as never)

    this.installWatcher()
    if (this.pollIntervalMs > 0) {
      this.pollTimer = setInterval(() => {
        void this.reconcileDiskPolicies()
      }, this.pollIntervalMs)
      this.pollTimer.unref?.()
    }

    this.disposers.push(
      () => { (offCreated as unknown as () => void)?.() },
      () => { (offDisposed as unknown as () => void)?.() },
      () => { (offToolsChange as unknown as () => void)?.() },
      () => { void offAgentsInject.dispose() },
      () => { void offToolsInject.dispose() },
    )
  }

  async onAgentCreated(agent: SessionAgentLike, source?: string): Promise<void> {
    if (!isValidSessionId(agent.id)) return
    this.recordLineage(agent.id, agent.session?.header)

    await this.sessionStore.reloadIfChanged().catch(error => {
      this.context.logger?.warn('connector-hub: failed to reload session policies: %s', safeErrorMessage(error))
    })

    await this.ensureLineageLoaded(agent.id).catch(error => {
      this.context.logger?.warn('connector-hub: failed to load session lineage for %s: %s', agent.id, safeErrorMessage(error))
    })

    const header = agent.session?.header
    if (source === 'startup' && header?.origin !== 'subagent' && header?.parentSession) {
      const parentPolicy = this.effectivePolicy(header.parentSession)
      if (parentPolicy.disabled.length > 0) {
        await this.sessionStore.seedSessionIfAbsent(agent.id, parentPolicy.disabled).catch(error => {
          this.context.logger?.warn('connector-hub: failed to seed forked session policy: %s', safeErrorMessage(error))
        })
      }
    }

    this.trackAgent(agent)
    try {
      this.syncAgent(agent.id)
    } catch (error) {
      this.context.logger?.warn('connector-hub: failed to sync session tools for %s: %s', agent.id, safeErrorMessage(error))
    }
  }

  onAgentDisposed(agent: SessionAgentLike): void {
    const entry = this.tracked.get(agent.id)
    if (!entry || entry.agent !== agent) return
    this.disposeEntry(entry)
    this.tracked.delete(agent.id)
  }

  async ensureLineageLoaded(sessionId: string): Promise<void> {
    if (!isValidSessionId(sessionId)) return
    const persistence = this.sessionPersistence()
    const visited = new Set<string>([sessionId])
    let currentId = sessionId
    for (let depth = 0; depth < MAX_LINEAGE_DEPTH; depth += 1) {
      let header = this.headerFor(currentId)
      if (!header && persistence?.stat) {
        try {
          const snapshot = await persistence.stat(currentId)
          if (snapshot?.header) {
            this.recordLineage(currentId, snapshot.header)
            header = snapshot.header
          }
        } catch {
          // Cold lookup failed; stop climbing conservatively without breaking callers.
          break
        }
      }
      if (header?.origin !== 'subagent' || !header.parentSession || !isValidSessionId(header.parentSession)) {
        break
      }
      if (visited.has(header.parentSession)) break
      visited.add(header.parentSession)
      currentId = header.parentSession
    }
  }

  reconcileDiskPolicies(): Promise<void> {
    if (this.disposed) return Promise.resolve()
    if (this.reconcilePromise) {
      this.reconcileQueued = true
      return this.reconcilePromise
    }
    this.reconcilePromise = (async () => {
      try {
        do {
          this.reconcileQueued = false
          const reloaded = await this.sessionStore.reloadIfChanged().catch(() => null)
          if (this.disposed) break
          if (!this.watcher) this.installWatcher()
          if (reloaded?.changed) {
            await Promise.all([...this.tracked.keys()].map(id => this.ensureLineageLoaded(id).catch(() => {})))
            if (!this.disposed) this.syncAll()
          }
        } while (this.reconcileQueued && !this.disposed)
      } finally {
        this.reconcilePromise = undefined
      }
    })()
    return this.reconcilePromise
  }

  syncAll(): void {
    for (const id of [...this.tracked.keys()]) {
      this.syncAgent(id)
    }
  }

  effectivePolicy(sessionId: string): EffectiveSessionPolicy {
    if (!isValidSessionId(sessionId)) {
      return { disabled: [], inheritedFrom: null, explicit: false }
    }
    const config = this.sessionStore.snapshot()
    if (!config) return { disabled: [], inheritedFrom: null, explicit: false }
    return resolveEffectivePolicy(config, sessionId, id => this.headerFor(id))
  }

  liveSessionTools(sessionId: string): string[] | null {
    if (!isValidSessionId(sessionId)) return null
    const agent = this.tracked.get(sessionId)?.agent ?? this.agentsRegistry?.get?.(sessionId)
    if (!agent) return null
    const rootTools = this.rootTools()
    if (rootTools) {
      const names = tryListRegisteredToolNames(rootTools, agent)
      return names ? names.filter(name => name.startsWith('mcp__')).sort() : null
    }
    const agentTools = safeAgentTools(agent)
    const names = tryListRegisteredToolNames(agentTools, agent)
    return names ? names.filter(name => name.startsWith('mcp__')).sort() : null
  }

  protectedSessionIds(): string[] {
    const protectedIds = new Set<string>()
    for (const id of this.tracked.keys()) {
      let current: string | undefined = id
      for (let depth = 0; depth <= MAX_LINEAGE_DEPTH && current && !protectedIds.has(current); depth += 1) {
        protectedIds.add(current)
        const parent: string | undefined = this.headerFor(current)?.parentSession
        current = parent && isValidSessionId(parent) ? parent : undefined
      }
    }
    return [...protectedIds]
  }

  hasSubagentParent(sessionId: string): boolean {
    if (!isValidSessionId(sessionId)) return false
    const header = this.headerFor(sessionId)
    return header?.origin === 'subagent' && typeof header.parentSession === 'string' && isValidSessionId(header.parentSession)
  }

  dispose(): void {
    this.disposed = true
    if (this.watchDebounce) {
      clearTimeout(this.watchDebounce)
      this.watchDebounce = undefined
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer)
      this.pollTimer = undefined
    }
    if (this.watcher) {
      try { this.watcher.close() } catch { /* ignore watcher close errors */ }
      this.watcher = undefined
    }
    for (const dispose of this.disposers.splice(0)) dispose()
    for (const entry of this.tracked.values()) this.disposeEntry(entry)
    this.tracked.clear()
  }

  private installWatcher(): void {
    if (this.disposed || this.watcher) return
    const directory = dirname(this.sessionStore.filePath)
    const targetFile = basename(this.sessionStore.filePath)
    try {
      mkdirSync(directory, { recursive: true })
      const watcher = watch(directory, (_eventType, filename) => {
        if (this.disposed) return
        if (filename !== null && String(filename) !== targetFile) return
        if (this.watchDebounce) clearTimeout(this.watchDebounce)
        this.watchDebounce = setTimeout(() => {
          this.watchDebounce = undefined
          void this.reconcileDiskPolicies()
        }, WATCH_DEBOUNCE_MS)
        this.watchDebounce.unref?.()
      })
      watcher.unref?.()
      watcher.on('error', () => {
        try { watcher.close() } catch { /* ignore watcher close errors */ }
        if (this.watcher === watcher) this.watcher = undefined
      })
      this.watcher = watcher
    } catch {
      // Directory creation/watching may fail on restricted test paths; polling and sync guard remain active.
    }
  }

  private trackAgent(agent: SessionAgentLike): void {
    if (!isValidSessionId(agent.id)) return
    this.recordLineage(agent.id, agent.session?.header)
    const existing = this.tracked.get(agent.id)
    if (existing?.agent === agent) return
    if (existing) this.disposeEntry(existing)

    const entry: TrackedAgent = {
      agent,
      appliedDenyKey: '',
    }
    const agentTools = safeAgentTools(agent)
    if (agentTools?.guard) {
      try {
        entry.disposeGuard = agentTools.guard(exec => {
          const connectorId = extractConnectorIdFromToolName(exec.name)
          if (connectorId) {
            const { changed } = this.sessionStore.reloadIfChangedSyncBestEffort()
            if (changed && !this.disposed) {
              queueMicrotask(() => {
                if (!this.disposed) this.syncAll()
              })
            }
            const { disabled } = this.effectivePolicy(agent.id)
            if (disabled.includes(connectorId)) {
              return `Connector "${connectorId}" is disabled for this session`
            }
            return undefined
          }
          if (MCP_RESOURCE_TOOL_NAMES.has(exec.name)) {
            const { changed } = this.sessionStore.reloadIfChangedSyncBestEffort()
            if (changed && !this.disposed) {
              queueMicrotask(() => {
                if (!this.disposed) this.syncAll()
              })
            }
            const { disabled } = this.effectivePolicy(agent.id)
            if (disabled.length === 0) return undefined
            const args = exec.arguments
            if (args === null || typeof args !== 'object' || Array.isArray(args) || !Object.hasOwn(args, 'server')) {
              return 'MCP resource request blocked: invalid server argument while session connectors are restricted'
            }
            const server = (args as Record<string, unknown>).server
            if (typeof server !== 'string' || server.length === 0 || server !== server.trim() || CONTROL_CHAR_PATTERN.test(server)) {
              return 'MCP resource request blocked: invalid server argument while session connectors are restricted'
            }
            if (disabled.includes(server)) {
              return `Connector "${server}" is disabled for this session`
            }
          }
          return undefined
        })
      } catch (error) {
        this.context.logger?.warn('connector-hub: failed to install session tool guard for %s: %s', agent.id, safeErrorMessage(error))
      }
    }
    this.tracked.set(agent.id, entry)
  }

  private syncAgent(sessionId: string): void {
    const entry = this.tracked.get(sessionId)
    if (!entry) return
    const agentTools = safeAgentTools(entry.agent)
    if (!agentTools) return

    const { disabled } = this.effectivePolicy(sessionId)
    const disabledSet = new Set(disabled.filter(id => CONNECTOR_ID_PATTERN.test(id)))
    const rootTools = this.rootTools()
    const runtimeForNames = rootTools ?? agentTools
    const registeredNames = tryListRegisteredToolNames(runtimeForNames)
      ?? tryListRegisteredToolNames(runtimeForNames, entry.agent)
      ?? []
    const canArbitraryDeny = supportsArbitraryDeny(runtimeForNames) || supportsArbitraryDeny(agentTools)
    const candidateNames = canArbitraryDeny && this.knownToolNames
      ? [...new Set([...registeredNames, ...this.knownToolNames()])]
      : registeredNames

    const desiredDeny = disabledSet.size === 0
      ? []
      : candidateNames
        .filter(name => {
          const connectorId = extractConnectorIdFromToolName(name)
          return connectorId !== null && disabledSet.has(connectorId)
        })
        .sort()

    const desiredKey = desiredDeny.join('\0')
    if (desiredKey === entry.appliedDenyKey) return

    this.inSelfMutation = true
    try {
      if (desiredDeny.length === 0) {
        const prevDispose = entry.disposeRestrict
        entry.disposeRestrict = undefined
        entry.appliedDenyKey = ''
        prevDispose?.()
        return
      }

      const nextDispose = agentTools.restrict({ deny: desiredDeny })
      const prevDispose = entry.disposeRestrict
      entry.disposeRestrict = nextDispose
      entry.appliedDenyKey = desiredKey
      prevDispose?.()
    } catch (error) {
      // Preserve any existing restrict() handle on failure so active restrictions never drop silently.
      this.context.logger?.warn('connector-hub: failed to restrict session tools for %s: %s', sessionId, safeErrorMessage(error))
    } finally {
      this.inSelfMutation = false
    }
  }

  private disposeEntry(entry: TrackedAgent): void {
    this.inSelfMutation = true
    try {
      entry.disposeRestrict?.()
      entry.disposeGuard?.()
    } catch {
      // Agent scope may already be unwinding during teardown.
    } finally {
      entry.disposeRestrict = undefined
      entry.disposeGuard = undefined
      entry.appliedDenyKey = ''
      this.inSelfMutation = false
    }
  }

  private recordLineage(sessionId: string, header: SessionHeaderLike | undefined): void {
    if (!header) return
    if (this.lineage.size >= 4096 && !this.lineage.has(sessionId)) {
      const oldest = this.lineage.keys().next().value
      if (oldest !== undefined) this.lineage.delete(oldest)
    }
    this.lineage.set(sessionId, {
      ...(header.parentSession === undefined ? {} : { parentSession: header.parentSession }),
      ...(header.origin === undefined ? {} : { origin: header.origin }),
    })
  }

  private headerFor(sessionId: string): SessionHeaderLike | undefined {
    const trackedHeader = this.tracked.get(sessionId)?.agent.session?.header
    if (trackedHeader) return trackedHeader
    const sessions = this.context.get('sessions' as never) as SessionStoreLike | undefined
    const sessionHeader = sessions?.get?.(sessionId)?.header
    if (sessionHeader) return sessionHeader
    return this.lineage.get(sessionId)
  }

  private sessionPersistence(): SessionPersistenceLike | undefined {
    return this.context.get('sessionPersistence' as never) as SessionPersistenceLike | undefined
  }

  private rootTools(): ToolRuntimeCompat | undefined {
    return this.context.get('tools' as never) as ToolRuntimeCompat | undefined
  }
}

export function resolveEffectivePolicy(
  config: SessionPolicyConfig,
  sessionId: string,
  getHeader: (id: string) => SessionHeaderLike | undefined,
): EffectiveSessionPolicy {
  const own = getSessionPolicy(config.sessions, sessionId)
  if (own) {
    return { disabled: [...own.disabledConnectors], inheritedFrom: null, explicit: true }
  }
  const visited = new Set<string>([sessionId])
  let currentId = sessionId
  for (let depth = 0; depth < MAX_LINEAGE_DEPTH; depth++) {
    const header = getHeader(currentId)
    if (header?.origin !== 'subagent' || !header.parentSession || !isValidSessionId(header.parentSession)) {
      break
    }
    const parentId = header.parentSession
    if (visited.has(parentId)) break
    visited.add(parentId)
    const parentEntry = getSessionPolicy(config.sessions, parentId)
    if (parentEntry) {
      return { disabled: [...parentEntry.disabledConnectors], inheritedFrom: parentId, explicit: false }
    }
    currentId = parentId
  }
  return { disabled: [], inheritedFrom: null, explicit: false }
}

function safeAgentTools(agent: SessionAgentLike): ToolRuntimeCompat | undefined {
  try {
    return agent.ctx?.tools
  } catch {
    return undefined
  }
}
