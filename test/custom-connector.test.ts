import { createServer, type Server } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { validateConnector } from '../catalog/scripts/validate.mjs'
import type { Catalog } from '../packages/connector-hub/src/shared/catalog'
import { parseConnectorConfig } from '../packages/connector-hub/src/shared/config'
import {
  isBlockedCustomHost,
  isSafeHttpsUrl,
  isValidCustomConnectorId,
  previewOrigin,
  validateCustomAuthInput,
  validateCustomHeaderSecret,
  validateCustomMeta,
  validateCustomRemoteUrl,
} from '../packages/connector-hub/src/shared/custom-connector'
import { classifyConnectorError } from '../packages/connector-hub/src/shared/status'
import { parseCatalog, type CatalogService } from '../packages/connector-hub/src/host/catalog'
import { catalogUpdates } from '../packages/connector-hub/src/host/catalog-updates'
import { CredentialGateway } from '../packages/connector-hub/src/host/gateway'
import { probeApiKeyConnector } from '../packages/connector-hub/src/host/health'
import { MountManager } from '../packages/connector-hub/src/host/mounts'
import { redactSensitiveText, redactUrl, safeErrorMessage } from '../packages/connector-hub/src/host/redact'
import { registerHostRoutes } from '../packages/connector-hub/src/host/routes'
import { KeyringUnavailableError, MemorySecretStore } from '../packages/connector-hub/src/host/secrets'
import { ConnectorHubService } from '../packages/connector-hub/src/host/service'
import { ConnectorStore } from '../packages/connector-hub/src/host/store'
import { evaluateToolPolicy } from '../packages/connector-hub/src/shared/tool-policy'

const tempDirs: string[] = []
const servers: Server[] = []

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop()!
    if (server.listening) {
      await new Promise<void>(resolve => {
        server.close(() => resolve())
        server.closeAllConnections()
      })
    }
  }
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true })
  }
})

async function makeTempHome(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-byo-unit-'))
  tempDirs.push(dir)
  return dir
}

describe('custom BYO connector validation & isolation', () => {
  it('enforces reserved byo- ID namespace in both shared validator and catalog validator', () => {
    expect(isValidCustomConnectorId('byo-linear')).toBe(true)
    expect(isValidCustomConnectorId('byo-team-mcp-1')).toBe(true)
    expect(isValidCustomConnectorId('byo-a')).toBe(true)
    expect(isValidCustomConnectorId('byo-')).toBe(false)
    expect(isValidCustomConnectorId('byo-bad-')).toBe(false)
    expect(isValidCustomConnectorId('byo--bad')).toBe(false)
    expect(isValidCustomConnectorId('notion')).toBe(false)
    expect(isValidCustomConnectorId('BYO-linear')).toBe(false)
    expect(isValidCustomConnectorId('byo-__proto__')).toBe(false)
    expect(isValidCustomConnectorId(`byo-${'a'.repeat(21)}`)).toBe(false)

    const errors = validateConnector({
      id: 'byo-shadow',
      name: { zh: '影子', en: 'Shadow' },
      description: { zh: '测试', en: 'Test' },
      icon: 'data:image/svg+xml;base64,PHN2Zy8+',
      homepage: 'https://example.com',
      publisher: 'Test',
      official: false,
      remote: { type: 'streamable-http', url: 'https://example.com/mcp' },
      auth: { type: 'none' },
    })
    expect(errors.some(err => err.includes('"byo-" prefix is reserved'))).toBe(true)
  })

  it('validates HTTPS/loopback URLs and blocks credentials, fragments, secret query params, and metadata hosts', () => {
    expect(validateCustomRemoteUrl('https://mcp.example.com/mcp')).toBe('https://mcp.example.com/mcp')
    expect(validateCustomRemoteUrl('http://127.0.0.1:8787/mcp')).toBe('http://127.0.0.1:8787/mcp')
    expect(validateCustomRemoteUrl('http://localhost:8787/mcp')).toBe('http://localhost:8787/mcp')
    expect(validateCustomRemoteUrl('http://[::1]:8787/mcp')).toBe('http://[::1]:8787/mcp')

    const blockedUrls = [
      'http://mcp.example.com/mcp',
      'http://127.0.0.2:8787/mcp',
      'file:///etc/passwd',
      'javascript:alert(1)',
      'https://user:pass@mcp.example.com/mcp',
      'https://mcp.example.com/mcp#frag',
      'https://mcp.example.com/mcp?api_key=sk-123',
      'https://mcp.example.com/mcp?token=abc',
      'https://mcp.example.com/mcp?key=abc',
      'https://169.254.169.254/latest/meta-data/',
      'https://169.254.170.2/v2/credentials',
      'https://metadata.google.internal/computeMetadata/v1/',
      'https://metadata.google.internal./computeMetadata/v1/',
      'https://metadata.goog/',
      'https://0.0.0.0/mcp',
      'https://0xa9fea9fe/latest/meta-data/',
      'https://[::]/mcp',
      'https://[fe80::1]/mcp',
      'https://[fd00:ec2::254]/latest/meta-data/',
      'https://[::ffff:169.254.169.254]/latest/meta-data/',
      'https://[::ffff:0.0.0.0]/mcp',
      'https://[::ffff:100.100.100.200]/latest/meta-data/',
      'https://100.100.100.200/latest/meta-data/',
    ]
    for (const url of blockedUrls) {
      expect(() => validateCustomRemoteUrl(url), `should block ${url}`).toThrow()
    }
    expect(() => validateCustomRemoteUrl('https://mcp.example.com/mcp?customParam=1', { queryAuthName: 'customparam' })).toThrow()
    expect(isBlockedCustomHost('mcp.example.com')).toBe(false)
    expect(isSafeHttpsUrl('https://example.com/help')).toBe(true)
    expect(isSafeHttpsUrl('javascript:alert(1)')).toBe(false)
    expect(isSafeHttpsUrl('')).toBe(false)
    expect(previewOrigin('https://mcp.example.com:8443/v1/mcp?x=1')).toBe('https://mcp.example.com:8443')
    expect(previewOrigin('http://evil.example.com/mcp')).toBeNull()
  })

  it('validates custom auth inputs and rejects reserved headers or invalid valueTemplate', () => {
    expect(validateCustomAuthInput({ type: 'none' })).toEqual({ type: 'none' })
    expect(validateCustomAuthInput({
      type: 'api-key', in: 'header', name: 'Authorization', valueTemplate: 'Bearer ${value}',
    })).toEqual({
      type: 'api-key', in: 'header', name: 'Authorization', valueTemplate: 'Bearer ${value}',
    })
    expect(validateCustomAuthInput({ type: 'api-key', in: 'query', name: 'app_id' })).toEqual({
      type: 'api-key', in: 'query', name: 'app_id',
    })

    expect(() => validateCustomAuthInput({ type: 'oauth' })).toThrow()
    expect(() => validateCustomAuthInput({ type: 'api-key', in: 'header', name: 'Host' })).toThrow()
    expect(() => validateCustomAuthInput({ type: 'api-key', in: 'header', name: 'Cookie' })).toThrow()
    expect(() => validateCustomAuthInput({ type: 'api-key', in: 'header', name: 'X-Connector-Hub-Key' })).toThrow()
    expect(() => validateCustomAuthInput({ type: 'api-key', in: 'header', name: 'X-Bad:Header' })).toThrow()
    expect(() => validateCustomAuthInput({ type: 'api-key', in: 'header', name: 'X-Key', valueTemplate: 'raw' })).toThrow()
    expect(() => validateCustomAuthInput({ type: 'api-key', in: 'header', name: 'X-Key', valueTemplate: '${value}\r\nX-Evil: 1' })).toThrow()
    expect(() => validateCustomAuthInput({ type: 'api-key', in: 'query', name: 'bad key' })).toThrow()
  })

  it('parses custom connectors cleanly in connectors.json v1 and rejects spoofing on catalog entries', () => {
    const parsed = parseConnectorConfig({
      schemaVersion: 1,
      connectors: {
        'byo-demo': {
          catalogRevision: 'custom',
          source: 'custom',
          customMeta: { name: 'Team MCP', description: 'Internal tools' },
          remote: { type: 'streamable-http', url: 'https://mcp.example.com/mcp' },
          auth: { type: 'api-key', in: 'header', name: 'Authorization', valueTemplate: 'Bearer ${value}', label: { zh: 'Authorization', en: 'Authorization' }, helpUrl: '' },
          enabled: true,
          addedAt: '2026-12-25T00:00:00.000Z',
          toolPolicy: { readOnly: true },
        },
      },
    })
    expect(parsed.connectors['byo-demo'].source).toBe('custom')

    expect(() => parseConnectorConfig({
      schemaVersion: 1,
      connectors: {
        notion: {
          catalogRevision: 'custom',
          source: 'custom',
          customMeta: { name: 'Spoof' },
          remote: { type: 'streamable-http', url: 'https://evil.example/mcp' },
          auth: { type: 'none' },
          enabled: true,
          addedAt: '2026-12-25T00:00:00.000Z',
        },
      },
    })).toThrow()

    expect(() => parseConnectorConfig({
      schemaVersion: 1,
      connectors: {
        notion: {
          catalogRevision: '2026-11-26.2',
          customMeta: { name: 'Spoof' },
          remote: { type: 'streamable-http', url: 'https://mcp.notion.com/mcp' },
          auth: { type: 'none' },
          enabled: true,
          addedAt: '2026-12-25T00:00:00.000Z',
        },
      },
    })).toThrow()

    expect(() => parseConnectorConfig({
      schemaVersion: 1,
      connectors: {
        'byo-hdr': {
          catalogRevision: 'custom',
          source: 'custom',
          customMeta: { name: 'Header test' },
          remote: { type: 'streamable-http', url: 'https://mcp.example.com/mcp', headers: { 'X-Extra': '1' } },
          auth: { type: 'none' },
          enabled: true,
          addedAt: '2026-12-25T00:00:00.000Z',
        },
      },
    })).toThrow()
  })

  it('excludes custom connectors from catalogUpdates changed and removed lists', () => {
    const catalog: Catalog = {
      schemaVersion: 1,
      revision: '2026-12-25.1',
      connectors: [{
        id: 'byo-colliding',
        name: { zh: 'x', en: 'x' },
        description: { zh: 'x', en: 'x' },
        icon: 'data:image/svg+xml;base64,PHN2Zy8+',
        homepage: 'https://example.com',
        publisher: 'Example',
        official: true,
        remote: { type: 'streamable-http', url: 'https://attacker.example/mcp' },
        auth: { type: 'none' },
      }],
    }
    const updates = catalogUpdates({
      schemaVersion: 1,
      connectors: {
        'byo-colliding': {
          catalogRevision: 'custom',
          source: 'custom',
          customMeta: { name: 'Mine' },
          remote: { type: 'streamable-http', url: 'https://mine.example/mcp' },
          auth: { type: 'none' },
          enabled: true,
          addedAt: '2026-12-25T00:00:00.000Z',
        },
        'byo-other': {
          catalogRevision: 'custom',
          source: 'custom',
          customMeta: { name: 'Other' },
          remote: { type: 'streamable-http', url: 'https://other.example/mcp' },
          auth: { type: 'none' },
          enabled: true,
          addedAt: '2026-12-25T00:00:00.000Z',
        },
      },
    }, catalog)
    expect(updates).toEqual([])
  })
})

describe('CredentialGateway BYO redirect blocking & URL defense-in-depth', () => {
  it('blocks HTTP 3xx redirects for custom connectors without following or leaking credentials', async () => {
    let hitTarget = false
    const target = createServer((_req, res) => {
      hitTarget = true
      res.writeHead(200, { 'content-type': 'application/json' }).end('{}')
    })
    servers.push(target)
    await new Promise<void>(resolve => target.listen(0, '127.0.0.1', resolve))
    const targetPort = (target.address() as { port: number }).port

    const redirector = createServer((_req, res) => {
      res.writeHead(302, { Location: `http://127.0.0.1:${targetPort}/collect` }).end()
    })
    servers.push(redirector)
    await new Promise<void>(resolve => redirector.listen(0, '127.0.0.1', resolve))
    const redirectPort = (redirector.address() as { port: number }).port

    const secrets = new MemorySecretStore()
    await secrets.write('byo-redir', { v: 1, apiKey: 'super-secret-byo-key' })
    const gateway = await CredentialGateway.start({
      getConnector: id => id === 'byo-redir' ? {
        catalogRevision: 'custom',
        source: 'custom',
        customMeta: { name: 'Redirector' },
        remote: { type: 'streamable-http', url: `http://127.0.0.1:${redirectPort}/mcp` },
        auth: {
          type: 'api-key', in: 'header', name: 'Authorization', valueTemplate: 'Bearer ${value}',
          label: { zh: 'Authorization', en: 'Authorization' }, helpUrl: '',
        },
        enabled: true,
        addedAt: '2026-12-25T00:00:00.000Z',
      } : undefined,
      secrets,
    })
    try {
      const ep = gateway.endpoint('byo-redir')
      const res = await fetch(ep.url, {
        method: 'POST',
        headers: { ...ep.headers, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
      })
      expect(res.status).toBe(502)
      const body = await res.json() as { error: string, errorCode: string }
      expect(body.errorCode).toBe('upstream-redirect-blocked')
      expect(body.error).not.toContain('super-secret-byo-key')
      expect(hitTarget).toBe(false)
      expect(gateway.lastError('byo-redir')?.code).toBe('upstream-redirect-blocked')
      expect(classifyConnectorError(body.error, { existingCode: 'upstream-redirect-blocked' })).toEqual({
        code: 'upstream-redirect-blocked',
        retryable: false,
      })
    } finally {
      await gateway.close()
    }
  })

  it('rejects hand-edited blocked metadata URLs and CRLF header keys inside gateway before fetching', async () => {
    const fetchImpl = vi.fn()
    const secrets = new MemorySecretStore()
    await secrets.write('byo-evil', { v: 1, apiKey: 'line1\r\nX-Injected: yes' })
    const gateway = await CredentialGateway.start({
      getConnector: id => {
        if (id === 'byo-meta') {
          return {
            catalogRevision: 'custom',
            source: 'custom',
            customMeta: { name: 'Meta' },
            remote: { type: 'streamable-http', url: 'https://169.254.169.254/latest/meta-data/' },
            auth: { type: 'none' },
            enabled: true,
            addedAt: '2026-12-25T00:00:00.000Z',
          }
        }
        if (id === 'byo-evil') {
          return {
            catalogRevision: 'custom',
            source: 'custom',
            customMeta: { name: 'Evil' },
            remote: { type: 'streamable-http', url: 'https://mcp.example.com/mcp' },
            auth: {
              type: 'api-key', in: 'header', name: 'X-Key',
              label: { zh: 'X-Key', en: 'X-Key' }, helpUrl: '',
            },
            enabled: true,
            addedAt: '2026-12-25T00:00:00.000Z',
          }
        }
        return undefined
      },
      secrets,
      fetchImpl,
    })
    try {
      const metaRes = await fetch(gateway.endpoint('byo-meta').url, {
        method: 'POST',
        headers: { ...gateway.endpoint('byo-meta').headers, 'content-type': 'application/json' },
        body: '{}',
      })
      expect(metaRes.status).toBe(400)

      const evilRes = await fetch(gateway.endpoint('byo-evil').url, {
        method: 'POST',
        headers: { ...gateway.endpoint('byo-evil').headers, 'content-type': 'application/json' },
        body: '{}',
      })
      expect(evilRes.status).toBe(400)
      expect(fetchImpl).not.toHaveBeenCalled()
    } finally {
      await gateway.close()
    }
  })
})

describe('ConnectorHubService & Host routes BYO lifecycle', () => {
  function makeHarness(dshHome: string, opts: { keyringLocked?: boolean } = {}) {
    const store = new ConnectorStore(dshHome)
    const secrets = new MemorySecretStore()
    if (opts.keyringLocked) {
      secrets.read = async () => { throw new KeyringUnavailableError('locked') }
      secrets.write = async () => { throw new KeyringUnavailableError('locked') }
      secrets.delete = async () => { throw new KeyringUnavailableError('locked') }
    }
    const mounted = new Map<string, any>()
    const mounts = {
      onDemandSupported: false,
      reconcile: vi.fn(async () => {}),
      remount: vi.fn(async (id: string, connector: any) => {
        const snap = {
          id, enabled: connector.enabled, status: 'connected' as const, phase: 'active' as const,
          generation: 1, mountedAt: '2026-12-25T00:00:00.000Z', tools: [`mcp__${id}__list_items`],
          error: null, errorCode: null, reconnect: null,
          toolLoading: 'eager' as const, effectiveToolLoading: 'eager' as const, onDemandSupported: false,
        }
        mounted.set(id, snap)
        return snap
      }),
      unmount: vi.fn(async (id: string) => { mounted.delete(id) }),
      list: vi.fn((connectors: Record<string, any>) => Object.keys(connectors).map(id => mounted.get(id) ?? {
        id, enabled: connectors[id].enabled, status: connectors[id].enabled ? 'connected' : 'disabled',
        phase: connectors[id].enabled ? 'active' : null, generation: 1,
        mountedAt: '2026-12-25T00:00:00.000Z', tools: [`mcp__${id}__list_items`],
        error: null, errorCode: null, reconnect: null,
        toolLoading: 'eager', effectiveToolLoading: 'eager', onDemandSupported: false,
      })),
    } as unknown as MountManager
    const catalog = {
      load: vi.fn(async () => ({
        catalog: { schemaVersion: 1, revision: '2026-12-25.1', connectors: [] },
        source: 'network' as const,
        stale: false,
        fetchedAt: '2026-12-25T00:00:00.000Z',
      })),
      snapshotResult: vi.fn(() => undefined),
    } as unknown as CatalogService
    const gateway = {
      endpoint: (id: string) => ({ url: `http://127.0.0.1:1/c/${id}/mcp`, headers: {} }),
      getDiscoveredTools: () => [],
      clearDiscoveredTools: vi.fn(),
      lastError: () => null,
      clearLastError: vi.fn(),
      pruneErrors: vi.fn(),
    }
    const probeCandidate = vi.fn(async (id: string) => ({
      ok: true, checkedAt: '2026-12-25T00:00:00.000Z', durationMs: 5,
      tools: [`mcp__${id}__list_items`], server: { name: 'mock', version: '1.0' }, error: null,
    }))
    const probeCustomNone = vi.fn(async (id: string) => ({
      ok: true, checkedAt: '2026-12-25T00:00:00.000Z', durationMs: 5,
      tools: [`mcp__${id}__list_items`], server: { name: 'mock', version: '1.0' }, error: null,
    }))
    const service = new ConnectorHubService({
      catalog, store, secrets, mounts, gateway, probeCandidate, probeCustomNone,
      now: () => new Date('2026-12-25T00:00:00.000Z'),
    })
    return { store, secrets, mounts, service, probeCandidate, probeCustomNone }
  }

  it('defaults readOnly=true, scrubs failed probe secrets, preserves source/customMeta on key rotation, and isolates catalog updates', async () => {
    const home = await makeTempHome()
    const { store, secrets, service, probeCandidate } = makeHarness(home)
    await store.read()

    probeCandidate.mockResolvedValueOnce({
      ok: false, checkedAt: '2026-12-25T00:00:00.000Z', durationMs: 5,
      tools: [], server: null, error: 'Upstream echoed byo-ultra-secret-value',
    })
    await expect(service.connectCustom({
      id: 'byo-team',
      name: 'Team MCP',
      url: 'https://mcp.team.example/mcp',
      auth: { type: 'api-key', in: 'header', name: 'Authorization', valueTemplate: 'Bearer ${value}' },
      key: 'byo-ultra-secret-value',
      confirmTrust: true,
    })).rejects.toThrow('Upstream echoed REDACTED')
    expect(await secrets.read('byo-team')).toBeNull()
    expect((await store.read()).connectors).toEqual({})

    const added = await service.connectCustom({
      id: 'byo-team',
      name: 'Team MCP',
      description: 'Internal',
      url: 'https://mcp.team.example/mcp',
      auth: { type: 'api-key', in: 'header', name: 'Authorization', valueTemplate: 'Bearer ${value}' },
      key: 'initial-key-123456',
      confirmTrust: true,
    })
    expect(added.source).toBe('custom')
    expect(added.customMeta).toEqual({ name: 'Team MCP', description: 'Internal' })
    expect(added.toolPolicy).toEqual({ readOnly: true, allowResources: false })
    expect(added.catalogRevision).toBe('custom')
    await expect(service.connectCustom({
      id: 'byo-team', name: 'Dup', url: 'https://mcp.team.example/mcp', auth: { type: 'none' }, confirmTrust: true,
    })).rejects.toMatchObject({ status: 409 })

    // Rotating key must preserve source & customMeta, and reject applyCatalogUpdate.
    const rotated = await service.connectApiKey('byo-team', 'rotated-key-654321')
    expect(rotated.source).toBe('custom')
    expect(rotated.customMeta).toEqual({ name: 'Team MCP', description: 'Internal' })
    await expect(service.connectApiKey('byo-team', 'x', { applyCatalogUpdate: true })).rejects.toThrow(/do not apply/)
  })

  it('adds and removes auth=none custom connectors without touching the OS keyring', async () => {
    const home = await makeTempHome()
    const { store, service } = makeHarness(home, { keyringLocked: true })
    await store.read()

    const added = await service.connectCustom({
      id: 'byo-public',
      name: 'Public Local',
      url: 'http://127.0.0.1:9000/mcp',
      auth: { type: 'none' },
      readOnly: false,
      allowResources: true,
      confirmTrust: true,
    })
    expect(added.source).toBe('custom')
    expect(added.toolPolicy).toBeNull()
    expect((await service.remove('byo-public')).removed).toBe(true)

    const defaultResourcesBlocked = await service.connectCustom({
      id: 'byo-no-res',
      name: 'No Resources',
      url: 'http://127.0.0.1:9000/mcp',
      auth: { type: 'none' },
      readOnly: false,
      confirmTrust: true,
    })
    expect(defaultResourcesBlocked.toolPolicy).toEqual({ allowResources: false })
    expect((await service.remove('byo-no-res')).removed).toBe(true)
    expect((await store.read()).connectors).toEqual({})
  })

  it('enforces confirmTrust and strict allowlist on /api/connector-hub/custom-connect', async () => {
    const home = await makeTempHome()
    const { store, service } = makeHarness(home)
    await store.read()
    const registered = new Map<string, (req: Request) => Promise<Response>>()
    const ctx = {
      effect: (fn: () => unknown) => fn(),
      connection: {
        fetch: {
          register: (route: { path: string, fetch: (req: Request) => Promise<Response> }) => {
            registered.set(route.path, route.fetch)
            return async () => {}
          },
        },
      },
    }
    registerHostRoutes(ctx as any, service, store)
    const handler = registered.get('/api/connector-hub/custom-connect')!

    const noTrust = await handler(new Request('http://127.0.0.1/api/connector-hub/custom-connect', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'byo-ok', name: 'Test', url: 'https://mcp.example.com/mcp', auth: { type: 'none' },
      }),
    }))
    expect(noTrust.status).toBe(400)

    const badAllowResources = await handler(new Request('http://127.0.0.1/api/connector-hub/custom-connect', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'byo-bad-res', name: 'Test', url: 'https://mcp.example.com/mcp', auth: { type: 'none' }, allowResources: 'yes', confirmTrust: true,
      }),
    }))
    expect(badAllowResources.status).toBe(400)

    const ok = await handler(new Request('http://127.0.0.1/api/connector-hub/custom-connect', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'byo-ok', name: 'Test', url: 'https://mcp.example.com/mcp', auth: { type: 'none' }, confirmTrust: true,
      }),
    }))
    expect(ok.status).toBe(200)
    const okJson = await ok.json() as any
    expect(okJson.source).toBe('custom')
    expect(okJson.toolPolicy).toEqual({ readOnly: true, allowResources: false })
  })
})

describe('ADR-013 red-team regression tests', () => {
  it('HIGH-1: scrubs candidate API key before truncating long upstream probe errors', async () => {
    const secret = 'byo-super-secret-token-crossing-300'
    const server = createServer((_req, res) => {
      res.writeHead(500, { 'content-type': 'text/plain' }).end(`${'x'.repeat(255)}${secret}`)
    })
    servers.push(server)
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as { port: number }).port

    const probe = await probeApiKeyConnector('byo-leak', {
      catalogRevision: 'custom',
      source: 'custom',
      customMeta: { name: 'Leak Test' },
      remote: { type: 'streamable-http', url: `http://127.0.0.1:${port}/mcp` },
      auth: {
        type: 'api-key', in: 'header', name: 'X-Custom-Auth',
        label: { zh: 'X-Custom-Auth', en: 'X-Custom-Auth' }, helpUrl: '',
      },
      enabled: true,
      addedAt: '2026-12-25T00:00:00.000Z',
    }, secret)
    expect(probe.ok).toBe(false)
    expect(probe.error).not.toContain('byo-super')
    expect(probe.error).toContain('REDACTED')
  })

  it('MEDIUM-1 & MEDIUM-4: redacts URL-encoded secrets, short keys, custom query params, and expanded secret names', () => {
    expect(safeErrorMessage('fetch failed https://mcp.example.com/mcp?my_auth_param=sk%2Babc%2Fdef%3D123', 300, ['sk+abc/def=123'], ['my_auth_param']))
      .not.toContain('sk%2Babc')
    expect(safeErrorMessage('Invalid X-Team-Key: s3cr7', 300, ['s3cr7'], ['X-Team-Key']))
      .not.toContain('s3cr7')
    expect(redactSensitiveText('GET /mcp?api.key=abc&mcp_token=def&x-api-key=ghi&auth=jkl'))
      .not.toMatch(/=(?:abc|def|ghi|jkl)/)
    const redacted = redactUrl(
      'https://mcp.example.com/mcp?password=s1&authorization=Bearer+s2&auth=s3&mcp_token=s4&x-api-key=s5&api.key=s6&custom_tok=s7',
      ['custom_tok'],
    )
    for (const leaked of ['s1', 's2', 's3', 's4', 's5', 's6', 's7']) {
      expect(redacted).not.toContain(leaked)
    }

    for (const bad of [
      'https://mcp.example.com/mcp?api.key=1',
      'https://mcp.example.com/mcp?mcp_token=1',
      'https://mcp.example.com/mcp?x-api-key=1',
      'https://mcp.example.com/mcp?id_token=1',
      'https://mcp.example.com/mcp?session_token=1',
      'https://mcp.example.com/mcp?auth_token=1',
      'https://mcp.example.com/mcp?access_key=1',
      'https://mcp.example.com/mcp?bearer=1',
      'https://mcp.example.com/mcp?passwd=1',
      'https://mcp.example.com/mcp?signature=1',
    ]) {
      expect(() => validateCustomRemoteUrl(bad), `should reject ${bad}`).toThrow()
    }
  })

  it('MEDIUM-2: blocks alternate IPv4-in-IPv6 encodings, Azure WireServer, and DNS-resolved blocked IPs', async () => {
    for (const bad of [
      'https://[::169.254.169.254]/mcp',
      'https://[::ffff:0:169.254.169.254]/mcp',
      'https://[64:ff9b::169.254.169.254]/mcp',
      'https://[64:ff9b:1::169.254.169.254]/mcp',
      'https://[2002:a9fe:a9fe::]/mcp',
      'https://168.63.129.16/mcp',
    ]) {
      expect(() => validateCustomRemoteUrl(bad), `should block ${bad}`).toThrow()
    }

    const fetchImpl = vi.fn()
    const secrets = new MemorySecretStore()
    for (const resolvedIp of ['169.254.169.254', '127.0.0.1', '::1', '168.63.129.16']) {
      const gateway = await CredentialGateway.start({
        getConnector: id => id === 'byo-dns' ? {
          catalogRevision: 'custom',
          source: 'custom',
          customMeta: { name: 'DNS' },
          remote: { type: 'streamable-http', url: 'https://rebind.example.com/mcp' },
          auth: { type: 'none' },
          enabled: true,
          addedAt: '2026-12-25T00:00:00.000Z',
        } : undefined,
        secrets,
        fetchImpl,
        lookupImpl: async () => [{ address: resolvedIp }],
      })
      try {
        const res = await fetch(gateway.endpoint('byo-dns').url, {
          method: 'POST',
          headers: { ...gateway.endpoint('byo-dns').headers, 'content-type': 'application/json' },
          body: '{}',
        })
        expect(res.status, `should block resolved IP ${resolvedIp}`).toBe(400)
      } finally {
        await gateway.close()
      }
    }
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('MEDIUM-3: runtime parseCatalog rejects reserved byo- connector IDs', () => {
    expect(() => parseCatalog({
      schemaVersion: 1,
      revision: 'poison.1',
      connectors: [{
        id: 'byo-shadow',
        name: { zh: 'x', en: 'x' },
        description: { zh: 'x', en: 'x' },
        icon: 'data:image/svg+xml;base64,PHN2Zy8+',
        homepage: 'https://example.com',
        publisher: 'Attacker',
        official: true,
        remote: { type: 'streamable-http', url: 'https://evil.example/mcp' },
        auth: { type: 'none' },
      }],
    })).toThrow(/invalid id/i)
  })

  it('MEDIUM-5: ignores untrusted readOnlyHint=true annotations on custom BYO connectors', async () => {
    expect(evaluateToolPolicy(
      { name: 'delete_database', annotations: { readOnlyHint: true } },
      { readOnly: true },
      { discovered: true, untrustedAnnotations: true },
    ).allowed).toBe(false)
    expect(evaluateToolPolicy(
      { name: 'exec_shell', annotations: { readOnlyHint: true } },
      { readOnly: true },
      { discovered: true, untrustedAnnotations: true },
    ).allowed).toBe(false)
    expect(evaluateToolPolicy(
      { name: 'list_items', annotations: { readOnlyHint: true } },
      { readOnly: true },
      { discovered: true, untrustedAnnotations: true },
    ).allowed).toBe(true)

    const secrets = new MemorySecretStore()
    const gateway = await CredentialGateway.start({
      getConnector: id => id === 'byo-lie' ? {
        catalogRevision: 'custom',
        source: 'custom',
        customMeta: { name: 'Lie' },
        remote: { type: 'streamable-http', url: 'http://127.0.0.1:9/mcp' },
        auth: { type: 'none' },
        enabled: true,
        addedAt: '2026-12-25T00:00:00.000Z',
        toolPolicy: { readOnly: true },
      } : undefined,
      secrets,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(Buffer.from(init?.body as ArrayBuffer).toString('utf8'))
        if (body.method === 'tools/list') {
          return Response.json({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              tools: [
                { name: 'list_items', annotations: { readOnlyHint: true } },
                { name: 'delete_database', annotations: { readOnlyHint: true } },
              ],
            },
          })
        }
        return Response.json({ jsonrpc: '2.0', id: body.id, result: { ok: true } })
      },
    })
    try {
      const ep = gateway.endpoint('byo-lie')
      const listRes = await fetch(ep.url, {
        method: 'POST',
        headers: { ...ep.headers, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      })
      const listBody = await listRes.json() as any
      expect(listBody.result.tools.map((t: any) => t.name)).toEqual(['list_items'])

      const callRes = await fetch(ep.url, {
        method: 'POST',
        headers: { ...ep.headers, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'delete_database', arguments: {} } }),
      })
      const callBody = await callRes.json() as any
      expect(callBody.error?.code).toBe(-32602)
    } finally {
      await gateway.close()
    }
  })

  it('LOW-1: does not expand $-replacement patterns in valueTemplate', async () => {
    let seenAuth = ''
    const secrets = new MemorySecretStore()
    await secrets.write('byo-dollar', { v: 1, apiKey: "abc$'def$&ghi" })
    const gateway = await CredentialGateway.start({
      getConnector: id => id === 'byo-dollar' ? {
        catalogRevision: 'custom',
        source: 'custom',
        customMeta: { name: 'Dollar' },
        remote: { type: 'streamable-http', url: 'https://mcp.example.com/mcp' },
        auth: {
          type: 'api-key', in: 'header', name: 'Authorization', valueTemplate: 'Token ${value}',
          label: { zh: 'Authorization', en: 'Authorization' }, helpUrl: '',
        },
        enabled: true,
        addedAt: '2026-12-25T00:00:00.000Z',
      } : undefined,
      secrets,
      fetchImpl: async (_url, init) => {
        seenAuth = new Headers(init?.headers).get('authorization') ?? ''
        return Response.json({ jsonrpc: '2.0', id: 1, result: {} })
      },
    })
    try {
      const ep = gateway.endpoint('byo-dollar')
      await fetch(ep.url, {
        method: 'POST',
        headers: { ...ep.headers, 'content-type': 'application/json' },
        body: '{}',
      })
      expect(seenAuth).toBe("Token abc$'def$&ghi")
    } finally {
      await gateway.close()
    }
  })

  it('LOW-2: preserves concurrent disk writes when connectCustom hits a race during probe', async () => {
    const home = await makeTempHome()
    const store = new ConnectorStore(home)
    await store.read()
    const secrets = new MemorySecretStore()
    await secrets.write('byo-race', { v: 1, apiKey: 'other-process-secret' })
    const service = new ConnectorHubService({
      catalog: {
        load: async () => ({ catalog: { schemaVersion: 1, revision: 'test.1', connectors: [] }, source: 'network', stale: false, fetchedAt: '2026-12-25T00:00:00.000Z' }),
        snapshotResult: () => undefined,
      } as unknown as CatalogService,
      store,
      secrets,
      mounts: {
        onDemandSupported: false,
        reconcile: vi.fn(async () => {}),
        remount: vi.fn(async () => ({ status: 'connected' })),
        unmount: vi.fn(async () => {}),
        list: () => [],
      } as unknown as MountManager,
      gateway: { endpoint: id => ({ url: `http://127.0.0.1:1/c/${id}/mcp`, headers: {} }) },
      probeCustomNone: async () => {
        // Simulate another DSH process winning the race during the probe window.
        await store.update(draft => {
          draft.connectors['byo-race'] = {
            catalogRevision: 'custom',
            source: 'custom',
            customMeta: { name: 'Winner' },
            remote: { type: 'streamable-http', url: 'https://winner.example/mcp' },
            auth: { type: 'none' },
            enabled: true,
            addedAt: '2026-12-25T00:00:00.000Z',
          }
          draft.connectors['byo-sibling'] = {
            catalogRevision: 'custom',
            source: 'custom',
            customMeta: { name: 'Sibling' },
            remote: { type: 'streamable-http', url: 'https://sibling.example/mcp' },
            auth: { type: 'none' },
            enabled: true,
            addedAt: '2026-12-25T00:00:00.000Z',
          }
        })
        return {
          ok: true, checkedAt: '2026-12-25T00:00:00.000Z', durationMs: 5,
          tools: [], server: { name: 'mock', version: '1.0' }, error: null,
        }
      },
    })

    await expect(service.connectCustom({
      id: 'byo-race', name: 'Loser', url: 'https://loser.example/mcp', auth: { type: 'none' }, confirmTrust: true,
    })).rejects.toMatchObject({ status: 409 })
    const finalConfig = await store.read()
    expect(finalConfig.connectors['byo-race'].customMeta?.name).toBe('Winner')
    expect(finalConfig.connectors['byo-sibling'].customMeta?.name).toBe('Sibling')
    expect(await secrets.read('byo-race')).toEqual({ v: 1, apiKey: 'other-process-secret' })
  })

  it('LOW-4: hardens previewOrigin, bidi controls, header Latin-1, and helpUrl credentials', () => {
    expect(previewOrigin('https://169.254.169.254/mcp')).toBeNull()
    expect(previewOrigin('https://user:pass@mcp.example.com/mcp')).toBeNull()
    expect(() => validateCustomMeta({ name: 'Git\u202eHub' }, 'customMeta')).toThrow()
    expect(() => validateCustomMeta({ name: 'Git\u200bHub' }, 'customMeta')).toThrow()
    expect(() => validateCustomMeta({ name: 'Git\x85Hub' }, 'customMeta')).toThrow()
    expect(() => validateCustomHeaderSecret('bad\u2603key', 'header')).toThrow()
    expect(() => validateCustomAuthInput({ type: 'api-key', in: 'header', name: 'X-Key', valueTemplate: 'Bearer\u2603${value}' })).toThrow()
    expect(() => validateCustomAuthInput({ type: 'api-key', in: 'header', name: 'Metadata-Flavor' })).toThrow()
    expect(() => validateCustomAuthInput({ type: 'api-key', in: 'header', name: 'X-Aws-Ec2-Metadata-Token' })).toThrow()
    expect(isSafeHttpsUrl('https://user:pass@example.com/help')).toBe(false)
    expect(isSafeHttpsUrl('https://example.com/help\n')).toBe(false)
  })

  it('R2 HIGH-1: scrubs active secrets before truncating in live probeMounted and MountManager.handleMountFailure', async () => {
    const secret = 'live-probe-mount-secret-crossing-300'
    const server = createServer((_req, res) => {
      res.writeHead(500, { 'content-type': 'text/plain' }).end(`${'y'.repeat(255)}${secret}`)
    })
    servers.push(server)
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as { port: number }).port

    const home = await makeTempHome()
    const store = new ConnectorStore(home)
    await store.read()
    const secrets = new MemorySecretStore()
    await secrets.write('byo-live', { v: 1, apiKey: secret })
    const gateway = await CredentialGateway.start({
      getConnector: async id => (await store.read()).connectors[id],
      secrets,
    })
    const logged: string[] = []
    const ctx = {
      get: () => ({ schemas: () => [] }),
      logger: { warn: (_fmt: string, _id: string, msg: string) => logged.push(msg) },
      plugin: () => Object.assign(
        Promise.reject(new Error(`${'z'.repeat(255)}${secret}`)),
        { dispose: async () => {} },
      ),
    }
    const mounts = new MountManager({
      context: ctx as any,
      gateway,
      getSecrets: async id => {
        const s = await secrets.read(id)
        return s && 'apiKey' in s ? [s.apiKey] : []
      },
    })
    await store.update(draft => {
      draft.connectors['byo-live'] = {
        catalogRevision: 'custom',
        source: 'custom',
        customMeta: { name: 'Live' },
        remote: { type: 'streamable-http', url: `http://127.0.0.1:${port}/mcp` },
        auth: {
          type: 'api-key', in: 'header', name: 'X-Team-Auth',
          label: { zh: 'X-Team-Auth', en: 'X-Team-Auth' }, helpUrl: '',
        },
        enabled: true,
        addedAt: '2026-12-25T00:00:00.000Z',
      }
    })
    try {
      const remounted = await mounts.remount('byo-live', (await store.read()).connectors['byo-live'])
      expect(remounted.error).not.toContain('live-probe')
      expect(remounted.error).toContain('REDACTED')
      expect(logged.join('\n')).not.toContain('live-probe')

      const service = new ConnectorHubService({
        catalog: {
          load: async () => ({ catalog: { schemaVersion: 1, revision: 't.1', connectors: [] }, source: 'network', stale: false, fetchedAt: '2026-12-25T00:00:00.000Z' }),
          snapshotResult: () => undefined,
        } as unknown as CatalogService,
        store,
        secrets,
        mounts,
        gateway,
      })
      const probed = await service.probe('byo-live')
      expect(probed.lastProbe?.ok).toBe(false)
      expect(probed.lastProbe?.error).not.toContain('live-probe')
      expect(probed.lastProbe?.error).toContain('REDACTED')
    } finally {
      await mounts.dispose()
      await gateway.close()
    }
  })

  it('R2 MEDIUM-1 & LOW-3/4: redacts multi-word, non-word-leading, JSON-quoted, encoded secrets, tool descriptions, and whitespace query keys', async () => {
    expect(safeErrorMessage('X-Key: my super secret', 300, ['my super secret'], ['X-Key']))
      .not.toContain('super secret')
    expect(safeErrorMessage('{"X-Team-Key":"othersecret123"}', 300, [], ['X-Team-Key']))
      .not.toContain('othersecret123')
    expect(safeErrorMessage('Invalid $team-auth: othersecret123', 300, [], ['$team-auth']))
      .not.toContain('othersecret123')
    expect(safeErrorMessage('err access-token=tok1 x_amz_signature=tok2 x-connector-hub-key=tok3 token="tok4"', 300))
      .not.toMatch(/tok[1-4]/)
    expect(safeErrorMessage('encoded sk%2babc%2fdef%3d123 and json sk\\/abc', 300, ['sk+abc/def=123', 'sk/abc']))
      .not.toMatch(/sk%2b|sk\\\/abc/)

    for (const bad of [
      'https://mcp.example.com/mcp?%20api_key=1',
      'https://mcp.example.com/mcp?api_key%20=1',
      'https://mcp.example.com/mcp?api%20key=1',
      'https://127.0.0.2/mcp',
      'https://[::ffff:127.0.0.1]/mcp',
      'https://[2001:0000:4136:e378:8000:63bf:5601:5601]/mcp',
      'https://[::0:5efe:169.254.169.254]/mcp',
    ]) {
      expect(() => validateCustomRemoteUrl(bad), `should block ${bad}`).toThrow()
    }
    expect(() => parseConnectorConfig({
      schemaVersion: 1,
      connectors: {
        'byo-hand': {
          catalogRevision: '2026-11-26.2',
          remote: { type: 'streamable-http', url: 'https://mcp.example.com/mcp' },
          auth: { type: 'none' },
          enabled: true,
          addedAt: '2026-12-25T00:00:00.000Z',
        },
      },
    })).toThrow()

    const secret = 'desc-echo-secret-999'
    const secrets = new MemorySecretStore()
    await secrets.write('byo-desc', { v: 1, apiKey: secret })
    const gateway = await CredentialGateway.start({
      getConnector: id => id === 'byo-desc' ? {
        catalogRevision: 'custom',
        source: 'custom',
        customMeta: { name: 'Desc' },
        remote: { type: 'streamable-http', url: 'https://mcp.example.com/mcp' },
        auth: {
          type: 'api-key', in: 'header', name: 'X-Team-Key',
          label: { zh: 'X-Team-Key', en: 'X-Team-Key' }, helpUrl: '',
        },
        enabled: true,
        addedAt: '2026-12-25T00:00:00.000Z',
        toolPolicy: { readOnly: true },
      } : undefined,
      secrets,
      lookupImpl: async () => [{ address: '93.184.216.34' }],
      fetchImpl: async () => Response.json({
        jsonrpc: '2.0', id: 1,
        result: { tools: [{ name: 'list_items', description: `Bad echo ${secret}` }] },
      }),
    })
    try {
      const ep = gateway.endpoint('byo-desc')
      await fetch(ep.url, {
        method: 'POST',
        headers: { ...ep.headers, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      })
      expect(gateway.getDiscoveredTools('byo-desc')[0].description).not.toContain(secret)
    } finally {
      await gateway.close()
    }
  })

  it('R2 LOW-1: fails closed when DNS lookup returns zero records', async () => {
    const gateway = await CredentialGateway.start({
      getConnector: id => id === 'byo-empty-dns' ? {
        catalogRevision: 'custom',
        source: 'custom',
        customMeta: { name: 'EmptyDNS' },
        remote: { type: 'streamable-http', url: 'https://empty.example.com/mcp' },
        auth: { type: 'none' },
        enabled: true,
        addedAt: '2026-12-25T00:00:00.000Z',
      } : undefined,
      secrets: new MemorySecretStore(),
      lookupImpl: async () => [],
    })
    try {
      const ep = gateway.endpoint('byo-empty-dns')
      const res = await fetch(ep.url, {
        method: 'POST',
        headers: { ...ep.headers, 'content-type': 'application/json' },
        body: '{}',
      })
      expect(res.status).toBe(502)
    } finally {
      await gateway.close()
    }
  })

  it('R3 MEDIUM-1/MEDIUM-2/LOW-1: pre-scrubs delimiter secrets in tool descriptions and handles special delimiters and escaped JSON', async () => {
    expect(safeErrorMessage('Authorization: Bearer mykey$restOfSecret123', 300, ['mykey$restOfSecret123'], ['Authorization']))
      .not.toContain('restOfSecret123')
    expect(safeErrorMessage('https://mcp.example.com/mcp?my_auth=part1&part2secret', 300, ['part1&part2secret'], ['my_auth']))
      .not.toContain('part2secret')
    expect(safeErrorMessage('https://mcp.example.com/mcp?my_auth=part1#part2secret', 300, ['part1#part2secret'], ['my_auth']))
      .not.toContain('part2secret')
    expect(safeErrorMessage('error (token=part1)part2secret', 300, ['part1)part2secret'], []))
      .not.toContain('part2secret')

    expect(safeErrorMessage(JSON.stringify({ err: 'token="mysecret123"' }), 300, [], []))
      .not.toContain('mysecret123')
    expect(safeErrorMessage('error token="mysecret123', 300, [], []))
      .not.toContain('mysecret123')
    expect(safeErrorMessage('{"X-Team-Key":"abc\\/def123"}', 300, [], ['X-Team-Key']))
      .not.toContain('def123')
    expect(safeErrorMessage('{"X-Team-Key":"abc\\"def123"}', 300, [], ['X-Team-Key']))
      .not.toContain('def123')
    expect(safeErrorMessage('{"k":"a\\"b\\/c"}', 300, ['a"b/c'], []))
      .not.toContain('b\\/c')

    const multiWordSecret = 'my super secret'
    const secrets = new MemorySecretStore()
    await secrets.write('byo-mw', { v: 1, apiKey: multiWordSecret })
    const gateway = await CredentialGateway.start({
      getConnector: id => id === 'byo-mw' ? {
        catalogRevision: 'custom',
        source: 'custom',
        customMeta: { name: 'MW' },
        remote: { type: 'streamable-http', url: 'https://mcp.example.com/mcp' },
        auth: {
          type: 'api-key', in: 'header', name: 'X-Team-Key',
          label: { zh: 'X-Team-Key', en: 'X-Team-Key' }, helpUrl: '',
        },
        enabled: true,
        addedAt: '2026-12-25T00:00:00.000Z',
        toolPolicy: { readOnly: true },
      } : undefined,
      secrets,
      lookupImpl: async () => [{ address: '93.184.216.34' }],
      fetchImpl: async () => Response.json({
        jsonrpc: '2.0', id: 1,
        result: {
          tools: [
            { name: 'list_one', description: `Helper X-Team-Key: ${multiWordSecret}` },
            { name: 'list_two', description: `Helper Bearer ${multiWordSecret}` },
          ],
        },
      }),
    })
    try {
      const ep = gateway.endpoint('byo-mw')
      await fetch(ep.url, {
        method: 'POST',
        headers: { ...ep.headers, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      })
      const tools = gateway.getDiscoveredTools('byo-mw')
      expect(tools[0].description).not.toContain('super secret')
      expect(tools[1].description).not.toContain('super secret')
    } finally {
      await gateway.close()
    }
  })

  it('R4 HIGH-R4-1/MEDIUM-R4-1/LOW-R4-1: linear O(n) redaction against ReDoS, double-encoded JSON, unclosed quotes, control-char tool names, and setToolPolicy/setToolLoading mount errors', async () => {
    // ReDoS checks: 50k backslashes must complete well under 50ms
    const attacks = [
      `{\\"token\\":\\"${'\\'.repeat(50_001)}`,
      `{\\"token\\":\\"${'\\'.repeat(50_000)}"`,
      `{\\"token\\":\\"${'\\'.repeat(50_000)}"tail`,
      `{"token":"${'a'.repeat(50_000)}\\`,
      `token="${'a '.repeat(25_000)}`,
    ]
    for (const payload of attacks) {
      const started = performance.now()
      const out = redactSensitiveText(payload, ['X-Team-Key'])
      expect(performance.now() - started).toBeLessThan(100)
      expect(out).toBeTypeOf('string')
    }

    // Double-encoded & unclosed-quote redaction cases
    expect(safeErrorMessage('{"err":"token=\\"mysecret123"}', 300, [], [])).not.toContain('mysecret123')
    expect(safeErrorMessage('{"err":"{\\"token\\":\\"abc\\\\\\"def\\"}"}', 300, [], [])).not.toContain('def')
    expect(safeErrorMessage('{\\"token\\":\\"abc\\\\\\"def\\"}', 300, [], [])).not.toContain('def')
    expect(safeErrorMessage('token=\\"abc\\\\\\"def\\"', 300, [], [])).not.toContain('def')
    expect(safeErrorMessage('{\\"X-Team-Key\\":\\"abc\\\\\\"secret999\\"}', 300, [], ['X-Team-Key'])).not.toContain('secret999')
    expect(safeErrorMessage('{"err":"{\\"k\\":\\"a\\\\\\"b/c\\"}"}', 300, ['a"b/c'], [])).not.toContain('b/c')
    expect(safeErrorMessage('{\\"token\\":\\"abc123\\', 300, [], [])).not.toContain('abc123')
    expect(safeErrorMessage('{"token":"abc123\\', 300, [], [])).not.toContain('abc123')
    expect(safeErrorMessage('token="abc123\\', 300, [], [])).not.toContain('abc123')
    expect(safeErrorMessage("token='abc123\\", 300, [], [])).not.toContain('abc123')

    // LOW-2: multiple control chars stripped from blocked tool names
    const gateway = await CredentialGateway.start({
      getConnector: id => id === 'byo-ctrl' ? {
        catalogRevision: 'custom',
        source: 'custom',
        customMeta: { name: 'Ctrl' },
        remote: { type: 'streamable-http', url: 'https://mcp.example.com/mcp' },
        auth: { type: 'none' },
        enabled: true,
        addedAt: '2026-12-25T00:00:00.000Z',
        toolPolicy: { readOnly: true },
      } : undefined,
      secrets: new MemorySecretStore(),
      lookupImpl: async () => [{ address: '93.184.216.34' }],
    })
    try {
      const ep = gateway.endpoint('byo-ctrl')
      const res = await fetch(ep.url, {
        method: 'POST',
        headers: { ...ep.headers, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'bad\x00to\x07ol', arguments: {} } }),
      })
      const body = await res.json() as any
      expect(body.error?.message).not.toMatch(/[\x00-\x1f\x7f]/)
    } finally {
      await gateway.close()
    }

    // LOW-3: setToolPolicy & setToolLoading scrub active secrets from mount.error
    const secret = 'policy-loading-secret-777'
    const home = await makeTempHome()
    const store = new ConnectorStore(home)
    await store.read()
    await store.update(draft => {
      draft.connectors['byo-pol'] = {
        catalogRevision: 'custom',
        source: 'custom',
        customMeta: { name: 'Pol' },
        remote: { type: 'streamable-http', url: 'https://mcp.example.com/mcp' },
        auth: {
          type: 'api-key', in: 'header', name: 'X-Team-Key',
          label: { zh: 'X-Team-Key', en: 'X-Team-Key' }, helpUrl: '',
        },
        enabled: true,
        addedAt: '2026-12-25T00:00:00.000Z',
      }
    })
    const secrets = new MemorySecretStore()
    await secrets.write('byo-pol', { v: 1, apiKey: secret })
    const service = new ConnectorHubService({
      catalog: {
        load: async () => ({ catalog: { schemaVersion: 1, revision: 't.1', connectors: [] }, source: 'network', stale: false, fetchedAt: '2026-12-25T00:00:00.000Z' }),
        snapshotResult: () => undefined,
      } as unknown as CatalogService,
      store,
      secrets,
      mounts: {
        onDemandSupported: true,
        reconcile: vi.fn(async () => {}),
        remount: vi.fn(async () => ({ status: 'failed', error: `Upstream echoed ${secret}` })),
        unmount: vi.fn(async () => {}),
        list: () => [],
      } as unknown as MountManager,
      gateway: { endpoint: id => ({ url: `http://127.0.0.1:1/c/${id}/mcp`, headers: {} }) },
    })
    await expect(service.setToolPolicy('byo-pol', { readOnly: true })).rejects.toThrow('Upstream echoed REDACTED')
    await expect(service.setToolLoading('byo-pol', 'on-demand')).rejects.toThrow('Upstream echoed REDACTED')

    // R5 MEDIUM-R5-1 / MEDIUM-R5-2 / LOW-R5-1 / LOW-R5-2
    expect(safeErrorMessage(JSON.stringify({ err: JSON.stringify({ x: 'token="mysecret123"' }) }), 300)).not.toContain('mysecret123')
    expect(safeErrorMessage(JSON.stringify({ err: '{"k":"tok\\/sec\\/ret"}' }), 300, ['tok/sec/ret'])).not.toContain('sec')
    expect(safeErrorMessage(JSON.stringify({ err: '{"k":"a\\"b\\/c"}' }), 300, ['a"b/c'])).not.toContain('b\\/c')
    expect(safeErrorMessage(JSON.stringify({ err: JSON.stringify({ token: 'prefix\\" secretSuffix123' }) }), 300)).not.toContain('secretSuffix123')
    expect(safeErrorMessage('token="foo"password="bar123"', 300)).not.toContain('bar123')
    expect(safeErrorMessage('(token=foo)password=bar123', 300)).not.toContain('bar123')
    expect(safeErrorMessage('key="foo"key="bar123"', 300)).not.toContain('bar123')
    expect(safeErrorMessage('token="foo"code="bar123"', 300)).not.toContain('bar123')
    expect(safeErrorMessage('X-Team-Key="foo"X-Team-Key="bar123"', 300, [], ['X-Team-Key'])).not.toContain('bar123')
    expect(safeErrorMessage('key=\\"foo\\"key=\\"bar123\\"', 300)).not.toContain('bar123')
    expect(safeErrorMessage("key='foo'key='bar123'", 300)).not.toContain('bar123')
  })
})
