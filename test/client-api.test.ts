import { describe, expect, it, vi } from 'vitest'
import { ConnectorHubApiError, createConnectorHubApi } from '../packages/connector-hub/src/client/api'

describe('connector hub browser API', () => {
  it('uses relative Host routes and JSON POST bodies', async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(Response.json({ catalog: { connectors: [] } }))
      .mockResolvedValueOnce(Response.json({ id: 'amap', status: 'connected' }))
      .mockResolvedValueOnce(Response.json({ removed: true }))
    const api = createConnectorHubApi(fetchImpl)

    await api.getCatalog()
    await api.connectApiKey('amap', 'secret-key')
    await api.remove('amap')

    expect(fetchImpl.mock.calls[0]).toEqual(['api/connector-hub/catalog', undefined])
    expect(fetchImpl.mock.calls[1][0]).toBe('api/connector-hub/api-key-connect')
    expect(fetchImpl.mock.calls[1][1]).toMatchObject({
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"id":"amap","key":"secret-key"}',
    })
    expect(fetchImpl.mock.calls[2][0]).toBe('api/connector-hub/remove')
  })

  it('surfaces safe Host error messages, validated errorCode, and HTTP status', async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(Response.json(
        { ok: false, error: 'Fixed OAuth callback port 43118 is already in use', errorCode: 'oauth-port-conflict' },
        { status: 409 },
      ))
      .mockResolvedValueOnce(Response.json(
        { ok: false, error: 'Bad request', errorCode: 'constructor' },
        { status: 400 },
      ))
    const api = createConnectorHubApi(fetchImpl)

    const error = await api.startOAuth('xmind-cn').catch(value => value)
    expect(error).toBeInstanceOf(ConnectorHubApiError)
    expect(error).toMatchObject({
      message: 'Fixed OAuth callback port 43118 is already in use',
      status: 409,
      errorCode: 'oauth-port-conflict',
    })

    const unknownCode = await api.probe('amap').catch(value => value)
    expect(unknownCode).toMatchObject({ message: 'Bad request', status: 400, errorCode: null })
  })

  it('falls back to the status code for non-JSON errors', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response('not json', { status: 503 }))
    const api = createConnectorHubApi(fetchImpl)
    await expect(api.listConnectors()).rejects.toMatchObject({ message: 'HTTP 503', status: 503 })
  })

  it('uses attempt IDs for OAuth start, polling and cancellation', async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(Response.json({ attemptId: 'attempt-1', authorizationUrl: 'https://example.com/auth' }))
      .mockResolvedValueOnce(Response.json({ attemptId: 'attempt-1', status: 'waiting' }))
      .mockResolvedValueOnce(Response.json({ cancelled: true }))
    const api = createConnectorHubApi(fetchImpl)

    await api.startOAuth('notion')
    await api.oauthStatus('attempt-1')
    await api.cancelOAuth('attempt-1')

    expect(fetchImpl.mock.calls.map(call => call[0])).toEqual([
      'api/connector-hub/oauth-start',
      'api/connector-hub/oauth-status',
      'api/connector-hub/oauth-cancel',
    ])
    expect(fetchImpl.mock.calls.map(call => JSON.parse(call[1].body))).toEqual([
      { id: 'notion' }, { attemptId: 'attempt-1' }, { attemptId: 'attempt-1' },
    ])
  })

  it('forwards catalog update options without requiring a reused Key in the request body', async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(Response.json({ id: 'amap', status: 'connected' }))
      .mockResolvedValueOnce(Response.json({ attemptId: 'attempt-1', authorizationUrl: 'https://example.com/auth' }))
    const api = createConnectorHubApi(fetchImpl)

    await api.connectApiKey('amap', undefined, { applyCatalogUpdate: true })
    await api.startOAuth('notion', { applyCatalogUpdate: true })

    expect(fetchImpl.mock.calls.map(call => JSON.parse(call[1].body))).toEqual([
      { id: 'amap', applyCatalogUpdate: true },
      { id: 'notion', applyCatalogUpdate: true },
    ])
  })

  it('posts tool policy updates to set-tool-policy', async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(Response.json({ id: 'amap', status: 'connected' }))
      .mockResolvedValueOnce(Response.json({ id: 'amap', status: 'connected' }))
    const api = createConnectorHubApi(fetchImpl)

    await api.setToolPolicy('amap', { readOnly: true, disabledTools: ['delete_item'] })
    await api.setToolPolicy('amap', { readOnly: false, disabledTools: [], allowResources: false })

    expect(fetchImpl.mock.calls[0][0]).toBe('api/connector-hub/set-tool-policy')
    expect(JSON.parse(fetchImpl.mock.calls[0][1].body)).toEqual({
      id: 'amap', readOnly: true, disabledTools: ['delete_item'],
    })
    expect(JSON.parse(fetchImpl.mock.calls[1][1].body)).toEqual({
      id: 'amap', readOnly: false, disabledTools: [], allowResources: false,
    })
  })

  it('posts tool loading mode updates to set-tool-loading', async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(Response.json({ id: 'amap', status: 'connected' }))
    const api = createConnectorHubApi(fetchImpl)

    await api.setToolLoading('amap', 'on-demand')

    expect(fetchImpl.mock.calls[0][0]).toBe('api/connector-hub/set-tool-loading')
    expect(JSON.parse(fetchImpl.mock.calls[0][1].body)).toEqual({
      id: 'amap', toolLoading: 'on-demand',
    })
  })

  it('posts BYO custom connector creation to custom-connect', async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(Response.json({ id: 'byo-demo', source: 'custom', status: 'connected' }))
    const api = createConnectorHubApi(fetchImpl)

    await api.connectCustom({
      id: 'byo-demo',
      name: 'Demo MCP',
      url: 'https://mcp.example.com/mcp',
      auth: { type: 'api-key', in: 'header', name: 'Authorization', valueTemplate: 'Bearer ${value}' },
      key: 'secret-token',
      readOnly: true,
      confirmTrust: true,
    })

    expect(fetchImpl.mock.calls[0][0]).toBe('api/connector-hub/custom-connect')
    expect(JSON.parse(fetchImpl.mock.calls[0][1].body)).toEqual({
      id: 'byo-demo',
      name: 'Demo MCP',
      url: 'https://mcp.example.com/mcp',
      auth: { type: 'api-key', in: 'header', name: 'Authorization', valueTemplate: 'Bearer ${value}' },
      key: 'secret-token',
      readOnly: true,
      confirmTrust: true,
    })
  })
})
