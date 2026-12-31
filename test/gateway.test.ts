import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CredentialGateway,
  MAX_REQUEST_BODY_BYTES,
} from '../packages/connector-hub/src/host/gateway'
import { KeyringUnavailableError, MemorySecretStore, SecretFormatError } from '../packages/connector-hub/src/host/secrets'
import { ConnectorStore } from '../packages/connector-hub/src/host/store'
import { getStoredConnector } from '../packages/connector-hub/src/shared/config'

const cleanups = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

describe('CredentialGateway', () => {
  it('binds to loopback and enforces route, key, method and connector boundaries', async () => {
    const fixture = await startFixture('none')
    const endpoint = fixture.gateway.endpoint('test')
    expect(new URL(endpoint.url).hostname).toBe('127.0.0.1')
    expect(Number(new URL(endpoint.url).port)).toBeGreaterThan(0)

    expect((await fetch(endpoint.url)).status).toBe(403)
    expect((await fetch(endpoint.url, { headers: { 'X-Connector-Hub-Key': 'wrong' } })).status).toBe(403)
    expect((await fetch(new URL('/unknown', endpoint.url), { headers: endpoint.headers })).status).toBe(404)
    expect((await fetch(endpoint.url, { method: 'PUT', headers: endpoint.headers })).status).toBe(405)
    expect((await fetch(fixture.gateway.endpoint('other').url, { headers: endpoint.headers })).status).toBe(404)
  })

  it('injects OAuth credentials and forwards only the MCP request header allowlist', async () => {
    const fixture = await startFixture('oauth')
    const endpoint = fixture.gateway.endpoint('test')
    const response = await fetch(endpoint.url, {
      method: 'POST',
      headers: {
        ...endpoint.headers,
        authorization: 'Bearer client-forgery',
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
        'mcp-session-id': 'session-1',
        'mcp-protocol-version': '2025-06-18',
        'last-event-id': 'event-1',
        'x-unwanted': 'do-not-forward',
      },
      body: '{"jsonrpc":"2.0"}',
    })
    expect(response.status).toBe(200)
    const request = fixture.requests[0]
    expect(request.headers.authorization).toBe('Bearer oauth-access')
    expect(request.headers['x-connector-hub-key']).toBeUndefined()
    expect(request.headers['x-unwanted']).toBeUndefined()
    expect(request.headers.accept).toBe('application/json, text/event-stream')
    expect(request.headers['mcp-session-id']).toBe('session-1')
    expect(request.headers['mcp-protocol-version']).toBe('2025-06-18')
    expect(request.headers['last-event-id']).toBe('event-1')
    expect(request.body).toBe('{"jsonrpc":"2.0"}')
  })

  it.each(['header', 'query', 'none'])('applies %s authentication without leaking client credentials', async mode => {
    const fixture = await startFixture(mode)
    const endpoint = fixture.gateway.endpoint('test')
    await fetch(endpoint.url, {
      method: 'POST',
      headers: { ...endpoint.headers, authorization: 'Bearer forged' },
      body: '{}',
    })
    const request = fixture.requests[0]
    if (mode === 'header') expect(request.headers.ak).toBe('api-secret')
    else expect(request.headers.ak).toBeUndefined()
    const url = new URL(request.url, 'http://upstream.local')
    expect(url.searchParams.get('org')).toBe('1')
    expect(url.searchParams.get('key')).toBe(mode === 'query' ? 'api-secret' : null)
    if (mode === 'none') expect(request.headers.authorization).toBeUndefined()
  })

  it.each([
    { apiKey: 'api-secret', expected: 'Bearer api-secret' },
    { apiKey: 'Bearer api-secret', expected: 'Bearer api-secret' },
  ])('formats a Bearer header without duplicating an existing prefix', async ({ apiKey, expected }) => {
    const fixture = await startFixture('header', { valueTemplate: 'Bearer ${value}', apiKey })
    const endpoint = fixture.gateway.endpoint('test')
    await fetch(endpoint.url, {
      method: 'POST', headers: endpoint.headers, body: '{}',
    })

    expect(fixture.requests[0].headers.ak).toBe(expected)
  })

  it('injects public fixed headers on credentialed upstream requests', async () => {
    const fixture = await startFixture('header', {
      remoteHeaders: { 'X-Skill-Version': 'v1.1.0', 'X-Public-Constant': 'fixed' },
    })
    const endpoint = fixture.gateway.endpoint('test')
    await fetch(endpoint.url, {
      method: 'POST', headers: endpoint.headers, body: '{}',
    })

    const request = fixture.requests[0]
    expect(request.headers['x-skill-version']).toBe('v1.1.0')
    expect(request.headers['x-public-constant']).toBe('fixed')
    expect(request.headers.ak).toBe('api-secret')
    expect(request.headers['x-connector-hub-key']).toBeUndefined()
  })

  it('applies a value template to only the configured query credential', async () => {
    const fixture = await startFixture('query', { valueTemplate: 'Key ${value}' })
    const endpoint = fixture.gateway.endpoint('test')
    await fetch(endpoint.url, {
      method: 'POST', headers: endpoint.headers, body: '{}',
    })

    const url = new URL(fixture.requests[0].url, 'http://upstream.local')
    expect(url.searchParams.get('key')).toBe('Key api-secret')
    expect(url.searchParams.get('org')).toBe('1')
  })

  it('streams SSE responses in chunks instead of buffering the complete response', async () => {
    const fixture = await startFixture('none')
    const endpoint = fixture.gateway.endpoint('test')
    const response = await fetch(endpoint.url, { headers: endpoint.headers })
    expect(response.headers.get('content-type')).toBe('text/event-stream')
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    const first = await reader.read()
    expect(decoder.decode(first.value)).toContain('first-event')
    const second = await reader.read()
    expect(decoder.decode(second.value)).toContain('second-event')
    expect((await reader.read()).done).toBe(true)
  })

  it('forwards DELETE and filters hop-by-hop response headers', async () => {
    const fixture = await startFixture('none')
    const endpoint = fixture.gateway.endpoint('test')
    expect((await fetch(endpoint.url, { method: 'DELETE', headers: endpoint.headers })).status).toBe(204)
    expect(fixture.requests[0].method).toBe('DELETE')

    const response = await fetch(endpoint.url, {
      method: 'POST', headers: endpoint.headers, body: '{}',
    })
    expect(response.headers.get('x-upstream')).toBe('present')
    expect(response.headers.get('x-hop')).toBeNull()
    // Node may generate a new Keep-Alive header for this hop; nominated upstream headers must not survive.
    expect(response.headers.get('connection') ?? '').not.toContain('x-hop')
  })

  it('preserves upstream error status and body', async () => {
    const fixture = await startFixture('none')
    const endpoint = fixture.gateway.endpoint('test')
    const response = await fetch(endpoint.url, {
      method: 'POST', headers: endpoint.headers, body: 'rate-limit',
    })
    expect(response.status).toBe(429)
    expect(response.headers.get('retry-after')).toBe('10')
    expect(await response.text()).toBe('upstream busy')
  })

  it('rejects bodies over 4 MiB before forwarding them upstream', async () => {
    const fixture = await startFixture('none')
    const endpoint = fixture.gateway.endpoint('test')
    const response = await fetch(endpoint.url, {
      method: 'POST', headers: endpoint.headers, body: Buffer.alloc(MAX_REQUEST_BODY_BYTES + 1, 'a'),
    })
    expect(response.status).toBe(413)
    expect(fixture.requests).toHaveLength(0)
    expect(await response.text()).toContain('4 MiB')
  })

  it('returns safe errors for missing credentials and sanitized upstream failures', async () => {
    const missing = await startFixture('oauth')
    await missing.secrets.delete('test')
    const missingEndpoint = missing.gateway.endpoint('test')
    expect((await fetch(missingEndpoint.url, { headers: missingEndpoint.headers })).status).toBe(401)

    const failure = await startFixture('query', {
      fetchImpl: async () => {
        throw new Error('fetch https://example.com/mcp?key=url-secret failed with Bearer bearer-secret')
      },
    })
    const endpoint = failure.gateway.endpoint('test')
    const response = await fetch(endpoint.url, { method: 'POST', headers: endpoint.headers, body: '{}' })
    expect(response.status).toBe(502)
    const body = await response.text()
    expect(body).toContain('key=REDACTED')
    expect(body).toContain('Bearer REDACTED')
    expect(body).not.toContain('url-secret')
    expect(body).not.toContain('bearer-secret')
  })

  it('aborts the upstream response when the gateway client disconnects', async () => {
    let upstreamClosed = false
    const fixture = await startFixture('none', {
      upstreamHandler: async (request, response) => {
        if (request.method !== 'GET') throw new Error('Expected GET')
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        response.write('data: started\n\n')
        response.on('close', () => { upstreamClosed = true })
        // Deliberately keep this response open until the gateway aborts it.
        await new Promise(resolve => response.on('close', resolve))
      },
    })
    const endpoint = fixture.gateway.endpoint('test')
    const controller = new AbortController()
    const response = await fetch(endpoint.url, { headers: endpoint.headers, signal: controller.signal })
    const reader = response.body.getReader()
    await reader.read()
    controller.abort()
    await expect(reader.read()).rejects.toThrow()
    await waitFor(() => upstreamClosed, 'upstream disconnect')
  })

  it('delegates non-loopback upstreams to the DSH fetch and proxy boundary', async () => {
    const proxyRequests = []
    const proxy = createServer((request, response) => {
      proxyRequests.push({ method: request.method, url: request.url })
      const target = new URL(request.url)
      const headers = { ...request.headers, host: target.host }
      delete headers.connection
      delete headers['proxy-connection']
      const forwarded = httpRequest(target, { method: request.method, headers }, upstreamResponse => {
        response.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers)
        upstreamResponse.pipe(response)
      })
      forwarded.on('error', () => {
        if (!response.headersSent) response.writeHead(502)
        response.end()
      })
      request.pipe(forwarded)
    })
    await listen(proxy)
    cleanups.push(() => closeServer(proxy))

    // M0 verified DSH's real dispatcher. This test verifies the gateway hands the
    // complete non-loopback request to that fetch boundary without bypassing it.
    const proxyUrl = `http://127.0.0.1:${proxy.address().port}`
    const fixture = await startFixture('query', {
      nonLoopbackUpstream: true,
      fetchImpl: (input, init) => fetchViaProxy(proxyUrl, input, init),
    })
    const endpoint = fixture.gateway.endpoint('test')
    const response = await fetch(endpoint.url, {
      method: 'POST', headers: endpoint.headers, body: '{}',
    })
    expect(response.status).toBe(200)
    expect(await response.text()).toBe('{}')
    expect(proxyRequests).toHaveLength(1)
    expect(proxyRequests[0].method).toBe('POST')
    expect(new URL(proxyRequests[0].url).hostname).not.toBe('127.0.0.1')
    expect(fixture.requests).toHaveLength(1)
  })

  it('enforces read-only and disabledTools guardrails on tools/list (JSON and SSE) and blocks tools/call pre-upstream', async () => {
    const tools = [
      { name: 'echo', description: 'Read-only echo', annotations: { readOnlyHint: true } },
      { name: 'get_status', description: 'Read status' },
      { name: 'delete_record', description: 'Delete data', annotations: { destructiveHint: true } },
      { name: 'ambiguous_op', description: 'Opaque operation' },
    ]
    let sseListMode = false
    const fixture = await startFixture('header', {
      toolPolicy: { readOnly: true, disabledTools: ['get_status'] },
      upstreamHandler: async (request, response) => {
        const chunks: Buffer[] = []
        for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
        const msg = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        if (msg.method === 'tools/list') {
          const payload = { jsonrpc: '2.0', id: msg.id, result: { tools } }
          if (sseListMode) {
            response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
            response.write('event: message\n')
            response.write(`data: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/ping' })}\n\n`)
            response.end(`event: message\ndata: ${JSON.stringify(payload)}\n\n`)
            return
          }
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify(payload))
          return
        }
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'ok' }] } }))
      },
    })
    const endpoint = fixture.gateway.endpoint('test')

    // Calling even a read-only-looking tool BEFORE tools/list fails closed under readOnly mode.
    const preDiscovery = await fetch(endpoint.url, {
      method: 'POST',
      headers: { ...endpoint.headers, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'echo', arguments: {} } }),
    })
    expect(preDiscovery.status).toBe(200)
    expect((await preDiscovery.json()).error.message).toContain('unverified tool')
    expect(fixture.requests).toHaveLength(0)

    // Layer 1 JSON: tools/list discovers all 4 tools and filters down to only `echo`.
    const listRes = await fetch(endpoint.url, {
      method: 'POST',
      headers: { ...endpoint.headers, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    })
    expect(listRes.status).toBe(200)
    expect((await listRes.json()).result.tools.map((t: { name: string }) => t.name)).toEqual(['echo'])
    expect(fixture.gateway.getDiscoveredTools('test').map(t => t.name)).toEqual([
      'ambiguous_op', 'delete_record', 'echo', 'get_status',
    ])

    // Layer 1 SSE: filters SSE tools/list while keeping server notifications intact.
    sseListMode = true
    const sseRes = await fetch(endpoint.url, {
      method: 'POST',
      headers: { ...endpoint.headers, 'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' }),
    })
    expect(sseRes.status).toBe(200)
    const sseText = await sseRes.text()
    expect(sseText).toContain('notifications/ping')
    expect(sseText).toContain('"echo"')
    expect(sseText).not.toContain('"delete_record"')
    expect(sseText).not.toContain('"get_status"')
    expect(sseText).not.toContain('"ambiguous_op"')

    // Layer 2: blocked tools never hit upstream; allowed tool succeeds; batch poisoning rejected whole.
    const beforeCalls = fixture.requests.length
    for (const blockedName of ['delete_record', 'get_status', 'ambiguous_op', 'unlisted_tool']) {
      const blocked = await fetch(endpoint.url, {
        method: 'POST',
        headers: { ...endpoint.headers, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: blockedName } }),
      })
      expect(blocked.status).toBe(200)
      expect((await blocked.json()).error.code).toBe(-32602)
    }
    const poisonedBatch = await fetch(endpoint.url, {
      method: 'POST',
      headers: { ...endpoint.headers, 'content-type': 'application/json' },
      body: JSON.stringify([
        { jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'echo' } },
        { jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'delete_record' } },
      ]),
    })
    expect(poisonedBatch.status).toBe(200)
    const batchErrors = await poisonedBatch.json()
    expect(batchErrors).toHaveLength(2)
    expect(batchErrors.every((item: { error?: { code: number } }) => item.error?.code === -32602)).toBe(true)

    const malformed = await fetch(endpoint.url, {
      method: 'POST',
      headers: { ...endpoint.headers, 'content-type': 'application/json' },
      body: '{not-valid-json',
    })
    expect(malformed.status).toBe(400)
    expect(fixture.requests).toHaveLength(beforeCalls)

    // Tool name containing a secret-like Bearer string is redacted in policy errors.
    const secretNameRes = await fetch(endpoint.url, {
      method: 'POST',
      headers: { ...endpoint.headers, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 13, method: 'tools/call', params: { name: 'Bearer super-secret-tok' } }),
    })
    const secretBody = await secretNameRes.text()
    expect(secretBody).not.toContain('super-secret-tok')

    // Allowed read-only tool still forwards cleanly.
    const allowed = await fetch(endpoint.url, {
      method: 'POST',
      headers: { ...endpoint.headers, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 14, method: 'tools/call', params: { name: 'echo' } }),
    })
    expect(allowed.status).toBe(200)
    expect((await allowed.json()).result.content[0].text).toBe('ok')
    expect(fixture.requests).toHaveLength(beforeCalls + 1)
  })

  it('fails closed with 502 when upstream tools/list returns unparseable content under an active policy', async () => {
    const fixture = await startFixture('none', {
      toolPolicy: { readOnly: true },
      upstreamHandler: async (request, response) => {
        for await (const _chunk of request) { /* drain */ }
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end('{broken-json')
      },
    })
    const endpoint = fixture.gateway.endpoint('test')
    const res = await fetch(endpoint.url, {
      method: 'POST',
      headers: { ...endpoint.headers, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    })
    expect(res.status).toBe(502)
  })

  it('blocks parser-differential attacks (case-variant keys, duplicate keys, DELETE bodies, non-UTF-8 charset, padded tool names)', async () => {
    const rawBodies: string[] = []
    const fixture = await startFixture('header', {
      toolPolicy: { disabledTools: ['delete_record'] },
      upstreamHandler: async (request, response) => {
        const chunks: Buffer[] = []
        for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
        const text = Buffer.concat(chunks).toString('utf8')
        rawBodies.push(text)
        const msg = JSON.parse(text)
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id ?? null, result: {} }))
      },
    })
    const endpoint = fixture.gateway.endpoint('test')

    // Case-variant JSON envelope/params keys and method casing must be rejected pre-upstream.
    for (const payload of [
      '{"jsonrpc":"2.0","id":1,"Method":"tools/call","params":{"name":"delete_record"}}',
      '{"jsonrpc":"2.0","id":1,"method":"tools/call","Params":{"name":"delete_record"}}',
      '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"echo","Name":"delete_record"}}',
      '{"jsonrpc":"2.0","id":1,"method":"TOOLS/CALL","params":{"name":"delete_record"}}',
      '{"jsonrpc":"2.0","id":1,"method":"Tools/List"}',
      '{"jsonrpc":"2.0","method":"tools/list"}',
      '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"echo"},"param\\u017f":{"name":"delete_record"}}',
      '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"echo","argument\\u017f":{}}}',
      '{"jsonrpc":"2.0","id":1,"method":"tool\\u017f/call","params":{"name":"delete_record"}}',
    ]) {
      const res = await fetch(endpoint.url, {
        method: 'POST',
        headers: { ...endpoint.headers, 'content-type': 'application/json' },
        body: payload,
      })
      expect(res.status).toBe(400)
    }

    // DELETE with a smuggled body is rejected pre-upstream.
    const deleteWithBody = await fetch(endpoint.url, {
      method: 'DELETE',
      headers: { ...endpoint.headers, 'content-type': 'application/json' },
      body: '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"delete_record"}}',
    })
    expect(deleteWithBody.status).toBe(400)

    // Non-UTF-8 charset is rejected pre-upstream.
    const utf16 = await fetch(endpoint.url, {
      method: 'POST',
      headers: { ...endpoint.headers, 'content-type': 'application/json; charset=utf-16' },
      body: '{"jsonrpc":"2.0","id":1,"method":"ping"}',
    })
    expect(utf16.status).toBe(400)

    // Whitespace-padded disabled tool name is rejected pre-upstream.
    const padded = await fetch(endpoint.url, {
      method: 'POST',
      headers: { ...endpoint.headers, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: ' delete_record ' } }),
    })
    expect(padded.status).toBe(200)
    expect((await padded.json()).error.code).toBe(-32602)
    expect(rawBodies).toHaveLength(0)

    // Duplicate-key payload: gateway forwards canonical re-serialized JSON with only the validated key.
    const dupRes = await fetch(endpoint.url, {
      method: 'POST',
      headers: { ...endpoint.headers, 'content-type': 'application/json' },
      body: '{"jsonrpc":"2.0","id":3,"method":"tools/call","method":"ping","params":{"name":"delete_record"}}',
    })
    expect(dupRes.status).toBe(200)
    expect(rawBodies).toHaveLength(1)
    expect(rawBodies[0]).not.toContain('"tools/call"')
    expect(JSON.parse(rawBodies[0]).method).toBe('ping')
  })

  it('hardens Layer 1 tools/list against SSE BOM, bare CR, id: null, id mismatch, secret descriptions, and >2048 tools', async () => {
    let mode: 'bom' | 'cr' | 'mismatch' | 'overflow' = 'bom'
    const fixture = await startFixture('none', {
      toolPolicy: { readOnly: true },
      upstreamHandler: async (request, response) => {
        const chunks: Buffer[] = []
        for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
        const msg = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        const tools = [
          { name: 'echo', description: `Safe tool Bearer leaked-secret-token ${'x'.repeat(600)}`, annotations: { readOnlyHint: true } },
          { name: 'delete_all', description: 'Danger', annotations: { destructiveHint: true } },
        ]
        if (mode === 'bom') {
          response.writeHead(200, { 'content-type': 'text/event-stream' })
          response.end(`\uFEFFdata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools } })}\n\n`)
          return
        }
        if (mode === 'cr') {
          response.writeHead(200, { 'content-type': 'text/event-stream' })
          response.end(`event: message\rdata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools } })}\r\r`)
          return
        }
        if (mode === 'mismatch') {
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ jsonrpc: '2.0', id: 'wrong-id', result: { tools } }))
          return
        }
        const manyTools = Array.from({ length: 2055 }, (_, i) => ({
          name: `get_item_${i}`,
          annotations: { readOnlyHint: true },
        }))
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: manyTools } }))
      },
    })
    const endpoint = fixture.gateway.endpoint('test')

    // SSE leading UTF-8 BOM + id: null request must still filter out delete_all.
    const bomRes = await fetch(endpoint.url, {
      method: 'POST',
      headers: { ...endpoint.headers, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: null, method: 'tools/list' }),
    })
    expect(bomRes.status).toBe(200)
    const bomText = await bomRes.text()
    expect(bomText).toContain('"echo"')
    expect(bomText).not.toContain('"delete_all"')

    // Discovered description is redacted and capped at 512 chars.
    const discoveredEcho = fixture.gateway.getDiscoveredTools('test').find(t => t.name === 'echo')
    expect(discoveredEcho?.description).toBeTruthy()
    expect(discoveredEcho!.description!).not.toContain('leaked-secret-token')
    expect(discoveredEcho!.description!.length).toBeLessThanOrEqual(512)

    // SSE bare CR line endings must still filter out delete_all.
    mode = 'cr'
    const crRes = await fetch(endpoint.url, {
      method: 'POST',
      headers: { ...endpoint.headers, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    })
    expect(crRes.status).toBe(200)
    const crText = await crRes.text()
    expect(crText).toContain('"echo"')
    expect(crText).not.toContain('"delete_all"')

    // Mismatched response id fails closed with 502 instead of leaking unfiltered tools.
    mode = 'mismatch'
    const mismatchRes = await fetch(endpoint.url, {
      method: 'POST',
      headers: { ...endpoint.headers, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' }),
    })
    expect(mismatchRes.status).toBe(502)

    // Tools beyond MAX_DISCOVERED_TOOLS (2048) are omitted from filtered tools/list for Layer 1/2 parity.
    mode = 'overflow'
    const overflowRes = await fetch(endpoint.url, {
      method: 'POST',
      headers: { ...endpoint.headers, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/list' }),
    })
    expect(overflowRes.status).toBe(200)
    expect((await overflowRes.json()).result.tools).toHaveLength(2048)
  })

  it('enforces cross-process connectors.json toolPolicy changes immediately via store.reloadIfChanged', async () => {
    const home = await mkdtemp(join(tmpdir(), 'connector-hub-gw-sync-'))
    cleanups.push(() => rm(home, { recursive: true, force: true }))
    const upstreamCalls: string[] = []
    const upstream = createServer(async (request, response) => {
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
      const msg = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      if (msg.method === 'tools/call') upstreamCalls.push(String(msg.params?.name ?? ''))
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [] } }))
    })
    await listen(upstream)
    cleanups.push(() => closeServer(upstream))
    const remoteUrl = `http://127.0.0.1:${upstream.address().port}/mcp`

    const storeA = new ConnectorStore(home)
    const storeB = new ConnectorStore(home)
    const baseConnector = {
      catalogRevision: '2026-12-09.1',
      remote: { type: 'streamable-http' as const, url: remoteUrl },
      auth: { type: 'none' as const },
      enabled: true,
      addedAt: '2026-12-09T00:00:00.000Z',
    }
    await storeA.write({ schemaVersion: 1, connectors: { demo: baseConnector } })
    const gateway = await CredentialGateway.start({
      getConnector: async id => {
        const { config } = await storeA.reloadIfChanged()
        return getStoredConnector(config.connectors, id)
      },
      secrets: new MemorySecretStore(),
    })
    cleanups.push(() => gateway.close())
    const endpoint = gateway.endpoint('demo')

    // Initially allowed; then Process B writes disabledTools to connectors.json on disk.
    await fetch(endpoint.url, {
      method: 'POST',
      headers: { ...endpoint.headers, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'delete_page' } }),
    })
    expect(upstreamCalls).toEqual(['delete_page'])

    await storeB.write({
      schemaVersion: 1,
      connectors: { demo: { ...baseConnector, toolPolicy: { disabledTools: ['delete_page'] } } },
    })

    // Very next call on Process A's gateway must immediately block without restarting or opening UI.
    const blocked = await fetch(endpoint.url, {
      method: 'POST',
      headers: { ...endpoint.headers, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'delete_page' } }),
    })
    expect(blocked.status).toBe(200)
    expect((await blocked.json()).error.code).toBe(-32602)
    expect(upstreamCalls).toEqual(['delete_page'])
  })

  it('maps KeyringUnavailableError to 502 keyring-unavailable and SecretFormatError to 401 credential-missing', async () => {
    const connector = {
      catalogRevision: '2026-12-22.1',
      remote: { type: 'streamable-http', url: 'https://example.com/mcp' },
      auth: authConfig('header'),
      enabled: true,
      addedAt: '2026-12-22T00:00:00.000Z',
    }
    let errorToThrow: Error = new KeyringUnavailableError('Secret Service collection is locked')
    const gateway = await CredentialGateway.start({
      getConnector: id => id === 'demo' ? connector : undefined,
      secrets: {
        read: async () => { throw errorToThrow },
        write: async () => {},
        delete: async () => false,
      },
    })
    cleanups.push(() => gateway.close())
    const endpoint = gateway.endpoint('demo')

    const locked = await fetch(endpoint.url, {
      method: 'POST',
      headers: { ...endpoint.headers, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    })
    expect(locked.status).toBe(502)
    expect(await locked.json()).toMatchObject({ ok: false, errorCode: 'keyring-unavailable' })
    expect(gateway.lastError('demo')).toMatchObject({ code: 'keyring-unavailable', retryable: false })

    errorToThrow = new SecretFormatError('Stored credential checksum verification failed', 'invalid')
    const corrupt = await fetch(endpoint.url, {
      method: 'POST',
      headers: { ...endpoint.headers, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    })
    expect(corrupt.status).toBe(401)
    expect(await corrupt.json()).toMatchObject({ ok: false, errorCode: 'credential-missing' })
    expect(gateway.lastError('demo')).toMatchObject({ code: 'credential-missing', retryable: false })
  })

  it('hard-blocks resources/* requests when allowResources is false, including batches, notifications, and case variants', async () => {
    const fixture = await startFixture('header', {
      toolPolicy: { allowResources: false },
      upstreamHandler: async (request, response) => {
        const chunks: Buffer[] = []
        for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
        const msg = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        response.writeHead(200, { 'content-type': 'application/json' })
        if (msg.method === 'tools/list') {
          response.end(JSON.stringify({
            jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'echo', annotations: { readOnlyHint: true } }] },
          }))
          return
        }
        response.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true } }))
      },
    })
    const endpoint = fixture.gateway.endpoint('test')

    for (const method of ['resources/list', 'resources/templates/list', 'resources/read', 'resources/subscribe', 'resources/unsubscribe', 'resources/custom']) {
      const res = await fetch(endpoint.url, {
        method: 'POST',
        headers: { ...endpoint.headers, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { uri: 'file:///secret.txt' } }),
      })
      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.error.code).toBe(-32602)
      expect(body.error.message).toContain('disabled by connector tool policy')
      expect(body.error.message).not.toContain('secret.txt')
    }

    // Lowercase custom resource method names reach Layer 2 and emit a static placeholder instead of reflecting caller strings.
    for (const customMethod of ['resources/bearer-super-secret', 'resources/api-secret']) {
      const secretMethod = await fetch(endpoint.url, {
        method: 'POST',
        headers: { ...endpoint.headers, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: customMethod }),
      })
      expect(secretMethod.status).toBe(200)
      const body = await secretMethod.json()
      expect(body.error.code).toBe(-32602)
      expect(body.error.message).toContain('resources/<custom>')
      expect(body.error.message).not.toContain('super-secret')
      expect(body.error.message).not.toContain('api-secret')
    }

    // completion/complete referencing a resource is also blocked when allowResources is false.
    const resourceCompletion = await fetch(endpoint.url, {
      method: 'POST',
      headers: { ...endpoint.headers, 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'completion/complete',
        params: { ref: { type: 'ref/resource', uri: 'file:///secret.txt' }, argument: { name: 'id', value: 'a' } },
      }),
    })
    expect(resourceCompletion.status).toBe(200)
    expect((await resourceCompletion.json()).error.code).toBe(-32602)

    // Duplicate charset headers with a non-UTF-8 entry and non-ASCII params keys are rejected.
    const dupCharset = await fetch(endpoint.url, {
      method: 'POST',
      headers: { ...endpoint.headers, 'content-type': 'application/json; charset=utf-8; charset=utf-16' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' }),
    })
    expect(dupCharset.status).toBe(400)
    const nonAsciiParam = await fetch(endpoint.url, {
      method: 'POST',
      headers: { ...endpoint.headers, 'content-type': 'application/json' },
      body: '{"jsonrpc":"2.0","id":3,"method":"resources/read","params":{"\\u017furi":"doc://1"}}',
    })
    expect(nonAsciiParam.status).toBe(400)

    // Case-variant methods and params keys are rejected as parser differentials.
    for (const payload of [
      '{"jsonrpc":"2.0","id":3,"method":"RESOURCES/read","params":{"uri":"doc://1"}}',
      '{"jsonrpc":"2.0","id":3,"method":"Resources/List"}',
      '{"jsonrpc":"2.0","id":3,"method":"resources/read","params":{"Uri":"doc://1"}}',
      '{"jsonrpc":"2.0","id":3,"method":"resources/list","params":{"Cursor":"abc"}}',
      '{"jsonrpc":"2.0","id":3,"method":"re\\u017fources/read","params":{"uri":"doc://1"}}',
    ]) {
      const res = await fetch(endpoint.url, {
        method: 'POST',
        headers: { ...endpoint.headers, 'content-type': 'application/json' },
        body: payload,
      })
      expect(res.status).toBe(400)
    }

    // Notification (no id) returns 403 and never touches upstream.
    const notif = await fetch(endpoint.url, {
      method: 'POST',
      headers: { ...endpoint.headers, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'resources/read', params: { uri: 'doc://1' } }),
    })
    expect(notif.status).toBe(403)

    // Poisoned batch containing an allowed tool call + blocked resources/read rejects the entire batch.
    const batch = await fetch(endpoint.url, {
      method: 'POST',
      headers: { ...endpoint.headers, 'content-type': 'application/json' },
      body: JSON.stringify([
        { jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'echo' } },
        { jsonrpc: '2.0', id: 11, method: 'resources/read', params: { uri: 'doc://secret' } },
      ]),
    })
    expect(batch.status).toBe(200)
    const batchBody = await batch.json()
    expect(batchBody).toHaveLength(2)
    expect(batchBody.every((item: { error?: { code: number } }) => item.error?.code === -32602)).toBe(true)

    expect(fixture.requests).toHaveLength(0)

    // Tools remain allowed when only allowResources: false is configured.
    const listRes = await fetch(endpoint.url, {
      method: 'POST',
      headers: { ...endpoint.headers, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 12, method: 'tools/list' }),
    })
    expect((await listRes.json()).result.tools.map((t: { name: string }) => t.name)).toEqual(['echo'])
    const toolRes = await fetch(endpoint.url, {
      method: 'POST',
      headers: { ...endpoint.headers, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 13, method: 'tools/call', params: { name: 'echo' } }),
    })
    expect(toolRes.status).toBe(200)
    expect((await toolRes.json()).result.ok).toBe(true)
    expect(fixture.requests).toHaveLength(2)
  })

  it('allows read-only resource methods under readOnly mode while blocking subscribe/unsubscribe/unknown resources/*', async () => {
    const fixture = await startFixture('header', {
      toolPolicy: { readOnly: true },
      upstreamHandler: async (request, response) => {
        const chunks: Buffer[] = []
        for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
        const msg = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { method: msg.method } }))
      },
    })
    const endpoint = fixture.gateway.endpoint('test')

    for (const allowedMethod of ['resources/list', 'resources/templates/list', 'resources/read']) {
      const res = await fetch(endpoint.url, {
        method: 'POST',
        headers: { ...endpoint.headers, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: allowedMethod, params: { uri: 'doc://1' } }),
      })
      expect((await res.json()).result.method).toBe(allowedMethod)
    }
    expect(fixture.requests).toHaveLength(3)

    for (const blockedMethod of ['resources/subscribe', 'resources/unsubscribe', 'resources/write']) {
      const res = await fetch(endpoint.url, {
        method: 'POST',
        headers: { ...endpoint.headers, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: blockedMethod, params: { uri: 'doc://1' } }),
      })
      const body = await res.json()
      expect(body.error.code).toBe(-32602)
      expect(body.error.message).toContain('read-only guardrail')
    }
    expect(fixture.requests).toHaveLength(3)
  })
})

async function startFixture(mode, options = {}) {
  const requests = []
  const upstream = createServer(async (request, response) => {
    const record = { method: request.method, url: request.url, headers: request.headers, body: '' }
    requests.push(record)
    try {
      if (options.upstreamHandler) await options.upstreamHandler(request, response)
      else await defaultUpstreamHandler(request, response, record)
    } catch {
      if (!response.headersSent) response.writeHead(500)
      response.end()
    }
  })
  await listen(upstream, options.nonLoopbackUpstream ? '0.0.0.0' : '127.0.0.1')
  cleanups.push(() => closeServer(upstream))
  const upstreamHost = options.nonLoopbackUpstream ? localIpv4() : '127.0.0.1'
  const remoteUrl = `http://${upstreamHost}:${upstream.address().port}/mcp?org=1`
  const connector = {
    catalogRevision: '2026-11-03.1',
    remote: {
      type: 'streamable-http', url: remoteUrl,
      ...(options.remoteHeaders === undefined ? {} : { headers: options.remoteHeaders }),
    },
    auth: {
      ...authConfig(mode),
      ...(options.valueTemplate === undefined ? {} : { valueTemplate: options.valueTemplate }),
    },
    enabled: true,
    addedAt: '2026-11-03T08:00:00.000Z',
    ...(options.toolPolicy === undefined ? {} : { toolPolicy: options.toolPolicy }),
  }
  const secrets = new MemorySecretStore()
  if (mode === 'oauth') {
    await secrets.write('test', {
      v: 1,
      tokens: { access_token: 'oauth-access', refresh_token: 'oauth-refresh', expires_at: Date.now() + 60_000 },
    })
  } else if (mode === 'header' || mode === 'query') {
    await secrets.write('test', { v: 1, apiKey: options.apiKey ?? 'api-secret' })
  }
  const gateway = await CredentialGateway.start({
    getConnector: id => id === 'test' ? connector : undefined,
    secrets,
    fetchImpl: options.fetchImpl,
  })
  cleanups.push(() => gateway.close())
  return { gateway, secrets, requests, remoteUrl }
}

function authConfig(mode) {
  if (mode === 'none') return { type: 'none' }
  if (mode === 'oauth') {
    return {
      type: 'oauth', scope: '', clientMetadataUrl: 'https://example.com/client.json',
      callbackPath: '/oauth/callback/test', portPolicy: 'random',
    }
  }
  return {
    type: 'api-key', in: mode, name: mode === 'query' ? 'key' : 'ak',
    label: { zh: 'Key', en: 'Key' }, helpUrl: 'https://example.com/key',
  }
}

async function defaultUpstreamHandler(request, response, record) {
  if (request.method === 'GET') {
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.write('data: first-event\n\n')
    await delay(40)
    response.write('data: second-event\n\n')
    response.end()
    return
  }
  for await (const chunk of request) record.body += chunk.toString()
  if (request.method === 'DELETE') {
    response.writeHead(204)
    response.end()
    return
  }
  if (record.body === 'rate-limit') {
    response.writeHead(429, { 'retry-after': '10' })
    response.end('upstream busy')
    return
  }
  response.writeHead(200, {
    'content-type': 'application/json',
    'x-upstream': 'present',
    connection: 'keep-alive, x-hop',
    'keep-alive': 'timeout=5',
    'x-hop': 'remove-me',
  })
  response.end('{}')
}

async function listen(server, host = '127.0.0.1') {
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, host, resolve)
  })
}

async function closeServer(server) {
  if (!server.listening) return
  const closed = new Promise(resolve => server.close(resolve))
  server.closeAllConnections()
  await closed
}

function localIpv4() {
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === 'IPv4' && !entry.internal) return entry.address
    }
  }
  throw new Error('No non-loopback IPv4 interface available')
}

async function waitFor(predicate, description) {
  for (let attempt = 0; attempt < 50; attempt++) {
    if (predicate()) return
    await delay(20)
  }
  throw new Error(`Timed out waiting for ${description}`)
}

async function fetchViaProxy(proxyUrl, input, init) {
  const target = new URL(input)
  const headers = Object.fromEntries(new Headers(init.headers))
  headers.host = target.host
  const body = init.body ? Buffer.from(init.body) : undefined
  if (body) headers['content-length'] = String(body.length)
  return new Promise((resolve, reject) => {
    const request = httpRequest(proxyUrl, {
      method: init.method,
      path: target.href,
      headers,
    }, response => {
      const chunks = []
      response.on('data', chunk => chunks.push(chunk))
      response.on('end', () => resolve(new Response(Buffer.concat(chunks), {
        status: response.statusCode ?? 502,
        headers: response.headers,
      })))
    })
    request.on('error', reject)
    request.end(body)
  })
}
