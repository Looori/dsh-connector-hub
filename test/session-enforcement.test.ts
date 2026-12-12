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
    const peerStore = new SessionPolicyStore(h.sessionStore.filePath.replace(/\/connector-hub\/session-policies\.json$/, ''))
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

  it('passes @deepseek-ai/dsh-app-boot evaluatePluginCompatibility for DSH 0.3.0-rc.1 and 0.3.0', async () => {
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
    expect(runtimeVersion.startsWith('0.3.')).toBe(true)
    expect(evaluatePluginCompatibility(manifest, undefined, runtimeVersion)).toBeUndefined()
    expect(evaluatePluginCompatibility(manifest, undefined, '0.3.0')).toBeUndefined()
    expect(evaluatePluginCompatibility(manifest, undefined, '0.2.1-rc.5')).toBeUndefined()
    expect(evaluatePluginCompatibility(manifest, undefined, '0.4.0')).toBeDefined()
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
})
