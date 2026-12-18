import { setTimeout as delay } from 'node:timers/promises'
import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'
import { MountManager, supportsOnDemandToolLoading } from '../packages/connector-hub/src/host/mounts'

const pkgRequire = createRequire(new URL('../packages/connector-hub/package.json', import.meta.url))
const bundledMcpClient = await import(pkgRequire.resolve('@deepseek-ai/dsh-mcp-client'))

class FakeFiber {
  state = 1
  disposed = false
  private readonly promise
  private resolvePromise
  private rejectPromise

  constructor(readonly config, readonly tools, readonly onSucceed) {
    this.promise = new Promise((resolve, reject) => {
      this.resolvePromise = resolve
      this.rejectPromise = reject
    })
  }

  then(onFulfilled, onRejected) {
    return this.promise.then(onFulfilled, onRejected)
  }

  succeed(toolNames = ['echo']) {
    this.state = 2
    for (const name of toolNames) this.tools.push(`mcp__${this.config.serverName}__${name}`)
    this.onSucceed(this)
    this.resolvePromise()
  }

  fail(error) {
    this.state = 3
    this.rejectPromise(error)
  }

  async dispose() {
    this.disposed = true
    this.state = 4
    const prefix = `mcp__${this.config.serverName}__`
    for (let index = this.tools.length - 1; index >= 0; index--) {
      if (this.tools[index].startsWith(prefix)) this.tools.splice(index, 1)
    }
  }
}

function fixture(options = {}) {
  const tools = []
  const warnings = []
  const fibers = []
  const mountedConfigs = []
  const context = {
    logger: { warn: (...args) => warnings.push(args) },
    get: name => name === 'tools' && !options.registryUnavailable
      ? (options.toolsRegistry ?? { schemas: () => tools.map(name => ({ name })) })
      : undefined,
    plugin: (_plugin, config) => {
      if (options.mountError) throw options.mountError
      mountedConfigs.push(config)
      const fiber = new FakeFiber(config, tools, options.onSucceed ?? (() => {}))
      fibers.push(fiber)
      if (options.autoStart) queueMicrotask(() => fiber.succeed())
      return fiber
    },
  }
  const gateway = {
    endpoint: id => ({
      url: `http://127.0.0.1:43210/c/${id}/mcp`,
      headers: { 'X-Connector-Hub-Key': 'in-memory-hub-key' },
    }),
    errorSeq: options.gatewayErrorSeq,
    lastError: options.gatewayLastError,
  }
  const manager = new MountManager({
    context,
    gateway,
    mcpClient: options.mcpClient ?? {},
    now: options.now ?? (() => new Date('2026-11-03T09:00:00.000Z')),
    shouldRetry: options.shouldRetry,
    retryPolicy: options.retryPolicy,
  })
  return { manager, context, gateway, tools, warnings, fibers, mountedConfigs }
}

describe('MountManager', () => {
  it('mounts through the gateway and transitions from connecting to connected', async () => {
    const { manager, fibers, mountedConfigs } = fixture()
    const connectors = { amap: connector('amap') }

    const pending = await manager.mount('amap', connectors.amap)
    expect(pending).toMatchObject({ status: 'connecting', phase: 'loading', tools: [] })
    expect(mountedConfigs[0]).toEqual({
      transport: 'streamable-http',
      serverName: 'amap',
      url: 'http://127.0.0.1:43210/c/amap/mcp',
      headers: { 'X-Connector-Hub-Key': 'in-memory-hub-key' },
      failOnStartupError: true,
    })
    expect(JSON.stringify(mountedConfigs[0])).not.toContain('api-secret')

    fibers[0].succeed(['maps_geo'])
    await delay(0)
    expect(manager.list(connectors)[0]).toMatchObject({
      status: 'connected',
      phase: 'active',
      tools: ['mcp__amap__maps_geo'],
      mountedAt: '2026-11-03T09:00:00.000Z',
      error: null,
    })
  })

  it('contains synchronous mount failures without a specialized error code', async () => {
    const { manager, warnings } = fixture({ mountError: new Error('serverName already in use') })
    const connectors = { notion: connector('notion') }

    const result = await manager.mount('notion', connectors.notion)
    expect(result.status).toBe('failed')
    expect(result.phase).toBe('failed')
    expect(result.error).toContain('already in use')
    expect(result.errorCode).toBeNull()
    expect(warnings).toHaveLength(1)
  })

  it('classifies the rc.5 duplicate serverName error', async () => {
    const message = 'mcp-client: serverName "amap" is already in use by another mcp-client instance — pick a unique serverName in cordis.yml'
    const { manager } = fixture({ mountError: new Error(message) })

    const result = await manager.mount('amap', connector('amap'))
    expect(result).toMatchObject({
      status: 'failed',
      error: message,
      errorCode: 'server-name-conflict',
    })
  })

  it('sanitizes asynchronous mount failures without leaking credentials', async () => {
    const { manager, fibers, warnings } = fixture()
    const connectors = { amap: connector('amap') }
    await manager.mount('amap', connectors.amap)
    fibers[0].fail(new Error('fetch https://example.com/mcp?key=api-secret failed'))
    await delay(0)

    const result = manager.list(connectors)[0]
    expect(result.status).toBe('failed')
    expect(result.error).toContain('key=REDACTED')
    expect(result.error).not.toContain('api-secret')
    expect(JSON.stringify(warnings)).not.toContain('api-secret')
  })

  it('remounts after disposal and preserves fully qualified tool names', async () => {
    const { manager, fibers } = fixture()
    const connectors = { amap: connector('amap') }
    await manager.mount('amap', connectors.amap)
    fibers[0].succeed(['maps_geo'])
    await delay(0)
    const before = manager.list(connectors)[0].tools

    const remounting = manager.remount('amap', connectors.amap)
    await waitFor(() => fibers.length === 2)
    expect(fibers[0].disposed).toBe(true)
    fibers[1].succeed(['maps_geo'])
    const after = await remounting

    expect(after.status).toBe('connected')
    expect(after.tools).toEqual(before)
    expect(after.generation).toBeGreaterThan(1)
  })

  it('reconciles disabled, removed, new and changed connectors independently', async () => {
    const { manager, fibers, mountedConfigs } = fixture({ autoStart: true })
    const amap = connector('amap')
    const baidu = connector('baidu-map')
    await manager.reconcile({ amap, baidu })
    await delay(0)
    await manager.reconcile({ amap, baidu })
    expect(mountedConfigs).toHaveLength(2)

    const changedAmap = {
      ...amap,
      remote: { type: 'streamable-http', url: 'https://example.com/amap/v2/mcp' },
    }
    const notion = connector('notion')
    await manager.reconcile({ amap: changedAmap, notion })
    await delay(0)

    expect(fibers[0].disposed).toBe(true)
    expect(fibers[1].disposed).toBe(true)
    expect(mountedConfigs).toHaveLength(4)
    expect(mountedConfigs.slice(2).map(config => config.serverName).sort()).toEqual(['amap', 'notion'])
    expect(manager.list({ amap: changedAmap, notion }).every(item => item.status === 'connected')).toBe(true)

    await manager.reconcile({ amap: { ...changedAmap, enabled: false }, notion })
    expect(manager.list({ amap: { ...changedAmap, enabled: false }, notion })
      .find(item => item.id === 'amap').status).toBe('disabled')
    expect(manager.list({ amap: { ...changedAmap, enabled: false }, notion })
      .find(item => item.id === 'notion').status).toBe('connected')

    const restrictedNotion = { ...notion, toolPolicy: { readOnly: true } }
    await manager.reconcile({ amap: { ...changedAmap, enabled: false }, notion: restrictedNotion })
    await delay(0)
    expect(fibers[3].disposed).toBe(true)
    expect(mountedConfigs).toHaveLength(5)
    expect(mountedConfigs[4].serverName).toBe('notion')
  })

  it('combines probe health and registry availability into connector status', async () => {
    const healthy = fixture({ autoStart: true })
    const connectors = { amap: connector('amap') }
    await healthy.manager.reconcile(connectors)
    await delay(0)
    expect(healthy.manager.list(connectors, {
      amap: { ok: false, error: 'upstream returned 401' },
    })[0]).toMatchObject({ status: 'failed', error: 'upstream returned 401' })

    const unavailable = fixture({ autoStart: true, registryUnavailable: true })
    await unavailable.manager.reconcile(connectors)
    await delay(0)
    expect(unavailable.manager.list(connectors)[0]).toMatchObject({
      status: 'failed',
      error: 'DSH tool registry is unavailable',
      tools: [],
    })

    const threwUnavailable = fixture({
      autoStart: true,
      toolsRegistry: {
        getAll: () => {
          throw Object.assign(new Error('unavailable'), { code: 'TOOL_REGISTRY_UNAVAILABLE' })
        },
      },
    })
    await threwUnavailable.manager.reconcile(connectors)
    await delay(0)
    expect(threwUnavailable.manager.list(connectors)[0]).toMatchObject({
      status: 'failed',
      error: 'DSH tool registry is unavailable',
      tools: [],
    })
  })

  it('detects on-demand capability and gracefully falls back to eager on DSH 0.2.x', async () => {
    expect(supportsOnDemandToolLoading(bundledMcpClient)).toBe(false)
    expect(supportsOnDemandToolLoading({})).toBe(false)
    const mockConfigCapable = {
      Config: (input: Record<string, unknown>) => ({
        toolLoading: input.toolLoading ?? 'eager',
        ...input,
      }),
    }
    expect(supportsOnDemandToolLoading(mockConfigCapable)).toBe(true)

    const fallback = fixture({ autoStart: true, mcpClient: bundledMcpClient })
    const onDemandAmap = { ...connector('amap'), toolLoading: 'on-demand' as const }
    await fallback.manager.mount('amap', onDemandAmap)
    await delay(0)
    expect(fallback.mountedConfigs[0]).not.toHaveProperty('toolLoading')
    expect(fallback.manager.list({ amap: onDemandAmap })[0]).toMatchObject({
      toolLoading: 'on-demand',
      effectiveToolLoading: 'eager',
      onDemandSupported: false,
    })

    const supported = fixture({ autoStart: true, mcpClient: mockConfigCapable })
    await supported.manager.mount('amap', onDemandAmap)
    await delay(0)
    expect(supported.mountedConfigs[0]).toMatchObject({ toolLoading: 'on-demand' })
    expect(supported.manager.list({ amap: onDemandAmap })[0]).toMatchObject({
      toolLoading: 'on-demand',
      effectiveToolLoading: 'on-demand',
      onDemandSupported: true,
    })

    await supported.manager.reconcile({ amap: connector('amap') })
    await delay(0)
    expect(supported.fibers[0].disposed).toBe(true)
    expect(supported.mountedConfigs[1]).not.toHaveProperty('toolLoading')

    // Prototype keys on probes map must not bleed into deriveConnectorStatus
    const protoSnapshots = supported.manager.list({ constructor: connector('constructor') }, {})
    expect(protoSnapshots[0].status).toBe('connecting')
  })

  it('reconnects automatically with bounded backoff after transient startup failures', async () => {
    let clock = Date.parse('2026-12-19T00:00:00.000Z')
    const { manager, fibers } = fixture({
      now: () => new Date(clock),
      retryPolicy: { maxAttempts: 3, baseDelayMs: 20, maxDelayMs: 80, jitterRatio: 0 },
    })
    const connectors = { amap: connector('amap') }
    await manager.reconcile(connectors)
    fibers[0].fail(new Error('fetch failed: connect ECONNREFUSED 127.0.0.1:4444'))
    await delay(0)

    const scheduled = manager.list(connectors)[0]
    expect(scheduled).toMatchObject({
      status: 'failed',
      errorCode: 'upstream-unreachable',
      reconnect: {
        attempt: 1,
        maxAttempts: 3,
        nextRetryAt: new Date(clock + 20).toISOString(),
        scheduled: true,
        exhausted: false,
      },
    })

    await waitFor(() => fibers.length === 2)
    expect(fibers[0].disposed).toBe(true)
    clock += 20
    fibers[1].fail(new Error('Error POSTing to endpoint (HTTP 503): Service Unavailable'))
    await delay(0)
    expect(manager.list(connectors)[0].reconnect).toMatchObject({
      attempt: 2,
      maxAttempts: 3,
      nextRetryAt: new Date(clock + 40).toISOString(),
      scheduled: true,
      exhausted: false,
    })

    await waitFor(() => fibers.length === 3)
    fibers[2].succeed(['maps_geo'])
    await delay(0)
    expect(manager.list(connectors)[0]).toMatchObject({
      status: 'connected',
      error: null,
      errorCode: null,
      reconnect: null,
      tools: ['mcp__amap__maps_geo'],
    })
    await manager.dispose()
  })

  it('stops retrying once maxAttempts is exhausted', async () => {
    const { manager, fibers } = fixture({
      retryPolicy: { maxAttempts: 2, baseDelayMs: 10, maxDelayMs: 20, jitterRatio: 0 },
    })
    const connectors = { amap: connector('amap') }
    await manager.reconcile(connectors)
    fibers[0].fail(new Error('ETIMEDOUT'))
    await waitFor(() => fibers.length === 2)
    fibers[1].fail(new Error('ETIMEDOUT'))
    await waitFor(() => fibers.length === 3)
    fibers[2].fail(new Error('ETIMEDOUT'))
    await delay(40)

    expect(fibers).toHaveLength(3)
    expect(manager.list(connectors)[0]).toMatchObject({
      status: 'failed',
      errorCode: 'upstream-timeout',
      reconnect: {
        attempt: 2,
        maxAttempts: 2,
        nextRetryAt: null,
        scheduled: false,
        exhausted: true,
      },
    })
    await manager.dispose()
  })

  it('never schedules retries for non-retryable failures, manual remounts, or suppressed connectors', async () => {
    let allowRetry = false
    const { manager, fibers } = fixture({
      shouldRetry: () => allowRetry,
      retryPolicy: { maxAttempts: 2, baseDelayMs: 10, maxDelayMs: 20, jitterRatio: 0 },
    })
    const connectors = { amap: connector('amap'), baidu: connector('baidu') }
    await manager.reconcile(connectors)
    fibers[0].fail(new Error('fetch failed: ECONNREFUSED'))
    fibers[1].fail(new Error('Error POSTing to endpoint (HTTP 401): Unauthorized'))
    await delay(40)
    expect(fibers).toHaveLength(2)
    expect(manager.list(connectors)[0].reconnect).toBeNull()
    expect(manager.list(connectors)[1]).toMatchObject({ errorCode: 'upstream-auth-failed', reconnect: null })

    allowRetry = true
    const remount = manager.remount('amap', connectors.amap)
    await waitFor(() => fibers.length === 3)
    fibers[2].fail(new Error('fetch failed: ECONNREFUSED'))
    await remount
    await delay(40)
    expect(fibers).toHaveLength(3)
    expect(manager.list(connectors)[0].reconnect).toBeNull()
    await manager.dispose()
  })

  it('cancels pending reconnect timers on cancelRetry, unmount, and dispose', async () => {
    const { manager, fibers } = fixture({
      retryPolicy: { maxAttempts: 3, baseDelayMs: 25, maxDelayMs: 50, jitterRatio: 0 },
    })
    const connectors = { amap: connector('amap') }
    await manager.reconcile(connectors)
    fibers[0].fail(new Error('fetch failed: ECONNRESET'))
    await delay(0)
    expect(manager.list(connectors)[0].reconnect?.scheduled).toBe(true)

    manager.cancelRetry('amap')
    expect(manager.list(connectors)[0].reconnect).toBeNull()
    await delay(50)
    expect(fibers).toHaveLength(1)

    await manager.reconcile({ amap: { ...connectors.amap, remote: { type: 'streamable-http', url: 'https://example.com/v2/mcp' } } })
    await waitFor(() => fibers.length === 2)
    fibers[1].fail(new Error('fetch failed: ECONNRESET'))
    await delay(0)
    await manager.dispose()
    await delay(50)
    expect(fibers).toHaveLength(2)
  })

  it('validates retryPolicy bounds and masks errors when reauth is required', () => {
    expect(() => fixture({ retryPolicy: { maxAttempts: -1 } })).toThrow(RangeError)
    expect(() => fixture({ retryPolicy: { baseDelayMs: 0 } })).toThrow(RangeError)
    expect(() => fixture({ retryPolicy: { baseDelayMs: 50, maxDelayMs: 10 } })).toThrow(RangeError)
    expect(() => fixture({ retryPolicy: { jitterRatio: 0.9 } })).toThrow(RangeError)

    const { manager } = fixture()
    const snapshot = manager.list({ amap: connector('amap') }, {}, new Set(['amap']))[0]
    expect(snapshot).toMatchObject({
      status: 'reauth-required',
      error: null,
      errorCode: 'oauth-reauth-required',
      reconnect: null,
    })
  })

  it('recovers gateway-observed error codes when SDK version negotiation strips the body', async () => {
    const fresh = fixture({
      now: () => new Date('2026-12-19T00:00:00.000Z'),
      retryPolicy: { maxAttempts: 2, baseDelayMs: 10, maxDelayMs: 20, jitterRatio: 0 },
      gatewayLastError: () => ({
        code: 'credential-missing',
        summary: 'Connector credential is missing',
        updatedAt: '2026-12-19T00:00:00.010Z',
      }),
    })
    await fresh.manager.reconcile({ amap: connector('amap') })
    fresh.fibers[0].fail(new Error('Version negotiation failed: the server requires authorization (HTTP 401)'))
    await delay(30)
    expect(fresh.fibers).toHaveLength(1)
    expect(fresh.manager.list({ amap: connector('amap') })[0]).toMatchObject({
      status: 'failed',
      errorCode: 'credential-missing',
      error: 'Connector credential is missing',
      reconnect: null,
    })

    const stale = fixture({
      now: () => new Date('2026-12-19T00:01:00.000Z'),
      gatewayLastError: () => ({
        code: 'credential-missing',
        summary: 'Old stale error',
        updatedAt: '2026-12-19T00:00:00.000Z',
      }),
    })
    await stale.manager.reconcile({ amap: connector('amap') })
    stale.fibers[0].fail(new Error('Version negotiation failed: the server requires authorization (HTTP 401)'))
    await delay(0)
    expect(stale.manager.list({ amap: connector('amap') })[0]).toMatchObject({
      status: 'failed',
      errorCode: 'upstream-auth-failed',
    })

    // Authoritative non-retryable gateway error (e.g. HTTP 404/TLS/tool-policy 502) blocks body spoofing.
    const spoofed = fixture({
      retryPolicy: { maxAttempts: 2, baseDelayMs: 10, maxDelayMs: 20, jitterRatio: 0 },
      gatewayErrorSeq: () => 5,
      gatewayLastError: () => ({
        seq: 6,
        code: null,
        retryable: false,
        summary: 'Upstream returned HTTP 404',
        updatedAt: '2026-12-19T00:00:00.000Z',
      }),
    })
    await spoofed.manager.reconcile({ amap: connector('amap') })
    spoofed.fibers[0].fail(new Error('Error POSTing to endpoint (HTTP 503): ECONNREFUSED serverName "amap" is already in use'))
    await delay(30)
    expect(spoofed.fibers).toHaveLength(1)
    expect(spoofed.manager.list({ amap: connector('amap') })[0]).toMatchObject({
      status: 'failed',
      errorCode: null,
      reconnect: null,
    })

    // Stale gateway error with seq <= startErrorSeq is ignored even with matching timestamp.
    const staleSeq = fixture({
      now: () => new Date('2026-12-19T00:00:00.000Z'),
      gatewayErrorSeq: () => 10,
      gatewayLastError: () => ({
        seq: 10,
        code: 'upstream-unreachable',
        retryable: true,
        summary: 'Stale error from prior mount',
        updatedAt: '2026-12-19T00:00:00.000Z',
      }),
    })
    await staleSeq.manager.reconcile({ amap: connector('amap') })
    staleSeq.fibers[0].fail(new Error('Error POSTing to endpoint (HTTP 401): Unauthorized'))
    await delay(0)
    expect(staleSeq.manager.list({ amap: connector('amap') })[0]).toMatchObject({
      status: 'failed',
      errorCode: 'upstream-auth-failed',
      reconnect: null,
    })

    await fresh.manager.dispose()
    await stale.manager.dispose()
    await spoofed.manager.dispose()
    await staleSeq.manager.dispose()
  })
})

function connector(id) {
  return {
    catalogRevision: '2026-11-03.1',
    remote: { type: 'streamable-http', url: `https://example.com/${id}/mcp` },
    auth: {
      type: 'api-key', in: 'header', name: 'ak',
      label: { zh: 'Key', en: 'Key' }, helpUrl: 'https://example.com/key',
    },
    enabled: true,
    addedAt: '2026-11-03T08:00:00.000Z',
  }
}

async function waitFor(predicate) {
  for (let attempt = 0; attempt < 50; attempt++) {
    if (predicate()) return
    await delay(5)
  }
  throw new Error('Timed out waiting for fake mount')
}
