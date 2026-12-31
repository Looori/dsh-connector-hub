import { writeFileSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Context } from '../packages/connector-hub/node_modules/@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import { SessionConnectorEnforcer, type SessionAgentLike } from '../packages/connector-hub/src/host/session-enforcement'
import { SessionPolicyStore } from '../packages/connector-hub/src/host/session-store'

const pkgRequire = createRequire(new URL('../packages/connector-hub/package.json', import.meta.url))
const dshRequire = createRequire(pkgRequire.resolve('@deepseek-ai/dsh/package.json'))
const toolsRequire = createRequire(dshRequire.resolve('@deepseek-ai/dsh-tools/package.json'))

const { Context: CordisContext } = await import(pathToFileURL(pkgRequire.resolve('@deepseek-ai/cordis')).href)
const { createScope } = await import(pathToFileURL(toolsRequire.resolve('@deepseek-ai/dsh-scope')).href)
const toolsModule = await import(pathToFileURL(dshRequire.resolve('@deepseek-ai/dsh-tools')).href)
const ToolRuntime = toolsModule.default
const { defineContentToolFixture } = toolsModule

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function createRealToolHarness() {
  const home = await mkdtemp(join(tmpdir(), 'connector-session-enforce-'))
  cleanups.push(() => rm(home, { recursive: true, force: true }))

  const root = new CordisContext() as Context
  root.provide('systemPrompt' as never)
  root.set('systemPrompt' as never, {
    tools: () => () => {},
    section: () => () => {},
    getSectionOrder: () => 10,
  } as never)
  await root.plugin(ToolRuntime as never)

  let pluginCtx!: Context
  await root.plugin({
    name: 'test-connector-hub',
    apply(ctx: Context) { pluginCtx = ctx },
  })

  let loopCtx!: Context
  await root.plugin({
    name: 'fake-agent-loop',
    inject: ['tools'],
    apply(ctx: Context) { loopCtx = ctx },
  } as never)

  const rootTools = pluginCtx.get('tools' as never) as {
    register(def: unknown): () => void
    schemas(scope?: unknown): ReadonlyArray<{ name: string }>
    execute(input: unknown): Promise<{ isError?: boolean }>
  }
  const sessionStore = new SessionPolicyStore(home, () => new Date('2026-12-12T02:00:00.000Z'))
  await sessionStore.read()
  const enforcer = new SessionConnectorEnforcer(pluginCtx, sessionStore)
  enforcer.install()

  cleanups.push(async () => {
    enforcer.dispose()
    await root.stop?.()
  })

  function registerMcpTool(connectorId: string, toolName: string) {
    return rootTools.register(defineContentToolFixture({
      name: `mcp__${connectorId}__${toolName}`,
      description: `${connectorId}:${toolName}`,
      parameters: {},
      execute: async () => [{ type: 'text', text: `${connectorId}:${toolName}:ok` }],
    }))
  }

  async function spawnAgent(
    id: string,
    options: { parentSession?: string, origin?: string, source?: string, parentAgent?: object } = {},
  ) {
    const agent = {
      id,
      session: {
        header: {
          ...(options.parentSession === undefined ? {} : { parentSession: options.parentSession }),
          ...(options.origin === undefined ? {} : { origin: options.origin }),
        },
      },
      ctx: undefined as unknown as Context,
    }
    const scope = createScope(loopCtx, agent, options.parentAgent ? { parent: options.parentAgent } : undefined)
    agent.ctx = scope.ctx
    await enforcer.onAgentCreated(agent as unknown as SessionAgentLike, options.source ?? 'startup')
    return {
      agent: agent as unknown as SessionAgentLike,
      dispose: async () => {
        enforcer.onAgentDisposed(agent as unknown as SessionAgentLike)
        await scope.dispose()
      },
    }
  }

  return { root, pluginCtx, rootTools, sessionStore, enforcer, registerMcpTool, spawnAgent }
}

describe('SessionConnectorEnforcer with real DSH ToolRuntime (0.2.1-rc.5)', () => {
  it('hides disabled connector tools in schemas and blocks execution via tools.guard only for that session', async () => {
    const h = await createRealToolHarness()
    h.registerMcpTool('alpha', 'ping')
    h.registerMcpTool('beta', 'search')

    const s1 = await h.spawnAgent('sess-1')
    const s2 = await h.spawnAgent('sess-2')

    expect(h.enforcer.liveSessionTools('sess-1')).toEqual(['mcp__alpha__ping', 'mcp__beta__search'])
    expect(h.enforcer.liveSessionTools('sess-2')).toEqual(['mcp__alpha__ping', 'mcp__beta__search'])

    await h.sessionStore.setConnectorEnabled('sess-1', 'alpha', false)
    h.enforcer.syncAll()

    expect(h.enforcer.liveSessionTools('sess-1')).toEqual(['mcp__beta__search'])
    expect(h.enforcer.liveSessionTools('sess-2')).toEqual(['mcp__alpha__ping', 'mcp__beta__search'])

    const blockedResult = await h.rootTools.execute({
      callId: 'c1' as never,
      name: 'mcp__alpha__ping',
      arguments: {},
      agent: s1.agent as never,
      signal: new AbortController().signal,
    })
    expect(blockedResult.isError).toBe(true)
    expect(JSON.stringify(blockedResult)).toContain('disabled for this session')

    const allowedResult = await h.rootTools.execute({
      callId: 'c2' as never,
      name: 'mcp__alpha__ping',
      arguments: {},
      agent: s2.agent as never,
      signal: new AbortController().signal,
    })
    expect(allowedResult.isError).toBe(false)
    expect(JSON.stringify(allowedResult)).toContain('alpha:ping:ok')

    // Re-enabling restores visibility and execution
    await h.sessionStore.setConnectorEnabled('sess-1', 'alpha', true)
    h.enforcer.syncAll()
    expect(h.enforcer.liveSessionTools('sess-1')).toEqual(['mcp__alpha__ping', 'mcp__beta__search'])
    const restoredResult = await h.rootTools.execute({
      callId: 'c3' as never,
      name: 'mcp__alpha__ping',
      arguments: {},
      agent: s1.agent as never,
      signal: new AbortController().signal,
    })
    expect(restoredResult.isError).toBe(false)
  })

  it('handles unknown/unmounted connectors safely under 0.2.1-rc.5 and auto-restricts on late tool registration', async () => {
    const h = await createRealToolHarness()
    h.registerMcpTool('beta', 'search')
    await h.sessionStore.setConnectorEnabled('sess-1', 'gamma', false)

    // gamma has zero registered tools yet; must NOT throw in 0.2.1-rc.5 tools.restrict()
    const s1 = await h.spawnAgent('sess-1')
    expect(h.enforcer.liveSessionTools('sess-1')).toEqual(['mcp__beta__search'])

    // Later mount registers gamma's tool -> tools/change triggers automatic restriction without recursion
    const disposeGamma = h.registerMcpTool('gamma', 'create')
    expect(h.rootTools.schemas().map(s => s.name)).toContain('mcp__gamma__create')
    expect(h.enforcer.liveSessionTools('sess-1')).toEqual(['mcp__beta__search'])

    const blockedLate = await h.rootTools.execute({
      callId: 'c4' as never,
      name: 'mcp__gamma__create',
      arguments: {},
      agent: s1.agent as never,
      signal: new AbortController().signal,
    })
    expect(blockedLate.isError).toBe(true)

    disposeGamma()
    expect(h.enforcer.liveSessionTools('sess-1')).toEqual(['mcp__beta__search'])
  })

  it('inherits parent restrictions for subagent children and seeds forked sessions only on startup', async () => {
    const h = await createRealToolHarness()
    h.registerMcpTool('alpha', 'ping')
    h.registerMcpTool('beta', 'search')

    await h.sessionStore.setConnectorEnabled('root-sess', 'alpha', false)
    await h.spawnAgent('root-sess')

    // Subagent without Cordis parent scope (simulates resumed subagent after Host restart) still inherits root-sess
    const sub = await h.spawnAgent('sub-1', { parentSession: 'root-sess', origin: 'subagent' })
    expect(h.enforcer.effectivePolicy('sub-1')).toEqual({
      disabled: ['alpha'],
      inheritedFrom: 'root-sess',
      explicit: false,
    })
    expect(h.enforcer.liveSessionTools('sub-1')).toEqual(['mcp__beta__search'])
    const subBlocked = await h.rootTools.execute({
      callId: 'c5' as never,
      name: 'mcp__alpha__ping',
      arguments: {},
      agent: sub.agent as never,
      signal: new AbortController().signal,
    })
    expect(subBlocked.isError).toBe(true)

    // Explicit subagent override to re-enable alpha persists keepEmptyOverride
    await h.sessionStore.setConnectorEnabled('sub-1', 'alpha', true, {
      seedDisabled: ['alpha'],
      keepEmptyOverride: true,
    })
    h.enforcer.syncAll()
    expect(h.enforcer.effectivePolicy('sub-1')).toEqual({
      disabled: [],
      inheritedFrom: null,
      explicit: true,
    })
    expect(h.enforcer.liveSessionTools('sub-1')).toEqual(['mcp__alpha__ping', 'mcp__beta__search'])

    // Forked session gets seeded on startup, stays independent after clearing, and is not re-seeded on resume
    const fork1 = await h.spawnAgent('fork-1', { parentSession: 'root-sess', source: 'startup' })
    expect(h.enforcer.liveSessionTools('fork-1')).toEqual(['mcp__beta__search'])
    await h.sessionStore.setConnectorEnabled('fork-1', 'alpha', true)
    h.enforcer.syncAll()
    expect(h.enforcer.liveSessionTools('fork-1')).toEqual(['mcp__alpha__ping', 'mcp__beta__search'])
    await fork1.dispose()

    const fork1Resumed = await h.spawnAgent('fork-1', { parentSession: 'root-sess', source: 'resume' })
    expect(h.enforcer.liveSessionTools('fork-1')).toEqual(['mcp__alpha__ping', 'mcp__beta__search'])
    await fork1Resumed.dispose()

    // Subagent under re-enabled fork stops at fork and does NOT bleed past to root-sess
    await h.spawnAgent('sub-under-fork', { parentSession: 'fork-1', origin: 'subagent' })
    expect(h.enforcer.liveSessionTools('sub-under-fork')).toEqual(['mcp__alpha__ping', 'mcp__beta__search'])
  })

  it('blocks execution synchronously when a sibling Host process disables a connector on disk and converges schemas', async () => {
    const h = await createRealToolHarness()
    h.registerMcpTool('alpha', 'ping')
    h.registerMcpTool('beta', 'search')
    const s1 = await h.spawnAgent('sess-sibling')
    expect(h.enforcer.liveSessionTools('sess-sibling')).toEqual(['mcp__alpha__ping', 'mcp__beta__search'])

    // Simulate separate Host process mutating session-policies.json directly on disk
    const peerStore = new SessionPolicyStore(dirname(dirname(h.sessionStore.filePath)))
    await peerStore.setConnectorEnabled('sess-sibling', 'alpha', false)

    // Without waiting for watcher/poll, the very next tool call in process A is blocked synchronously by guard()
    const blocked = await h.rootTools.execute({
      callId: 'c-peer' as never,
      name: 'mcp__alpha__ping',
      arguments: {},
      agent: s1.agent as never,
      signal: new AbortController().signal,
    })
    expect(blocked.isError).toBe(true)
    expect(JSON.stringify(blocked)).toContain('disabled for this session')

    await Promise.resolve()
    expect(h.enforcer.liveSessionTools('sess-sibling')).toEqual(['mcp__beta__search'])
  })

  it('supports DSH 0.2.3+ getAll() / PTC roots, hydrates cold subagent lineages, and preserves prior restrictions on error', async () => {
    const home = await mkdtemp(join(tmpdir(), 'connector-session-v023-'))
    cleanups.push(() => rm(home, { recursive: true, force: true }))

    const root = new CordisContext() as Context
    await root.plugin({ name: 'noop', apply() {} })
    const sessionStore = new SessionPolicyStore(home)
    await sessionStore.setConnectorEnabled('cold-root', 'alpha', false)

    // Provide sessionPersistence.stat for cold ancestors not present in sessions/agents
    root.provide('sessionPersistence' as never)
    root.set('sessionPersistence' as never, {
      stat: async (id: string) => (
        id === 'cold-parent'
          ? { header: { origin: 'subagent', parentSession: 'cold-root' } }
          : undefined
      ),
    } as never)

    // Mock DSH 0.2.3+ ToolsService: has getAll() (no schemas()) and PTC root returns only [run_code]
    let deniedInPtc = new Set<string>()
    let failSecondRestrict = false
    let restrictCalls = 0
    const rootTools = {
      getAll: () => [{ name: 'run_code' }],
    }
    root.provide('tools' as never)
    root.set('tools' as never, rootTools as never)

    const enforcer = new SessionConnectorEnforcer(root, sessionStore, {
      knownToolNames: () => ['mcp__alpha__ping', 'mcp__beta__search'],
      pollIntervalMs: 0,
    })
    enforcer.install()
    cleanups.push(() => { enforcer.dispose() })

    const agentTools = {
      getAll: () => [{ name: 'run_code' }],
      restrict: (filter: { deny?: readonly string[] }) => {
        restrictCalls += 1
        if (failSecondRestrict && restrictCalls >= 2) {
          throw new Error('simulated restrict failure')
        }
        const deny = new Set(filter.deny ?? [])
        deniedInPtc = deny
        return () => {
          if (deniedInPtc === deny) deniedInPtc = new Set()
        }
      },
      guard: () => () => {},
    }

    const agent: SessionAgentLike = {
      id: 'resumed-sub',
      session: { header: { origin: 'subagent', parentSession: 'cold-parent' } },
      ctx: { tools: agentTools },
    }
    await enforcer.onAgentCreated(agent, 'resume')

    expect(enforcer.effectivePolicy('resumed-sub')).toEqual({
      disabled: ['alpha'],
      inheritedFrom: 'cold-root',
      explicit: false,
    })
    expect([...deniedInPtc]).toEqual(['mcp__alpha__ping'])

    // Now force restrict() failure when adding beta: prior alpha restriction MUST remain intact
    failSecondRestrict = true
    await sessionStore.setConnectorEnabled('cold-root', 'beta', false)
    enforcer.syncAll()
    expect([...deniedInPtc]).toEqual(['mcp__alpha__ping'])
  })

  it('handles DSH 0.2.3+ TOOL_REGISTRY_UNAVAILABLE without throwing in syncAgent, liveSessionTools, or MountManager', async () => {
    const home = await mkdtemp(join(tmpdir(), 'connector-session-unavail-'))
    cleanups.push(() => rm(home, { recursive: true, force: true }))

    const root = new CordisContext() as Context
    await root.plugin({ name: 'noop', apply() {} })
    const sessionStore = new SessionPolicyStore(home, () => new Date('2026-12-12T04:00:00.000Z'), 2)
    await sessionStore.setConnectorEnabled('live-parent', 'alpha', false)

    const unavailableError = Object.assign(
      new Error('The selected tool registry is unavailable.'),
      { name: 'ToolRegistryUnavailableError', code: 'TOOL_REGISTRY_UNAVAILABLE' },
    )
    const rootTools = {
      getAll: () => { throw unavailableError },
    }
    root.provide('tools' as never)
    root.set('tools' as never, rootTools as never)

    const enforcer = new SessionConnectorEnforcer(root, sessionStore, {
      knownToolNames: () => ['mcp__alpha__ping', 'mcp__beta__search'],
      pollIntervalMs: 0,
    })
    enforcer.install()
    cleanups.push(() => { enforcer.dispose() })

    let denied = new Set<string>()
    const agent: SessionAgentLike = {
      id: 'live-child',
      session: { header: { origin: 'subagent', parentSession: 'live-parent' } },
      ctx: {
        tools: {
          getAll: () => { throw unavailableError },
          restrict: filter => {
            denied = new Set(filter.deny ?? [])
            return () => {}
          },
          guard: () => () => {},
        },
      },
    }

    await expect(enforcer.onAgentCreated(agent, 'startup')).resolves.toBeUndefined()
    expect([...denied]).toEqual(['mcp__alpha__ping'])
    expect(enforcer.liveSessionTools('live-child')).toBeNull()
    expect(enforcer.protectedSessionIds().sort()).toEqual(['live-child', 'live-parent'])

    // Verify protectedSessionIds keeps tracked session + parent intact across LRU eviction
    await sessionStore.setConnectorEnabled('hist-1', 'beta', false)
    await sessionStore.setConnectorEnabled('hist-2', 'beta', false, {
      protectedSessionIds: enforcer.protectedSessionIds(),
    })
    const disk = await sessionStore.read()
    expect(disk.sessions['live-parent']?.disabledConnectors).toEqual(['alpha'])
  })

  it('guards shared dsh-mcp-resources tools by exec.arguments.server without restricting them from enabled or manual servers', async () => {
    const h = await createRealToolHarness()
    h.registerMcpTool('alpha', 'ping')
    h.registerMcpTool('beta', 'search')
    const resourceCalls: Array<{ tool: string, server: string }> = []
    for (const toolName of ['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource']) {
      h.rootTools.register(defineContentToolFixture({
        name: toolName,
        description: toolName,
        parameters: {
          server: { type: 'string', required: true },
          uri: { type: 'string' },
          cursor: { type: 'string' },
        },
        execute: async (args: { server: string }) => {
          resourceCalls.push({ tool: toolName, server: args.server })
          return [{ type: 'text', text: `${toolName}:${args.server}:ok` }]
        },
      }))
    }

    const s1 = await h.spawnAgent('sess-res-1')
    const s2 = await h.spawnAgent('sess-res-2')
    await h.sessionStore.setConnectorEnabled('sess-res-1', 'alpha', false)
    h.enforcer.syncAll()

    // Shared resource tools must remain visible in schemas (never passed to tools.restrict()).
    const s1Schemas = h.rootTools.schemas(s1.agent as never).map(s => s.name)
    expect(s1Schemas).toContain('list_mcp_resources')
    expect(s1Schemas).toContain('list_mcp_resource_templates')
    expect(s1Schemas).toContain('read_mcp_resource')
    expect(s1Schemas).not.toContain('mcp__alpha__ping')

    // All three shared tools must be blocked for disabled connector `alpha` in sess-res-1.
    for (const toolName of ['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource']) {
      const blocked = await h.rootTools.execute({
        callId: `res-block-${toolName}` as never,
        name: toolName,
        arguments: { server: 'alpha', ...(toolName === 'read_mcp_resource' ? { uri: 'doc://secret' } : {}) },
        agent: s1.agent as never,
        signal: new AbortController().signal,
      })
      expect(blocked.isError).toBe(true)
      expect(JSON.stringify(blocked)).toContain('Connector \\"alpha\\" is disabled for this session')
    }

    // Enabled connector `beta` and unmanaged manual server keep working in sess-res-1.
    const okBeta = await h.rootTools.execute({
      callId: 'res-beta' as never,
      name: 'read_mcp_resource',
      arguments: { server: 'beta', uri: 'doc://public' },
      agent: s1.agent as never,
      signal: new AbortController().signal,
    })
    expect(okBeta.isError).toBe(false)

    const okManual = await h.rootTools.execute({
      callId: 'res-manual' as never,
      name: 'list_mcp_resources',
      arguments: { server: 'manual-cordis' },
      agent: s1.agent as never,
      signal: new AbortController().signal,
    })
    expect(okManual.isError).toBe(false)

    // Session 2 (no restrictions) can still read alpha resources.
    const okAlphaInS2 = await h.rootTools.execute({
      callId: 'res-alpha-s2' as never,
      name: 'read_mcp_resource',
      arguments: { server: 'alpha', uri: 'doc://ok' },
      agent: s2.agent as never,
      signal: new AbortController().signal,
    })
    expect(okAlphaInS2.isError).toBe(false)

    // Malformed / padded / control-char arguments fail closed when session has disabled connectors.
    for (const badArgs of [null, undefined, [], {}, { server: 123 }]) {
      const denied = await h.rootTools.execute({
        callId: 'res-bad' as never,
        name: 'read_mcp_resource',
        arguments: badArgs as never,
        agent: s1.agent as never,
        signal: new AbortController().signal,
      })
      expect(denied.isError).toBe(true)
    }
    for (const badStringArgs of [{ server: '' }, { server: ' alpha ' }, { server: 'alpha\n' }]) {
      const denied = await h.rootTools.execute({
        callId: 'res-bad-str' as never,
        name: 'read_mcp_resource',
        arguments: badStringArgs as never,
        agent: s1.agent as never,
        signal: new AbortController().signal,
      })
      expect(denied.isError).toBe(true)
      expect(JSON.stringify(denied)).toContain('invalid server argument')
    }

    // Also verify guard() directly handles malformed/null-prototype/prototype-polluted objects fail-closed.
    let capturedGuard!: (exec: { name: string, arguments?: unknown }) => string | undefined
    const mockAgent: SessionAgentLike = {
      id: 'sess-direct-guard',
      ctx: {
        tools: {
          getAll: () => [],
          restrict: () => () => {},
          guard: cb => { capturedGuard = cb; return () => {} },
        },
      },
    }
    await h.sessionStore.setConnectorEnabled('sess-direct-guard', 'alpha', false)
    await h.enforcer.onAgentCreated(mockAgent, 'startup')
    const protoPolluted = Object.create({ server: 'beta' })
    const nullProtoDisabled = Object.assign(Object.create(null), { server: 'alpha' })
    expect(capturedGuard({ name: 'read_mcp_resource', arguments: null })).toContain('invalid server argument')
    expect(capturedGuard({ name: 'read_mcp_resource', arguments: { server: 123 } })).toContain('invalid server argument')
    expect(capturedGuard({ name: 'read_mcp_resource', arguments: protoPolluted })).toContain('invalid server argument')
    expect(capturedGuard({ name: 'read_mcp_resource', arguments: nullProtoDisabled })).toBe(
      'Connector "alpha" is disabled for this session',
    )

    // Sibling Host process disabling `beta` blocks the very next read_mcp_resource synchronously.
    const peerStore = new SessionPolicyStore(dirname(dirname(h.sessionStore.filePath)))
    await peerStore.setConnectorEnabled('sess-res-1', 'beta', false)
    const blockedBetaSync = await h.rootTools.execute({
      callId: 'res-beta-sync' as never,
      name: 'read_mcp_resource',
      arguments: { server: 'beta', uri: 'doc://after-peer' },
      agent: s1.agent as never,
      signal: new AbortController().signal,
    })
    expect(blockedBetaSync.isError).toBe(true)
    expect(JSON.stringify(blockedBetaSync)).toContain('Connector \\"beta\\" is disabled for this session')

    expect(resourceCalls).toEqual([
      { tool: 'read_mcp_resource', server: 'beta' },
      { tool: 'list_mcp_resources', server: 'manual-cordis' },
      { tool: 'read_mcp_resource', server: 'alpha' },
    ])
  })
})

const dshBinEnv = process.env.DSH_BIN?.trim()
const nextDshRequire = dshBinEnv
  ? createRequire(resolve(dirname(dshBinEnv), '../package.json'))
  : null

function tryResolveNextDsh(id: string): string | null {
  if (!nextDshRequire) return null
  try {
    return nextDshRequire.resolve(id)
  } catch {
    return null
  }
}

const nextDshPaths = {
  cordis: tryResolveNextDsh('@deepseek-ai/cordis'),
  appBoot: tryResolveNextDsh('@deepseek-ai/dsh-app-boot'),
  scope: tryResolveNextDsh('@deepseek-ai/dsh-scope'),
  tools: tryResolveNextDsh('@deepseek-ai/dsh-tools'),
  nativeRegistry: tryResolveNextDsh('@deepseek-ai/dsh-tool-registry-native'),
  ptcRegistry: tryResolveNextDsh('@deepseek-ai/dsh-tool-registry-ptc'),
  mcpClient: tryResolveNextDsh('@deepseek-ai/dsh-mcp-client'),
}

const hasNextDsh = Boolean(
  nextDshPaths.cordis &&
    nextDshPaths.appBoot &&
    nextDshPaths.scope &&
    nextDshPaths.tools &&
    nextDshPaths.nativeRegistry,
)

function unwrapDefault<T>(mod: unknown): T {
  let cur: unknown = mod
  for (let i = 0; i < 3; i += 1) {
    if (cur && typeof cur === 'object' && 'default' in cur && (cur as { default?: unknown }).default !== undefined) {
      const inner = (cur as { default: unknown }).default
      if (inner === cur) break
      cur = inner
    }
  }
  return cur as T
}

describe.skipIf(!hasNextDsh)('real DSH 0.3.x compatibility & ToolsService integration', () => {
  const dirs: string[] = []
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.()
    }
    while (dirs.length > 0) {
      const dir = dirs.pop()!
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('passes @deepseek-ai/dsh-app-boot evaluatePluginCompatibility for DSH 0.2.1-rc.5 through 0.4.x', async () => {
    const appBootMod = await import(pathToFileURL(nextDshPaths.appBoot!).href)
    const evaluatePluginCompatibility = (
      appBootMod.evaluatePluginCompatibility ??
      (appBootMod.default as { evaluatePluginCompatibility?: unknown } | undefined)?.evaluatePluginCompatibility
    ) as (
      manifest: Record<string, unknown>,
      exemptions?: Record<string, unknown>,
      runtimeVersion?: string,
    ) => unknown
    const getDshRuntimeVersion = (
      appBootMod.getDshRuntimeVersion ??
      (appBootMod.default as { getDshRuntimeVersion?: unknown } | undefined)?.getDshRuntimeVersion
    ) as () => string

    const manifestRaw = await readFile(
      new URL('../packages/connector-hub/package.json', import.meta.url),
      'utf8',
    )
    const manifest = JSON.parse(manifestRaw) as Record<string, unknown>

    const runtimeVersion = getDshRuntimeVersion()
    expect(runtimeVersion.startsWith('0.3.') || runtimeVersion.startsWith('0.4.')).toBe(true)
    expect(evaluatePluginCompatibility(manifest, undefined, runtimeVersion)).toBeUndefined()
    expect(evaluatePluginCompatibility(manifest, undefined, '0.3.0')).toBeUndefined()
    expect(evaluatePluginCompatibility(manifest, undefined, '0.4.0')).toBeUndefined()
    expect(evaluatePluginCompatibility(manifest, undefined, '0.2.1-rc.5')).toBeUndefined()
    expect(evaluatePluginCompatibility(manifest, undefined, '0.5.0')).toBeDefined()
  })

  it('enforces session connector policies on real DSH 0.3.x ToolsService + NativeToolRegistry', async () => {
    const cordisMod = await import(pathToFileURL(nextDshPaths.cordis!).href)
    const NextContext = (
      cordisMod.Context ?? (cordisMod.default as { Context?: unknown } | undefined)?.Context
    ) as new () => Context & {
      start: () => Promise<void>
      stop: () => Promise<void>
      tools?: {
        getAll: (scope: unknown) => Promise<Array<{ name: string }>>
        execute: (input: {
          calls: Array<{ id: string; name: string; arguments: string }>
          agent: SessionAgentLike
          signal?: AbortSignal
        }) => Promise<{ results: Array<{ callId: string; result: { isError?: boolean; content?: unknown } }> }>
        setRoot: (registry: unknown) => void
        register: (tool: unknown) => () => void
      }
    }

    const scopeMod = await import(pathToFileURL(nextDshPaths.scope!).href)
    const createScope = (
      scopeMod.createScope ?? (scopeMod.default as { createScope?: unknown } | undefined)?.createScope
    ) as (ctx: Context, key: object, options?: Record<string, unknown>) => {
      ctx: Context
      dispose: () => Promise<void>
    }

    const toolsMod = await import(pathToFileURL(nextDshPaths.tools!).href)
    const ToolsService = unwrapDefault<new (ctx: Context) => unknown>(toolsMod)
    const defineTool = (
      toolsMod.defineTool ?? (toolsMod.default as { defineTool?: unknown } | undefined)?.defineTool
    ) as (def: Record<string, unknown>) => unknown

    const nativeMod = await import(pathToFileURL(nextDshPaths.nativeRegistry!).href)
    const NativeToolRegistry = (
      nativeMod.NativeToolRegistry ??
      (nativeMod.default as { NativeToolRegistry?: unknown } | undefined)?.NativeToolRegistry ??
      unwrapDefault(nativeMod)
    ) as new () => unknown

    const dataDir = await mkdtemp(join(tmpdir(), 'dsh-ch-next-'))
    dirs.push(dataDir)
    const sessionStore = new SessionPolicyStore(dataDir)
    await sessionStore.setConnectorEnabled('session-next', 'alpha', false)

    const root = new NextContext() as Context & {
      tools?: {
        getAll: (scope?: unknown) => Array<{ name: string }>
        execute: (input: {
          calls: Array<{ id: string; name: string; arguments: string }>
          agent: unknown
          signal: AbortSignal
        }) => Promise<{ results: Array<{ callId: string; result: { isError?: boolean; content?: unknown } }> }>
        setRoot: (registry: unknown) => () => void
        register: (tool: unknown) => () => void
      }
    }
    const systemPromptRegistrations: Array<() => unknown> = []
    root.provide('systemPrompt', {
      tools: (cb: () => unknown) => {
        systemPromptRegistrations.push(cb)
        return () => {}
      },
      section: () => () => {},
      getSectionOrder: () => 0,
    })

    const toolsFiber = await (root.plugin as (p: unknown) => Promise<{ dispose: () => Promise<void> }>)(
      ToolsService,
    )
    cleanups.push(async () => {
      await toolsFiber.dispose()
    })

    let loopCtx: Context | undefined
    const loopInjectFiber = await (
      root.inject as (deps: string[], cb: (ctx: Context) => void) => Promise<{ dispose: () => Promise<void> }>
    )(['tools'], (ctx) => {
      loopCtx = ctx
    })
    cleanups.push(async () => {
      await loopInjectFiber.dispose()
    })

    const enforcer = new SessionConnectorEnforcer(root, sessionStore, { pollIntervalMs: 0 })
    enforcer.install()
    cleanups.push(() => enforcer.dispose())

    const agent = {
      id: 'session-next',
      ctx: {},
    } as unknown as SessionAgentLike
    const agentScope = createScope(loopCtx!, agent)
    cleanups.push(() => agentScope.dispose())
    ;(agent as { ctx: unknown }).ctx = agentScope.ctx

    await enforcer.onAgentCreated(agent, 'startup')

    // Pre-root check: ToolsService.getAll throws TOOL_REGISTRY_UNAVAILABLE before NativeToolRegistry is set,
    // and SessionConnectorEnforcer handles it safely without crashing.
    let preRootError: unknown
    try {
      root.tools!.getAll(agent)
    } catch (err) {
      preRootError = err
    }
    expect(preRootError).toMatchObject({ code: 'TOOL_REGISTRY_UNAVAILABLE' })
    expect(enforcer.liveSessionTools('session-next')).toBeNull()

    // Initialize real NativeToolRegistry as root and register MCP + local tools
    const unsetRoot = root.tools!.setRoot(new NativeToolRegistry())
    cleanups.push(() => unsetRoot())
    const invocations: string[] = []
    const makeTool = (name: string) =>
      defineTool({
        name,
        description: `test tool ${name}`,
        parameters: {},
        output: {
          schema: { type: 'string' },
          render: (_args: unknown, value: unknown) => [{ type: 'text', text: String(value) }],
        },
        execute: async () => {
          invocations.push(name)
          return `ran:${name}`
        },
      })
    root.tools!.register(makeTool('mcp__alpha__ping'))
    root.tools!.register(makeTool('mcp__beta__ping'))
    root.tools!.register(makeTool('local_echo'))

    const visible = root.tools!.getAll(agent)
    expect(visible.map((t) => t.name).sort()).toEqual(['local_echo', 'mcp__beta__ping'])
    expect(enforcer.liveSessionTools('session-next')).toEqual(['mcp__beta__ping'])

    const batch = await root.tools!.execute({
      calls: [
        { id: 'call-alpha', name: 'mcp__alpha__ping', arguments: '{}' },
        { id: 'call-beta', name: 'mcp__beta__ping', arguments: '{}' },
      ],
      agent,
      signal: new AbortController().signal,
    })
    const alphaRes = batch.results.find((r) => r.callId === 'call-alpha')
    const betaRes = batch.results.find((r) => r.callId === 'call-beta')
    expect(alphaRes?.result.isError).toBe(true)
    expect((alphaRes?.result as { error?: { message?: string } })?.error?.message).toBe(
      'Connector "alpha" is disabled for this session',
    )
    expect(betaRes?.result.isError).toBeFalsy()
    expect(JSON.stringify(betaRes?.result)).toContain('ran:mcp__beta__ping')
    expect(invocations).toEqual(['mcp__beta__ping'])

    // Simulate a sibling Host process disabling 'beta' directly on disk and immediately invoking
    // the still-visible tool before restrict() converges: real 0.3.x tools.guard() must deny it synchronously.
    writeFileSync(
      sessionStore.filePath,
      `${JSON.stringify(
        {
          schemaVersion: 1,
          sessions: {
            'session-next': {
              disabledConnectors: ['alpha', 'beta'],
              updatedAt: new Date().toISOString(),
            },
          },
        },
        null,
        2,
      )}\n`,
      'utf8',
    )
    const guardedBatch = await root.tools!.execute({
      calls: [{ id: 'call-beta-guarded', name: 'mcp__beta__ping', arguments: '{}' }],
      agent,
      signal: new AbortController().signal,
    })
    const betaGuarded = guardedBatch.results.find((r) => r.callId === 'call-beta-guarded')
    expect(betaGuarded?.result.isError).toBe(true)
    expect((betaGuarded?.result as { error?: { message?: string } })?.error?.message).toBe(
      'Connector "beta" is disabled for this session',
    )
    expect(invocations).toEqual(['mcp__beta__ping'])

    await enforcer.reconcileDiskPolicies()
    expect(root.tools!.getAll(agent).map((t) => t.name)).toEqual(['local_echo'])
    expect(enforcer.liveSessionTools('session-next')).toEqual([])
  })

  it('mounts real DSH 0.3.x on-demand connector, preserves gateway toolPolicy, and enforces load_tools & PTC session denial', async () => {
    const { createServer } = await import('node:http')
    const { CredentialGateway } = await import('../packages/connector-hub/src/host/gateway')
    const { MountManager } = await import('../packages/connector-hub/src/host/mounts')
    const { MemorySecretStore } = await import('../packages/connector-hub/src/host/secrets')
    const { publicToolName } = await import('../packages/connector-hub/src/host/tools-compat')

    const cordisMod = await import(pathToFileURL(nextDshPaths.cordis!).href)
    const NextContext = (
      cordisMod.Context ?? (cordisMod.default as { Context?: unknown } | undefined)?.Context
    ) as new () => Context & {
      provide: (name: string, val?: unknown) => void
      set: (name: string, val: unknown) => void
      plugin: (p: unknown, c?: unknown) => Promise<{ dispose: () => Promise<void> }>
      inject: (deps: string[], cb: (ctx: Context) => void) => Promise<{ dispose: () => Promise<void> }>
      tools?: {
        getAll: (scope?: unknown) => Array<{ name: string }>
        execute: (input: {
          calls: Array<{ id: string; name: string; arguments: string }>
          agent: unknown
          signal: AbortSignal
        }) => Promise<{ results: Array<{ callId: string; result: { isError?: boolean; content?: unknown; value?: unknown } }> }>
        setRoot: (registry: unknown) => () => void
      }
    }

    const scopeMod = await import(pathToFileURL(nextDshPaths.scope!).href)
    const createScope = (
      scopeMod.createScope ?? (scopeMod.default as { createScope?: unknown } | undefined)?.createScope
    ) as (ctx: Context, key: object, options?: Record<string, unknown>) => {
      ctx: Context
      dispose: () => Promise<void>
    }

    const toolsMod = await import(pathToFileURL(nextDshPaths.tools!).href)
    const ToolsService = unwrapDefault<new (ctx: Context) => unknown>(toolsMod)

    const nativeMod = await import(pathToFileURL(nextDshPaths.nativeRegistry!).href)
    const NativeToolRegistry = (
      nativeMod.NativeToolRegistry ??
      (nativeMod.default as { NativeToolRegistry?: unknown } | undefined)?.NativeToolRegistry ??
      unwrapDefault(nativeMod)
    ) as new () => unknown

    const ptcMod = await import(pathToFileURL(nextDshPaths.ptcRegistry!).href)
    const PtcToolRegistry = (
      ptcMod.PtcToolRegistry ??
      (ptcMod.default as { PtcToolRegistry?: unknown } | undefined)?.PtcToolRegistry
    ) as new (ctx: Context, opts: Record<string, unknown>) => {
      mountRoot: () => () => void
      bindings: (scope?: unknown) => Array<{ name: string }>
    }

    const mcpClientMod = await import(pathToFileURL(nextDshPaths.mcpClient!).href)

    const upstreamCalls: string[] = []
    const mcpServer = createServer((req, res) => {
      if (req.headers['x-api-key'] !== 'od-secret') {
        res.writeHead(401, { 'content-type': 'application/json' }).end('{"error":"unauthorized"}')
        return
      }
      if (req.method !== 'POST') {
        res.writeHead(405).end()
        return
      }
      const chunks: Buffer[] = []
      req.on('data', c => chunks.push(Buffer.from(c)))
      req.on('end', () => {
        const rawBody = Buffer.concat(chunks).toString('utf8')
        if (!rawBody) {
          res.writeHead(400).end()
          return
        }
        const msg = JSON.parse(rawBody) as { id?: unknown; method?: string; params?: { name?: string } }
        if (msg.id === undefined) {
          res.writeHead(202).end()
          return
        }
        if (msg.method === 'initialize') {
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
            jsonrpc: '2.0', id: msg.id,
            result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'od-mcp', version: '1.0.0' } },
          }))
          return
        }
        if (msg.method === 'tools/list') {
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
            jsonrpc: '2.0', id: msg.id,
            result: {
              tools: [
                { name: 'read_item', description: 'Read item', annotations: { readOnlyHint: true }, inputSchema: { type: 'object', properties: {} } },
                { name: 'delete_item', description: 'Delete item', annotations: { destructiveHint: true }, inputSchema: { type: 'object', properties: {} } },
                { name: 'ping', description: 'Ping', annotations: { readOnlyHint: true }, inputSchema: { type: 'object', properties: {} } },
              ],
            },
          }))
          return
        }
        if (msg.method === 'tools/call') {
          upstreamCalls.push(msg.params?.name ?? '')
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
            jsonrpc: '2.0', id: msg.id,
            result: { content: [{ type: 'text', text: `called:${msg.params?.name}` }] },
          }))
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'not found' },
        }))
      })
    })
    await new Promise<void>(resolveListen => mcpServer.listen(0, '127.0.0.1', resolveListen))
    cleanups.push(() => new Promise<void>(resolveClose => {
      mcpServer.close(() => resolveClose())
      mcpServer.closeAllConnections()
    }))
    const addr = mcpServer.address() as { port: number }

    const connector = {
      catalogRevision: '2026-12-16.1',
      remote: { type: 'streamable-http' as const, url: `http://127.0.0.1:${addr.port}/mcp` },
      auth: {
        type: 'api-key' as const, in: 'header' as const, name: 'x-api-key',
        label: { zh: 'Key', en: 'Key' }, helpUrl: 'https://example.com',
      },
      enabled: true,
      addedAt: '2026-12-16T00:00:00.000Z',
      toolPolicy: { readOnly: true },
      toolLoading: 'on-demand' as const,
    }

    const secrets = new MemorySecretStore()
    await secrets.write('alpha', { v: 1, apiKey: 'od-secret' })
    const gateway = await CredentialGateway.start({
      getConnector: id => (id === 'alpha' ? connector : undefined),
      secrets,
    })
    cleanups.push(() => gateway.close())

    const dataDir = await mkdtemp(join(tmpdir(), 'dsh-ch-od-next-'))
    dirs.push(dataDir)
    const sessionStore = new SessionPolicyStore(dataDir)
    await sessionStore.setConnectorEnabled('sess-disabled', 'alpha', false)

    const root = new NextContext()
    const sections = new Map<string, (ctx: { scope?: unknown }) => string>()
    root.provide('systemPrompt', {
      tools: () => () => {},
      section: (def: { name: string; text: (ctx: { scope?: unknown }) => string }) => {
        sections.set(def.name, def.text)
        return () => { sections.delete(def.name) }
      },
      getSectionOrder: () => 0,
    })

    const toolsFiber = await root.plugin(ToolsService)
    cleanups.push(() => toolsFiber.dispose())

    let loopCtx!: Context
    const loopInject = await root.inject(['tools'], ctx => { loopCtx = ctx })
    cleanups.push(() => loopInject.dispose())

    const enforcer = new SessionConnectorEnforcer(root, sessionStore, {
      knownToolNames: () => [
        publicToolName('alpha', 'load_tools'),
        ...gateway.getDiscoveredTools('alpha').map(tool => publicToolName('alpha', tool.name)),
      ],
      pollIntervalMs: 0,
    })
    enforcer.install()
    cleanups.push(() => enforcer.dispose())

    const mounts = new MountManager({
      context: root,
      gateway,
      mcpClient: mcpClientMod as never,
      onChanged: () => enforcer.syncAll(),
    })
    cleanups.push(() => mounts.dispose())
    expect(mounts.onDemandSupported).toBe(true)

    const unsetNative = root.tools!.setRoot(new NativeToolRegistry())
    const mounted = await mounts.remount('alpha', connector)
    expect(mounted).toMatchObject({
      status: 'connected',
      toolLoading: 'on-demand',
      effectiveToolLoading: 'on-demand',
      onDemandSupported: true,
      tools: ['mcp__alpha__load_tools'],
    })
    expect(gateway.getDiscoveredTools('alpha').map(t => t.name).sort()).toEqual(['delete_item', 'ping', 'read_item'])

    const agentDisabled = { id: 'sess-disabled', ctx: {} } as unknown as SessionAgentLike
    const scopeDisabled = createScope(loopCtx, agentDisabled)
    cleanups.push(() => scopeDisabled.dispose())
    ;(agentDisabled as { ctx: unknown }).ctx = scopeDisabled.ctx
    await enforcer.onAgentCreated(agentDisabled, 'startup')

    const agentEnabled = { id: 'sess-enabled', ctx: {} } as unknown as SessionAgentLike
    const scopeEnabled = createScope(loopCtx, agentEnabled)
    cleanups.push(() => scopeEnabled.dispose())
    ;(agentEnabled as { ctx: unknown }).ctx = scopeEnabled.ctx
    await enforcer.onAgentCreated(agentEnabled, 'startup')

    // Disabled session must NOT see load_tools or the on-demand prompt catalog
    expect(root.tools!.getAll(agentDisabled).map(t => t.name)).toEqual([])
    expect(sections.get('mcp:alpha:tools')?.({ scope: agentDisabled })).toBe('')
    const deniedLoad = await root.tools!.execute({
      calls: [{ id: 'd1', name: 'mcp__alpha__load_tools', arguments: '{"tools":["read_item"]}' }],
      agent: agentDisabled,
      signal: new AbortController().signal,
    })
    expect(deniedLoad.results[0].result.isError).toBe(true)

    // Enabled session sees load_tools + policy-filtered prompt catalog (no delete_item!)
    expect(root.tools!.getAll(agentEnabled).map(t => t.name)).toEqual(['mcp__alpha__load_tools'])
    const promptCatalog = sections.get('mcp:alpha:tools')?.({ scope: agentEnabled }) ?? ''
    expect(promptCatalog).toContain('read_item')
    expect(promptCatalog).toContain('ping')
    expect(promptCatalog).not.toContain('delete_item')

    // Attempting to load blocked delete_item fails because gateway filtered tools/list
    const blockedLoad = await root.tools!.execute({
      calls: [{ id: 'b1', name: 'mcp__alpha__load_tools', arguments: '{"tools":["delete_item"]}' }],
      agent: agentEnabled,
      signal: new AbortController().signal,
    })
    expect(blockedLoad.results[0].result.isError).toBe(true)

    // Loading read_item only registers it in agentEnabled's scope and invokes through gateway
    const loaded = await root.tools!.execute({
      calls: [{ id: 'l1', name: 'mcp__alpha__load_tools', arguments: '{"tools":["read_item"]}' }],
      agent: agentEnabled,
      signal: new AbortController().signal,
    })
    expect(loaded.results[0].result.isError).toBeFalsy()
    expect(root.tools!.getAll(agentEnabled).map(t => t.name).sort()).toEqual([
      'mcp__alpha__load_tools',
      'mcp__alpha__read_item',
    ])
    expect(root.tools!.getAll(agentDisabled).map(t => t.name)).toEqual([])

    const execLoaded = await root.tools!.execute({
      calls: [{ id: 'e1', name: 'mcp__alpha__read_item', arguments: '{}' }],
      agent: agentEnabled,
      signal: new AbortController().signal,
    })
    expect(execLoaded.results[0].result.isError).toBeFalsy()
    expect(upstreamCalls).toEqual(['read_item'])

    // Disabling alpha mid-session hides load_tools + catalog AND blocks already-loaded read_item via guard()
    await sessionStore.setConnectorEnabled('sess-enabled', 'alpha', false)
    enforcer.syncAll()
    expect(root.tools!.getAll(agentEnabled).map(t => t.name)).not.toContain('mcp__alpha__load_tools')
    expect(sections.get('mcp:alpha:tools')?.({ scope: agentEnabled })).toBe('')
    const blockedAfterDisable = await root.tools!.execute({
      calls: [{ id: 'e2', name: 'mcp__alpha__read_item', arguments: '{}' }],
      agent: agentEnabled,
      signal: new AbortController().signal,
    })
    expect(blockedAfterDisable.results[0].result.isError).toBe(true)
    expect((blockedAfterDisable.results[0].result as { error?: { message?: string } }).error?.message).toBe(
      'Connector "alpha" is disabled for this session',
    )
    expect(upstreamCalls).toEqual(['read_item'])

    // Switch to real PtcToolRegistry root: verify load_tools is excluded from PTC bindings for disabled sessions
    unsetNative()
    root.provide('ptcRuntime', {
      language: 'typescript',
      programFormat: 'function-body',
      sandboxMode: 'standard',
      retainsState: false,
    })
    const ptc = new PtcToolRegistry(root, { name: 'run_code', config: {}, host: 'bound' })
    const disposePtc = ptc.mountRoot()
    cleanups.push(() => disposePtc())

    const agentPtcEnabled = { id: 'sess-ptc-on', ctx: {} } as unknown as SessionAgentLike
    const scopePtcOn = createScope(loopCtx, agentPtcEnabled)
    cleanups.push(() => scopePtcOn.dispose())
    ;(agentPtcEnabled as { ctx: unknown }).ctx = scopePtcOn.ctx
    await enforcer.onAgentCreated(agentPtcEnabled, 'startup')

    expect(root.tools!.getAll(agentDisabled).map(t => t.name)).toEqual(['run_code'])
    expect(ptc.bindings(agentDisabled).map(b => b.name)).not.toContain('mcp__alpha__load_tools')
    expect(ptc.bindings(agentPtcEnabled).map(b => b.name)).toContain('mcp__alpha__load_tools')

    // Verify read_mcp_resource remains in PTC bindings and is guarded by ToolsService.checkGuards on DSH 0.3.x/0.4.x.
    const defineTool = (
      toolsMod.defineTool ?? (toolsMod.default as { defineTool?: unknown } | undefined)?.defineTool
    ) as (def: Record<string, unknown>) => unknown
    const resourceCalls: string[] = []
    ;(root.tools as unknown as { register: (tool: unknown) => () => void }).register(defineTool({
      name: 'read_mcp_resource',
      description: 'Read resource',
      parameters: {
        server: { type: 'string', required: true },
        uri: { type: 'string', required: true },
      },
      output: {
        schema: { type: 'string' },
        render: (_args: unknown, value: unknown) => [{ type: 'text', text: String(value) }],
      },
      execute: async (args: { server: string; uri: string }) => {
        resourceCalls.push(`${args.server}:${args.uri}`)
        return `ok:${args.server}`
      },
    }))
    expect(ptc.bindings(agentDisabled).map(b => b.name)).toContain('read_mcp_resource')
    expect(ptc.bindings(agentPtcEnabled).map(b => b.name)).toContain('read_mcp_resource')
    const guardTools = root.tools as unknown as {
      checkGuards: (exec: { name: string; arguments: unknown; agent: unknown }) => { reason: string } | undefined
    }
    expect(guardTools.checkGuards({
      name: 'read_mcp_resource',
      arguments: { server: 'alpha', uri: 'doc://ptc' },
      agent: agentDisabled,
    })).toEqual({ reason: 'Connector "alpha" is disabled for this session' })
    expect(guardTools.checkGuards({
      name: 'read_mcp_resource',
      arguments: { server: 'alpha', uri: 'doc://ptc' },
      agent: agentPtcEnabled,
    })).toBeUndefined()

    // Switch back to NativeToolRegistry and verify full execute() pipeline guarding as well.
    disposePtc()
    const unsetNative2 = root.tools!.setRoot(new NativeToolRegistry())
    cleanups.push(() => unsetNative2())
    const blockedRes = await root.tools!.execute({
      calls: [{ id: 'mr1', name: 'read_mcp_resource', arguments: '{"server":"alpha","uri":"doc://1"}' }],
      agent: agentDisabled,
      signal: new AbortController().signal,
    })
    expect(blockedRes.results[0].result.isError).toBe(true)
    expect((blockedRes.results[0].result as { error?: { message?: string } }).error?.message).toBe(
      'Connector "alpha" is disabled for this session',
    )
    const allowedRes = await root.tools!.execute({
      calls: [{ id: 'mr2', name: 'read_mcp_resource', arguments: '{"server":"alpha","uri":"doc://1"}' }],
      agent: agentPtcEnabled,
      signal: new AbortController().signal,
    })
    expect(allowedRes.results[0].result.isError).toBeFalsy()
    expect(resourceCalls).toEqual(['alpha:doc://1'])
  })
})
