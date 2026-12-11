import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
