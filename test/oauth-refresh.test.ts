import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { CredentialGateway } from '../packages/connector-hub/src/host/gateway'
import { MountManager } from '../packages/connector-hub/src/host/mounts'
import { extractOAuthAccount, maskAccountName } from '../packages/connector-hub/src/host/oauth-account'
import {
  OAuthReauthorizationError,
  OAuthRefreshPermanentError,
  OAuthRefreshTransientError,
  OAuthTokenRefresher,
} from '../packages/connector-hub/src/host/oauth-refresh'
import { redactSensitiveText, safeErrorMessage } from '../packages/connector-hub/src/host/redact'
import { KeyringUnavailableError, MemorySecretStore, SecretFormatError } from '../packages/connector-hub/src/host/secrets'
import { ConnectorHubService } from '../packages/connector-hub/src/host/service'
import { ConnectorStore } from '../packages/connector-hub/src/host/store'
import type { StoredConnector } from '../packages/connector-hub/src/shared/config'
import { startOAuthFixtureServer, type OAuthFixtureServer } from './oauth-fixture-server'

const NOW = Date.parse('2026-11-04T00:00:00.000Z')
const cleanups: Array<() => void | Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

describe('OAuth token refresh', () => {
  it('refreshes inside the five-minute window, rotates tokens and uses the new access token upstream', async () => {
    const server = await startOAuthFixtureServer()
    const home = await temporaryHome()
    cleanups.push(() => server.close())
    const secrets = new MemorySecretStore()
    await secrets.write('notion', secret({ expiresAt: NOW + 4 * 60_000, account: 'Workspace' }))
    const refresher = new OAuthTokenRefresher({ secrets, dshHome: home, now: () => new Date(NOW) })

    const refreshed = await refresher.validSecret('notion', connector(server.origin))
    expect(refreshed.tokens).toMatchObject({ access_token: 'access-1', refresh_token: 'refresh-1' })
    expect(refreshed.account).toEqual({ name: 'Workspace' })
    expect(server.refreshRequests).toHaveLength(1)
    expect(server.refreshRequests[0].get('refresh_token')).toBe('refresh-0')
    expect(server.refreshRequests[0].get('client_id')).toBe('https://example.com/client.json')
    expect(server.registrationRequests).toBe(0)
    expect(await secrets.read('notion')).toEqual(refreshed)

    const upstream: Array<{ authorization: string | null, body: string }> = []
    const gateway = await CredentialGateway.start({
      getConnector: () => connector(server.origin),
      secrets,
      oauthRefresher: refresher,
      fetchImpl: async (_input, init) => {
        upstream.push({
          authorization: new Headers(init?.headers).get('authorization'),
          body: Buffer.from(init?.body as ArrayBuffer).toString('utf8'),
        })
        return Response.json({ ok: true })
      },
    })
    cleanups.push(() => gateway.close())
    const endpoint = gateway.endpoint('notion')
    const response = await fetch(endpoint.url, {
      method: 'POST', headers: endpoint.headers, body: '{"jsonrpc":"2.0"}',
    })
    expect(response.status).toBe(200)
    expect(upstream).toEqual([{ authorization: 'Bearer access-1', body: '{"jsonrpc":"2.0"}' }])
    expect(server.refreshRequests).toHaveLength(1)
  })

  it('refreshes once after a 401 and retries exactly once with an identical request body', async () => {
    const server = await startOAuthFixtureServer()
    const home = await temporaryHome()
    cleanups.push(() => server.close())
    const secrets = new MemorySecretStore()
    await secrets.write('notion', secret({ expiresAt: NOW + 60 * 60_000 }))
    const refresher = new OAuthTokenRefresher({ secrets, dshHome: home, now: () => new Date(NOW) })
    const upstream: Array<{ authorization: string | null, body: string }> = []
    const gateway = await CredentialGateway.start({
      getConnector: () => connector(server.origin),
      secrets,
      oauthRefresher: refresher,
      fetchImpl: async (_input, init) => {
        const authorization = new Headers(init?.headers).get('authorization')
        upstream.push({ authorization, body: Buffer.from(init?.body as ArrayBuffer).toString('utf8') })
        return authorization === 'Bearer access-0'
          ? new Response('expired', { status: 401 })
          : Response.json({ ok: true })
      },
    })
    cleanups.push(() => gateway.close())

    const endpoint = gateway.endpoint('notion')
    const body = JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { text: '保持不变' } })
    const response = await fetch(endpoint.url, { method: 'POST', headers: endpoint.headers, body })
    expect(response.status).toBe(200)
    expect(upstream).toEqual([
      { authorization: 'Bearer access-0', body },
      { authorization: 'Bearer access-1', body },
    ])
    expect(server.refreshRequests).toHaveLength(1)
    expect((await secrets.read('notion'))).toMatchObject({
      tokens: { access_token: 'access-1', refresh_token: 'refresh-1' },
    })
  })

  it('records sanitized diagnostics for transient refresh failures and clears them on recovery', async () => {
    const server = await startOAuthFixtureServer()
    const home = await temporaryHome()
    cleanups.push(() => server.close())
    const secrets = new MemorySecretStore()
    await secrets.write('notion', secret({ expiresAt: NOW + 60_000 }))
    let failRefresh = true
    const refresher = new OAuthTokenRefresher({
      secrets,
      dshHome: home,
      now: () => new Date(NOW),
      fetchImpl: async (input, init) => {
        const url = String(input instanceof Request ? input.url : input)
        if (failRefresh && url.endsWith('/token')) {
          return new Response('upstream outage Bearer leaked-secret', { status: 503, statusText: 'Service Unavailable' })
        }
        return globalThis.fetch(input, init)
      },
    })
    const gateway = await CredentialGateway.start({
      getConnector: () => connector(server.origin),
      secrets,
      oauthRefresher: refresher,
    })
    cleanups.push(() => gateway.close())

    const failed = await refresher.validSecret('notion', connector(server.origin)).catch(value => value)
    expect(failed).toBeInstanceOf(OAuthRefreshTransientError)
    expect(failed.message).toContain('OAuth token refresh failed')
    expect(failed.message).not.toContain('leaked-secret')
    expect(refresher.lastError('notion')).toMatchObject({
      code: 'oauth-refresh-failed',
      updatedAt: new Date(NOW).toISOString(),
    })

    const endpoint = gateway.endpoint('notion')
    const gwResp = await fetch(endpoint.url, { method: 'POST', headers: endpoint.headers, body: '{}' })
    expect(gwResp.status).toBe(502)
    const gwBody = await gwResp.json()
    expect(gwBody).toMatchObject({ ok: false, errorCode: 'oauth-refresh-failed' })
    expect(JSON.stringify(gwBody)).not.toContain('leaked-secret')

    failRefresh = false
    const recovered = await refresher.validSecret('notion', connector(server.origin))
    expect(recovered.tokens.access_token).toBe('access-1')
    expect(refresher.lastError('notion')).toBeNull()

    await secrets.delete('notion')
    const missingResp = await fetch(endpoint.url, { method: 'POST', headers: endpoint.headers, body: '{}' })
    expect(missingResp.status).toBe(401)
    expect(await missingResp.json()).toMatchObject({ ok: false, errorCode: 'credential-missing' })
  })

  it('strips raw OAuth error bodies, redacts credential shapes, and fails closed on permanent/TLS/storage errors', async () => {
    // Redaction & error.code preservation checks.
    const leaked = redactSensitiveText(
      '("refresh_token=rft_live_123") Basic dXNlcjpwYXNz \\"clientSecret\\":\\"sec_999\\" X-API-Key: api_888 Raw body: {"echo":"secret_abc"}',
    )
    expect(leaked).not.toContain('rft_live_123')
    expect(leaked).not.toContain('dXNlcjpwYXNz')
    expect(leaked).not.toContain('sec_999')
    expect(leaked).not.toContain('api_888')
    expect(leaked).not.toContain('secret_abc')
    const straddlingSecret = 'tok_STRADDLING_PREFIX_999999999999'
    const truncatedSafe = safeErrorMessage(new Error(`${'x'.repeat(290)}${straddlingSecret}`), 300, [straddlingSecret])
    expect(truncatedSafe).not.toContain('tok_STRADDLING')
    expect(truncatedSafe).toContain('REDACTED')
    const codedError = new TypeError('fetch failed', {
      cause: Object.assign(new Error('self-signed certificate'), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' }),
    })
    expect(safeErrorMessage(codedError)).toContain('DEPTH_ZERO_SELF_SIGNED_CERT')

    const server = await startOAuthFixtureServer()
    const home = await temporaryHome()
    cleanups.push(() => server.close())
    const secrets = new MemorySecretStore()
    await secrets.write('notion', secret({ expiresAt: NOW + 60_000 }))

    // 1. Non-JSON HTTP 503 with echoed secret in Raw body must strip Raw body and omit cause.
    const rawBodyRefresher = new OAuthTokenRefresher({
      secrets,
      dshHome: home,
      now: () => new Date(NOW),
      fetchImpl: async (input, init) => {
        const url = String(input instanceof Request ? input.url : input)
        if (url.endsWith('/token')) {
          return new Response('debug refresh_token=refresh-0 echoed-secret-xyz', { status: 503 })
        }
        return globalThis.fetch(input, init)
      },
    })
    const transientErr = await rawBodyRefresher.validSecret('notion', connector(server.origin)).catch(v => v)
    expect(transientErr).toBeInstanceOf(OAuthRefreshTransientError)
    expect(transientErr.cause).toBeUndefined()
    expect(transientErr.message).not.toContain('refresh-0')
    expect(transientErr.message).not.toContain('echoed-secret-xyz')

    // 2. Permanent OAuthError (even with "HTTP 503" inside error_description) throws Permanent.
    const permRefresher = new OAuthTokenRefresher({
      secrets,
      dshHome: home,
      now: () => new Date(NOW),
      fetchImpl: async (input, init) => {
        const url = String(input instanceof Request ? input.url : input)
        if (url.endsWith('/token')) {
          return Response.json({ error: 'invalid_client', error_description: 'Upstream returned HTTP 503' }, { status: 401 })
        }
        return globalThis.fetch(input, init)
      },
    })
    const permErr = await permRefresher.validSecret('notion', connector(server.origin)).catch(v => v)
    expect(permErr).toBeInstanceOf(OAuthRefreshPermanentError)
    expect(permErr.message).toBe('OAuth token refresh failed: invalid_client')

    // 3. TLS certificate failure during refresh throws Permanent, not Transient.
    const tlsRefresher = new OAuthTokenRefresher({
      secrets,
      dshHome: home,
      now: () => new Date(NOW),
      fetchImpl: async input => {
        const url = String(input instanceof Request ? input.url : input)
        if (url.endsWith('/token')) throw codedError
        return globalThis.fetch(input)
      },
    })
    const tlsErr = await tlsRefresher.validSecret('notion', connector(server.origin)).catch(v => v)
    expect(tlsErr).toBeInstanceOf(OAuthRefreshPermanentError)

    // 4. Post-rotation keychain write failure must never throw Transient (avoid stale refresh token reuse).
    const failingWriteSecrets: MemorySecretStore = new MemorySecretStore()
    await failingWriteSecrets.write('notion', secret({ expiresAt: NOW + 60_000 }))
    const origWrite = failingWriteSecrets.write.bind(failingWriteSecrets)
    failingWriteSecrets.write = async () => { throw new Error('keychain locked') }
    const storageRefresher = new OAuthTokenRefresher({
      secrets: failingWriteSecrets,
      dshHome: home,
      now: () => new Date(NOW),
    })
    const storageErr = await storageRefresher.validSecret('notion', connector(server.origin)).catch(v => v)
    expect(storageErr).toBeInstanceOf(OAuthRefreshPermanentError)
    expect(storageErr.message).toContain('OAuth token storage failed')
    expect(storageRefresher.lastError('notion')?.code).toBe('credential-missing')

    // 5. Healthy cross-process rotated token clears stale oauth-refresh-failed.
    expect(rawBodyRefresher.lastError('notion')?.code).toBe('oauth-refresh-failed')
    await origWrite('notion', secret({ expiresAt: NOW + 60 * 60_000 }))
    await secrets.write('notion', secret({ expiresAt: NOW + 60 * 60_000 }))
    await rawBodyRefresher.validSecret('notion', connector(server.origin))
    expect(rawBodyRefresher.lastError('notion')).toBeNull()
  })

  it('uses a shared file lock so concurrent refreshers issue only one refresh request', async () => {
    const server = await startOAuthFixtureServer()
    const home = await temporaryHome()
    cleanups.push(() => server.close())
    const secrets = new MemorySecretStore()
    await secrets.write('notion', secret({ expiresAt: NOW + 60_000 }))
    const options = { secrets, dshHome: home, now: () => new Date(NOW) }
    const desktop = new OAuthTokenRefresher(options)
    const web = new OAuthTokenRefresher(options)

    const [first, second] = await Promise.all([
      desktop.validSecret('notion', connector(server.origin)),
      web.validSecret('notion', connector(server.origin)),
    ])
    expect(server.refreshRequests).toHaveLength(1)
    expect(first.tokens.access_token).toBe('access-1')
    expect(second.tokens.access_token).toBe('access-1')
    expect(first.tokens.refresh_token).toBe('refresh-1')
    expect(second.tokens.refresh_token).toBe('refresh-1')
  })

  it('requires reauthorization on invalid_grant, unmounts without waiting in the callback and retains credentials', async () => {
    const server = await startOAuthFixtureServer()
    server.rejectRefresh = true
    const fixture = await startServiceFixture(server, secret({
      expiresAt: NOW + 60_000,
      account: '13812345678',
    }))
    cleanups.push(() => server.close())

    await expect(fixture.refresher.validSecret('notion', connector(server.origin)))
      .rejects.toBeInstanceOf(OAuthReauthorizationError)
    await waitFor(() => fixture.context.fibers[0]?.disposed === true)
    expect(fixture.reauthRequired.has('notion')).toBe(true)
    expect(await fixture.secrets.read('notion')).toMatchObject({
      tokens: { access_token: 'access-0', refresh_token: 'refresh-0' },
      account: { name: '13812345678' },
    })
    expect((await fixture.service.listConnectors())[0]).toMatchObject({
      status: 'reauth-required', account: '138****5678', tools: [],
    })
    await expect(fixture.service.remount('notion')).rejects.toMatchObject({ status: 409 })
  })

  it.each([200, 503])('deletes local OAuth state even when revocation returns HTTP %s', async revocationStatus => {
    const server = await startOAuthFixtureServer()
    server.revocationStatus = revocationStatus
    const fixture = await startServiceFixture(server, secret({ expiresAt: NOW + 60 * 60_000 }))
    cleanups.push(() => server.close())

    await expect(fixture.service.remove('notion')).resolves.toEqual({ removed: true })
    expect(server.revocationRequests).toBe(1)
    expect(await fixture.secrets.read('notion')).toBeNull()
    expect(await fixture.store.read()).toEqual({ schemaVersion: 1, connectors: {} })
    expect(await fixture.service.listConnectors()).toEqual([])
  })

  it('does not mark reauth-required if keychain was already updated by a concurrent reauthorization', async () => {
    const server = await startOAuthFixtureServer()
    server.rejectRefresh = true
    const home = await temporaryHome()
    cleanups.push(() => server.close())
    const secrets = new MemorySecretStore()
    const stale = secret({ expiresAt: NOW + 60_000 })
    await secrets.write('notion', stale)
    let reauthCalls = 0
    const refresher = new OAuthTokenRefresher({
      secrets,
      dshHome: home,
      now: () => new Date(NOW),
      onReauthRequired: () => { reauthCalls += 1 },
      fetchImpl: async (input, init) => {
        const res = await globalThis.fetch(input, init)
        if (String(input).endsWith('/token')) {
          await secrets.write('notion', {
            v: 1,
            tokens: { access_token: 'access-fresh', refresh_token: 'refresh-fresh', expires_at: NOW + 3600_000 },
          })
        }
        return res
      },
    })

    const resolved = await refresher.validSecret('notion', connector(server.origin))
    expect(resolved.tokens.access_token).toBe('access-fresh')
    expect(reauthCalls).toBe(0)
  })

  it('records keyring-unavailable without retrying when OS keyring fails during token persistence or read', async () => {
    const server = await startOAuthFixtureServer()
    const home = await temporaryHome()
    cleanups.push(() => server.close())
    const backing = new MemorySecretStore()
    await backing.write('notion', secret({ expiresAt: NOW + 60_000 }))
    let failWrite = true
    let failRead = false
    const refresher = new OAuthTokenRefresher({
      secrets: {
        read: async id => {
          if (failRead) throw new KeyringUnavailableError('Keychain is locked')
          return backing.read(id)
        },
        write: async (id, value) => {
          if (failWrite) throw new KeyringUnavailableError('Windows Credential Manager access is denied')
          return backing.write(id, value)
        },
        delete: id => backing.delete(id),
      },
      dshHome: home,
      now: () => new Date(NOW),
    })

    await expect(refresher.validSecret('notion', connector(server.origin)))
      .rejects.toMatchObject({ code: 'keyring-unavailable' })
    expect(refresher.lastError('notion')?.code).toBe('keyring-unavailable')
    expect(server.refreshRequests).toHaveLength(1)

    failWrite = false
    failRead = true
    await expect(refresher.validSecret('notion', connector(server.origin)))
      .rejects.toBeInstanceOf(KeyringUnavailableError)
    expect(refresher.lastError('notion')?.code).toBe('keyring-unavailable')

    failRead = false
    await backing.write('notion', secret({ expiresAt: NOW + 3_600_000 }))
    await refresher.validSecret('notion', connector(server.origin))
    expect(refresher.lastError('notion')).toBeNull()
  })

  it('propagates KeyringUnavailableError during invalid_grant double-check and maps SecretFormatError to credential-missing', async () => {
    const server = await startOAuthFixtureServer()
    server.rejectRefresh = true
    const home = await temporaryHome()
    cleanups.push(() => server.close())
    const backing = new MemorySecretStore()
    const initial = secret({ expiresAt: NOW + 60_000 })
    await backing.write('notion', initial)
    let readCount = 0
    let reauthCalls = 0
    let mode: 'lock-on-recheck' | 'corrupt' = 'lock-on-recheck'
    const refresher = new OAuthTokenRefresher({
      secrets: {
        read: async id => {
          readCount += 1
          if (mode === 'corrupt') throw new SecretFormatError('checksum mismatch', 'invalid')
          if (mode === 'lock-on-recheck' && readCount >= 2) {
            throw new KeyringUnavailableError('Keychain is locked')
          }
          return backing.read(id)
        },
        write: (id, value) => backing.write(id, value),
        delete: id => backing.delete(id),
      },
      dshHome: home,
      now: () => new Date(NOW),
      onReauthRequired: () => { reauthCalls += 1 },
    })

    await expect(refresher.afterUnauthorized('notion', connector(server.origin), initial))
      .rejects.toBeInstanceOf(KeyringUnavailableError)
    expect(reauthCalls).toBe(0)
    expect(refresher.lastError('notion')?.code).toBe('keyring-unavailable')

    mode = 'corrupt'
    await expect(refresher.validSecret('notion', connector(server.origin)))
      .rejects.toMatchObject({ code: 'credential-missing' })
    expect(refresher.lastError('notion')?.code).toBe('credential-missing')
  })
})

describe('OAuth account display', () => {
  it('extracts Notion workspace and user names and Xmind id_token names', () => {
    expect(extractOAuthAccount({ workspace_name: 'Engineering', user: { name: 'Alice' } }))
      .toEqual({ name: 'Engineering' })
    expect(extractOAuthAccount({ owner: { user: { name: 'Alice' } } })).toEqual({ name: 'Alice' })
    const idToken = [
      Buffer.from('{"alg":"none"}').toString('base64url'),
      Buffer.from('{"name":"小明"}').toString('base64url'),
      'signature',
    ].join('.')
    expect(extractOAuthAccount({ id_token: idToken })).toEqual({ name: '小明' })
    expect(maskAccountName('13812345678')).toBe('138****5678')
    expect(maskAccountName('Alice')).toBe('Alice')
  })
})

async function startServiceFixture(server: OAuthFixtureServer, initialSecret: ReturnType<typeof secret>) {
  const home = await temporaryHome()
  const store = new ConnectorStore(home)
  await store.write({ schemaVersion: 1, connectors: { notion: connector(server.origin) } })
  const secrets = new MemorySecretStore()
  await secrets.write('notion', initialSecret)
  const context = fakeContext()
  const gateway = {
    endpoint: (id: string) => ({
      url: `http://127.0.0.1:40000/c/${id}/mcp`,
      headers: { 'X-Connector-Hub-Key': 'hub' },
    }),
  }
  const mounts = new MountManager({ context, gateway, mcpClient: {} })
  const reauthRequired = new Set<string>()
  const refresher = new OAuthTokenRefresher({
    secrets,
    dshHome: home,
    now: () => new Date(NOW),
    onReauthRequired: id => {
      reauthRequired.add(id)
      void mounts.unmount(id).catch(() => {})
    },
  })
  const service = new ConnectorHubService({
    store,
    secrets,
    mounts,
    gateway,
    oauthTokens: refresher,
    reauthRequired,
    catalog: {
      load: async () => ({
        catalog: { schemaVersion: 1, revision: 'test', connectors: [] },
        source: 'snapshot', fetchedAt: NOW, stale: false, error: null,
      }),
      snapshotResult: () => undefined,
    } as never,
  })
  await service.start()
  return { home, store, secrets, context, mounts, reauthRequired, refresher, service }
}

function connector(origin: string): StoredConnector {
  return {
    catalogRevision: 'oauth-test.1',
    remote: { type: 'streamable-http', url: `${origin}/mcp` },
    auth: {
      type: 'oauth',
      scope: 'openid mcp:connect',
      clientMetadataUrl: 'https://example.com/client.json',
      callbackPath: '/oauth/callback/notion',
      portPolicy: 'random',
    },
    enabled: true,
    addedAt: '2026-11-04T00:00:00.000Z',
  }
}

function secret(options: { expiresAt: number, account?: string }) {
  return {
    v: 1 as const,
    tokens: {
      access_token: 'access-0',
      refresh_token: 'refresh-0',
      expires_at: options.expiresAt,
      scope: 'openid mcp:connect',
    },
    ...(options.account ? { account: { name: options.account } } : {}),
  }
}

async function temporaryHome(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), 'connector-hub-refresh-'))
  cleanups.push(() => rm(home, { recursive: true, force: true }))
  return home
}

function fakeContext() {
  const tools: string[] = []
  const fibers: Array<{ disposed: boolean }> = []
  const context = {
    fibers,
    logger: { warn: () => {} },
    get: () => ({ schemas: () => tools.map(name => ({ name })) }),
    plugin: (_plugin: unknown, config: { serverName: string }) => {
      const id = config.serverName
      const fiber = {
        state: 2,
        disposed: false,
        then: (onFulfilled: () => unknown) => Promise.resolve().then(onFulfilled),
        dispose: async () => {
          fiber.disposed = true
          fiber.state = 4
          for (let index = tools.length - 1; index >= 0; index--) {
            if (tools[index].startsWith(`mcp__${id}__`)) tools.splice(index, 1)
          }
        },
      }
      fibers.push(fiber)
      tools.push(`mcp__${id}__echo`)
      return fiber
    },
  }
  return context
}

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 1000
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for asynchronous unmount')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}
