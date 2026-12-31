import { describe, expect, it, vi } from 'vitest'
import { registerHostRoutes } from '../packages/connector-hub/src/host/routes'
import { OAuthFlowError } from '../packages/connector-hub/src/host/oauth'
import { KeyringUnavailableError } from '../packages/connector-hub/src/host/secrets'
import { ConnectorHubError } from '../packages/connector-hub/src/host/service'

describe('Host routes', () => {
  it('registers the catalog, entry placement, API Key and OAuth endpoints', () => {
    const { routes } = routeFixture()
    expect(routes.map(route => [route.path, route.methods[0]])).toEqual([
      ['/api/connector-hub/catalog', 'GET'],
      ['/api/connector-hub/catalog-refresh', 'POST'],
      ['/api/connector-hub/connectors', 'GET'],
      ['/api/connector-hub/entry-placement', 'GET'],
      ['/api/connector-hub/set-entry-placement', 'POST'],
      ['/api/connector-hub/api-key-connect', 'POST'],
      ['/api/connector-hub/custom-connect', 'POST'],
      ['/api/connector-hub/oauth-start', 'POST'],
      ['/api/connector-hub/oauth-status', 'POST'],
      ['/api/connector-hub/oauth-cancel', 'POST'],
      ['/api/connector-hub/remount', 'POST'],
      ['/api/connector-hub/set-enabled', 'POST'],
      ['/api/connector-hub/set-tool-policy', 'POST'],
      ['/api/connector-hub/set-tool-loading', 'POST'],
      ['/api/connector-hub/probe', 'POST'],
      ['/api/connector-hub/remove', 'POST'],
      ['/api/connector-hub/session-connectors', 'POST'],
      ['/api/connector-hub/set-session-connector', 'POST'],
    ])
    expect(routes.every(route => route.requestBody === 'buffered')).toBe(true)
  })

  it('reads and saves only supported connector entry locations', async () => {
    const { routes, store } = routeFixture()
    const get = routes.find(route => route.path.endsWith('/entry-placement'))
    const post = routes.find(route => route.path.endsWith('/set-entry-placement'))
    store.readEntryPlacement.mockResolvedValue('plugins')
    expect(await (await get.fetch(new Request('http://localhost'))).json()).toEqual({ placement: 'plugins' })
    const save = (body: object) => post.fetch(new Request('http://localhost', {
      method: 'POST', body: JSON.stringify(body),
    }))
    expect((await save({ placement: 'more' })).status).toBe(400)
    expect((await save({ placement: 'sidebar', extra: true })).status).toBe(400)
    expect(store.writeEntryPlacement).not.toHaveBeenCalled()
    expect(await (await save({ placement: 'sidebar' })).json()).toEqual({ placement: 'sidebar' })
    expect(store.writeEntryPlacement).toHaveBeenCalledExactlyOnceWith('sidebar')
  })

  it('passes a valid API Key request to Host without echoing the Key', async () => {
    const { service, routes } = routeFixture()
    service.connectApiKey.mockResolvedValue({ id: 'amap', status: 'connected' })
    const route = routes.find(route => route.path.endsWith('/api-key-connect'))

    const response = await route.fetch(new Request('http://localhost', {
      method: 'POST', body: JSON.stringify({ id: 'amap', key: 'api-secret' }),
    }))
    expect(response.status).toBe(200)
    expect(service.connectApiKey).toHaveBeenCalledWith('amap', 'api-secret')
    expect(await response.text()).not.toContain('api-secret')
  })

  it('allows an omitted Key only for catalog updates and forwards the update flag', async () => {
    const { service, routes } = routeFixture()
    service.connectApiKey.mockResolvedValue({ id: 'amap', status: 'connected' })
    service.startOAuth.mockResolvedValue({ attemptId: 'attempt', authorizationUrl: 'https://example.com/auth' })
    const connect = routes.find(route => route.path.endsWith('/api-key-connect'))
    const oauth = routes.find(route => route.path.endsWith('/oauth-start'))

    const updated = await connect.fetch(new Request('http://localhost', {
      method: 'POST', body: JSON.stringify({ id: 'amap', applyCatalogUpdate: true }),
    }))
    expect(updated.status).toBe(200)
    expect(service.connectApiKey).toHaveBeenCalledWith('amap', undefined, { applyCatalogUpdate: true })
    const missing = await connect.fetch(new Request('http://localhost', {
      method: 'POST', body: JSON.stringify({ id: 'amap' }),
    }))
    expect(missing.status).toBe(400)
    const invalid = await connect.fetch(new Request('http://localhost', {
      method: 'POST', body: JSON.stringify({ id: 'amap', key: 'secret', applyCatalogUpdate: 'yes' }),
    }))
    expect(invalid.status).toBe(400)

    await oauth.fetch(new Request('http://localhost', {
      method: 'POST', body: JSON.stringify({ id: 'notion', applyCatalogUpdate: true }),
    }))
    expect(service.startOAuth).toHaveBeenCalledWith('notion', { applyCatalogUpdate: true })
  })

  it.each([
    [{ id: 'amap', key: 'secret', url: 'https://attacker.example' }, 'Unexpected request field'],
    [{ id: 'amap' }, 'Missing request field'],
    [{ id: 'INVALID', key: 'secret' }, undefined],
  ])('rejects malformed API Key input before calling the service', async (body, message) => {
    const { service, routes } = routeFixture()
    const route = routes.find(route => route.path.endsWith('/api-key-connect'))
    const response = await route.fetch(new Request('http://localhost', { method: 'POST', body: JSON.stringify(body) }))
    expect(response.status).toBe(400)
    if (message) expect(await response.text()).toContain(message)
    expect(service.connectApiKey).not.toHaveBeenCalled()
  })

  it('validates OAuth requests and forwards only the id or attemptId', async () => {
    const { service, routes } = routeFixture()
    const start = routes.find(route => route.path.endsWith('/oauth-start'))
    const status = routes.find(route => route.path.endsWith('/oauth-status'))
    const cancel = routes.find(route => route.path.endsWith('/oauth-cancel'))
    const id = '123e4567-e89b-42d3-a456-426614174000'

    await start.fetch(new Request('http://localhost', { method: 'POST', body: '{"id":"notion"}' }))
    await status.fetch(new Request('http://localhost', { method: 'POST', body: JSON.stringify({ attemptId: id }) }))
    await cancel.fetch(new Request('http://localhost', { method: 'POST', body: JSON.stringify({ attemptId: id }) }))
    expect(service.startOAuth).toHaveBeenCalledWith('notion')
    expect(service.oauthStatus).toHaveBeenCalledWith(id)
    expect(service.cancelOAuth).toHaveBeenCalledWith(id)

    expect((await status.fetch(new Request('http://localhost', {
      method: 'POST', body: JSON.stringify({ attemptId: id, code: 'must-not-be-here' }),
    }))).status).toBe(400)
    expect((await cancel.fetch(new Request('http://localhost', {
      method: 'POST', body: '{"attemptId":"invalid"}',
    }))).status).toBe(400)
  })

  it('validates set-enabled and remove bodies strictly', async () => {
    const { service, routes } = routeFixture()
    const setEnabled = routes.find(route => route.path.endsWith('/set-enabled'))
    const remove = routes.find(route => route.path.endsWith('/remove'))

    expect((await setEnabled.fetch(new Request('http://localhost', {
      method: 'POST', body: JSON.stringify({ id: 'amap', enabled: 'yes' }),
    }))).status).toBe(400)
    expect((await remove.fetch(new Request('http://localhost', {
      method: 'POST', body: JSON.stringify({ id: 'amap', key: 'must-not-be-here' }),
    }))).status).toBe(400)
    expect(service.setEnabled).not.toHaveBeenCalled()
    expect(service.remove).not.toHaveBeenCalled()
  })

  it('validates set-tool-policy bodies strictly and forwards normalized policies', async () => {
    const { service, routes } = routeFixture()
    service.setToolPolicy.mockResolvedValue({ id: 'amap', toolPolicy: { readOnly: true, disabledTools: ['a'] } })
    const route = routes.find(route => route.path.endsWith('/set-tool-policy'))

    expect((await route.fetch(new Request('http://localhost', {
      method: 'POST', body: JSON.stringify({ id: 'amap', readOnly: 'yes' }),
    }))).status).toBe(400)
    expect((await route.fetch(new Request('http://localhost', {
      method: 'POST', body: JSON.stringify({ id: 'amap', readOnly: true, url: 'https://evil.example' }),
    }))).status).toBe(400)
    expect((await route.fetch(new Request('http://localhost', {
      method: 'POST', body: JSON.stringify({ id: 'amap', disabledTools: [''] }),
    }))).status).toBe(400)
    expect((await route.fetch(new Request('http://localhost', {
      method: 'POST', body: JSON.stringify({ id: 'amap', allowResources: 'false' }),
    }))).status).toBe(400)
    expect(service.setToolPolicy).not.toHaveBeenCalled()

    const ok = await route.fetch(new Request('http://localhost', {
      method: 'POST', body: JSON.stringify({ id: 'amap', readOnly: true, disabledTools: ['b', 'a', 'b'], allowResources: false }),
    }))
    expect(ok.status).toBe(200)
    expect(service.setToolPolicy).toHaveBeenCalledExactlyOnceWith('amap', {
      readOnly: true,
      disabledTools: ['a', 'b'],
      allowResources: false,
    })

    service.setToolPolicy.mockClear()
    const explicitTrue = await route.fetch(new Request('http://localhost', {
      method: 'POST', body: JSON.stringify({ id: 'amap', readOnly: false, disabledTools: [], allowResources: true }),
    }))
    expect(explicitTrue.status).toBe(200)
    expect(service.setToolPolicy).toHaveBeenCalledExactlyOnceWith('amap', { allowResources: true })

    service.setToolPolicy.mockClear()
    const omittedAllowResources = await route.fetch(new Request('http://localhost', {
      method: 'POST', body: JSON.stringify({ id: 'amap', readOnly: true, disabledTools: [] }),
    }))
    expect(omittedAllowResources.status).toBe(200)
    expect(service.setToolPolicy).toHaveBeenCalledExactlyOnceWith('amap', { readOnly: true })
  })

  it('validates set-tool-loading bodies strictly and forwards valid modes', async () => {
    const { service, routes } = routeFixture()
    service.setToolLoading.mockResolvedValue({ id: 'amap', toolLoading: 'on-demand' })
    const route = routes.find(route => route.path.endsWith('/set-tool-loading'))

    expect((await route.fetch(new Request('http://localhost', {
      method: 'POST', body: JSON.stringify({ id: 'amap', toolLoading: 'lazy' }),
    }))).status).toBe(400)
    expect((await route.fetch(new Request('http://localhost', {
      method: 'POST', body: JSON.stringify({ id: 'amap', toolLoading: 'on-demand', extra: true }),
    }))).status).toBe(400)
    expect((await route.fetch(new Request('http://localhost', {
      method: 'POST', body: JSON.stringify({ id: 'INVALID', toolLoading: 'on-demand' }),
    }))).status).toBe(400)
    expect(service.setToolLoading).not.toHaveBeenCalled()

    const ok = await route.fetch(new Request('http://localhost', {
      method: 'POST', body: JSON.stringify({ id: 'amap', toolLoading: 'on-demand' }),
    }))
    expect(ok.status).toBe(200)
    expect(service.setToolLoading).toHaveBeenCalledExactlyOnceWith('amap', 'on-demand')
  })

  it('validates session-connectors and set-session-connector bodies strictly', async () => {
    const { service, routes } = routeFixture()
    const listRoute = routes.find(route => route.path.endsWith('/session-connectors'))
    const setRoute = routes.find(route => route.path.endsWith('/set-session-connector'))
    service.getSessionConnectors.mockResolvedValue({ sessionId: 'sess-1', inheritedFrom: null, connectors: [], liveTools: null })
    service.setSessionConnector.mockResolvedValue({ sessionId: 'sess-1', inheritedFrom: null, connectors: [], liveTools: null })

    for (const bad of [{ sessionId: 'constructor' }, { sessionId: '../etc' }, { sessionId: 'sess-1', extra: true }]) {
      expect((await listRoute.fetch(new Request('http://localhost', { method: 'POST', body: JSON.stringify(bad) }))).status).toBe(400)
    }
    for (const bad of [
      { sessionId: 'sess-1', id: 'amap', enabled: 'no' },
      { sessionId: 'sess-1', id: 'BAD', enabled: true },
      { sessionId: 'sess-1', id: 'amap', enabled: false, url: 'https://evil.example' },
    ]) {
      expect((await setRoute.fetch(new Request('http://localhost', { method: 'POST', body: JSON.stringify(bad) }))).status).toBe(400)
    }
    expect(service.getSessionConnectors).not.toHaveBeenCalled()
    expect(service.setSessionConnector).not.toHaveBeenCalled()

    expect((await listRoute.fetch(new Request('http://localhost', {
      method: 'POST', body: JSON.stringify({ sessionId: 'sess-1' }),
    }))).status).toBe(200)
    expect(service.getSessionConnectors).toHaveBeenCalledExactlyOnceWith('sess-1')

    expect((await setRoute.fetch(new Request('http://localhost', {
      method: 'POST', body: JSON.stringify({ sessionId: 'sess-1', id: 'amap', enabled: false }),
    }))).status).toBe(200)
    expect(service.setSessionConnector).toHaveBeenCalledExactlyOnceWith('sess-1', 'amap', false)
  })

  it('returns safe JSON errors with the service status code', async () => {
    const { service, routes } = routeFixture()
    service.remove.mockRejectedValue(new ConnectorHubError('Unknown connector; key=secret', 404))
    const route = routes.find(route => route.path.endsWith('/remove'))
    const response = await route.fetch(new Request('http://localhost', { method: 'POST', body: '{"id":"amap"}' }))
    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ ok: false, error: 'Unknown connector; key=REDACTED' })

    service.startOAuth.mockRejectedValue(new OAuthFlowError('Fixed OAuth callback port 43118 is already in use', 409, 'oauth-port-conflict'))
    const oauthStart = routes.find(item => item.path.endsWith('/oauth-start'))
    const oauthResp = await oauthStart.fetch(new Request('http://localhost', { method: 'POST', body: '{"id":"xmind-cn"}' }))
    expect(oauthResp.status).toBe(409)
    expect(await oauthResp.json()).toEqual({
      ok: false,
      error: 'Fixed OAuth callback port 43118 is already in use',
      errorCode: 'oauth-port-conflict',
    })

    service.remove.mockRejectedValueOnce(new KeyringUnavailableError('Keychain is locked'))
    const lockedResp = await route.fetch(new Request('http://localhost', { method: 'POST', body: '{"id":"amap"}' }))
    expect(lockedResp.status).toBe(502)
    expect(await lockedResp.json()).toEqual({
      ok: false,
      error: 'OS keyring unavailable: Keychain is locked',
      errorCode: 'keyring-unavailable',
    })
  })
})

function routeFixture() {
  const routes = []
  const service = {
    getCatalog: vi.fn(), refreshCatalog: vi.fn(), listConnectors: vi.fn(),
    connectApiKey: vi.fn(), startOAuth: vi.fn(), oauthStatus: vi.fn(), cancelOAuth: vi.fn(),
    remount: vi.fn(), setEnabled: vi.fn(), setToolPolicy: vi.fn(), setToolLoading: vi.fn(), probe: vi.fn(), remove: vi.fn(),
    getSessionConnectors: vi.fn(), setSessionConnector: vi.fn(),
  }
  // Capture registrations through the same effect/register boundary used in production.
  const context = {
    effect: register => register(),
    connection: { fetch: { register: route => { routes.push(route); return async () => {} } } },
  }
  const store = { readEntryPlacement: vi.fn(), writeEntryPlacement: vi.fn() }
  registerHostRoutes(context, service, store)
  return { service, routes, context, store }
}
