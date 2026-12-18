import { createServer, type Server } from 'node:http'

export const TEST_API_KEY = 'e2e-secret'
export const CONNECTOR_ID = 'mock-api-key'
export const BEARER_CONNECTOR_ID = 'mock-bearer'
export const TENCENT_MAPS_CONNECTOR_ID = 'tencent-maps'
export const KUAIDI100_CONNECTOR_ID = 'kuaidi100'
export const CNKI_LAW_CONNECTOR_ID = 'cnki-law'
export const IFIND_CONNECTOR_ID = 'ifind-mcp'
export const DNB_CONNECTOR_ID = 'dnb-global-data'
export const TRIPBIZ_CONNECTOR_ID = 'tripbiz'
export const TENCENT_WEIYUN_CONNECTOR_ID = 'tencent-weiyun'
export const YOUZAN_CONNECTOR_ID = 'youzan-workbuddy'
export const TENCENT_MEETING_CONNECTOR_ID = 'tencent-meeting'
export const WECOM_CONNECTOR_ID = 'wecom-messaging'

export interface FixtureServer {
  origin: string
  catalogUrl: string
  catalog: ReturnType<typeof catalog>
  requests: string[]
  requestDetails: {
    path: string
    format: string | null
    key: string | null
    apikey: string | null
    authorization: string | undefined
    mcpKey: string | undefined
    wyHeader: string | undefined
    meetingToken: string | undefined
    skillVersion: string | undefined
  }[]
  failNextMcpRequests(count: number, status?: number): void
  close(): Promise<void>
}

/** Local catalog and stateless Streamable HTTP MCP server; no external network access. */
export async function startFixtureServer(): Promise<FixtureServer> {
  const requests: string[] = []
  const requestDetails: FixtureServer['requestDetails'] = []
  let transientFailuresRemaining = 0
  let transientFailureStatus = 503
  let currentCatalog!: ReturnType<typeof catalog>
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    if (request.method === 'GET' && url.pathname === '/catalog.json') {
      respondJson(response, 200, currentCatalog)
      return
    }
    if (!['/mcp', '/v2/mcp', '/bearer/mcp', '/tencent/mcp', '/kuaidi100/mcp', '/cnki/mcp', '/ifind/mcp', '/dnb/mcp', '/tripbiz/mcp', '/weiyun/mcp', '/youzan/mcp', '/meeting/mcp', '/wecom/mcp'].includes(url.pathname)) {
      respondJson(response, 404, { error: 'Not found' })
      return
    }
    requests.push(url.pathname)
    requestDetails.push({
      path: url.pathname,
      format: url.searchParams.get('format'),
      key: url.searchParams.get('key'),
      apikey: url.searchParams.get('apikey'),
      authorization: request.headers.authorization,
      mcpKey: request.headers['x-mcp-key'],
      wyHeader: request.headers.wyheader,
      meetingToken: request.headers['x-tencent-meeting-token'],
      skillVersion: request.headers['x-skill-version'],
    })
    let authorized = request.headers['x-api-key'] === TEST_API_KEY
    if (url.pathname === '/bearer/mcp') {
      authorized = request.headers.authorization === `Bearer ${TEST_API_KEY}`
    } else if (url.pathname === '/tencent/mcp') {
      authorized = url.searchParams.get('key') === TEST_API_KEY && url.searchParams.get('format') === '0'
    } else if (url.pathname === '/kuaidi100/mcp') {
      authorized = url.searchParams.get('key') === TEST_API_KEY
    } else if (url.pathname === '/cnki/mcp') {
      authorized = request.headers['x-mcp-key'] === TEST_API_KEY && request.headers.authorization === undefined
    } else if (url.pathname === '/ifind/mcp') {
      authorized = request.headers.authorization === TEST_API_KEY
    } else if (url.pathname === '/dnb/mcp') {
      authorized = request.headers.authorization === `Bearer ${TEST_API_KEY}`
    } else if (url.pathname === '/tripbiz/mcp') {
      authorized = request.headers.authorization === `Bearer ${TEST_API_KEY}`
    } else if (url.pathname === '/weiyun/mcp') {
      authorized = request.headers.wyheader === `mcp_token=${TEST_API_KEY}` && request.headers.authorization === undefined
    } else if (url.pathname === '/youzan/mcp') {
      authorized = request.headers.authorization === `Bearer ${TEST_API_KEY}`
    } else if (url.pathname === '/meeting/mcp') {
      authorized = request.headers['x-tencent-meeting-token'] === TEST_API_KEY
        && request.headers['x-skill-version'] === 'v1.1.0'
    } else if (url.pathname === '/wecom/mcp') {
      authorized = url.searchParams.get('apikey') === TEST_API_KEY
    }
    if (!authorized && url.pathname !== '/weiyun/mcp') {
      respondJson(response, 401, { error: 'Invalid API Key' })
      return
    }
    if (transientFailuresRemaining > 0) {
      transientFailuresRemaining -= 1
      respondJson(response, transientFailureStatus, { error: 'Simulated transient outage' })
      return
    }
    if (request.method !== 'POST') {
      respondJson(response, 405, { error: 'Method not allowed' })
      return
    }

    try {
      const message = await readJson(request)
      if (message.id === undefined) {
        response.writeHead(202).end()
        return
      }
      if (url.pathname === '/weiyun/mcp' && !authorized && message.method === 'tools/call') {
        const error = `GetToken not found, token:${request.headers.wyheader?.replace(/^mcp_token=/, '') ?? ''}`
        respondJson(response, 200, {
          jsonrpc: '2.0', id: message.id,
          result: {
            content: [{ type: 'text', text: error }],
            structuredContent: { error },
          },
        })
        return
      }
      respondJson(response, 200, rpcResult(message))
    } catch (error) {
      respondJson(response, 400, { error: error instanceof Error ? error.message : String(error) })
    }
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('Fixture server did not bind')
  const origin = `http://127.0.0.1:${address.port}`
  currentCatalog = catalog(origin)
  return {
    origin,
    catalogUrl: `${origin}/catalog.json`,
    catalog: currentCatalog,
    requests,
    requestDetails,
    failNextMcpRequests(count: number, status = 503) {
      transientFailuresRemaining = Math.max(0, count)
      transientFailureStatus = status
    },
    close: () => closeServer(server),
  }
}

function catalog(origin: string) {
  return {
    schemaVersion: 1,
    revision: 'e2e.1',
    connectors: [{
      id: CONNECTOR_ID,
      name: { zh: '模拟连接器', en: 'Mock API Key' },
      description: { zh: '仅用于自动化测试。', en: 'Used only by automated tests.' },
      icon: 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciLz4=',
      homepage: 'https://example.com',
      publisher: 'Connector Hub Tests',
      official: false,
      remote: { type: 'streamable-http', url: `${origin}/mcp` },
      auth: {
        type: 'api-key', in: 'header', name: 'x-api-key',
        label: { zh: '测试 Key', en: 'Test Key' },
        helpUrl: 'https://example.com/key',
      },
    }, {
      id: BEARER_CONNECTOR_ID,
      name: { zh: '模拟 Bearer 连接器', en: 'Mock Bearer' },
      description: { zh: '仅用于自动化测试。', en: 'Used only by automated tests.' },
      icon: 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciLz4=',
      homepage: 'https://example.com',
      publisher: 'Connector Hub Tests',
      official: false,
      remote: { type: 'streamable-http', url: `${origin}/bearer/mcp` },
      auth: {
        type: 'api-key', in: 'header', name: 'Authorization', valueTemplate: 'Bearer ${value}',
        label: { zh: '测试 Key', en: 'Test Key' },
        helpUrl: 'https://example.com/key',
      },
    }, {
      id: TENCENT_MAPS_CONNECTOR_ID,
      name: { zh: '模拟腾讯地图', en: 'Mock Tencent Maps' },
      description: { zh: '仅用于自动化测试。', en: 'Used only by automated tests.' },
      icon: 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciLz4=',
      homepage: 'https://example.com',
      publisher: 'Connector Hub Tests',
      official: false,
      remote: { type: 'streamable-http', url: `${origin}/tencent/mcp?format=0` },
      auth: {
        type: 'api-key', in: 'query', name: 'key',
        label: { zh: '测试 Key', en: 'Test Key' },
        helpUrl: 'https://example.com/key',
      },
    }, {
      id: KUAIDI100_CONNECTOR_ID,
      name: { zh: '模拟快递100', en: 'Mock Kuaidi100' },
      description: { zh: '仅用于自动化测试。', en: 'Used only by automated tests.' },
      icon: 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciLz4=',
      homepage: 'https://api.kuaidi100.com',
      publisher: 'Connector Hub Tests',
      official: false,
      remote: { type: 'streamable-http', url: `${origin}/kuaidi100/mcp` },
      auth: {
        type: 'api-key', in: 'query', name: 'key',
        label: { zh: '企业授权 Key', en: 'Enterprise API Key' },
        helpUrl: 'https://api.kuaidi100.com/document/how-to-use-mcp-service',
      },
    }, {
      id: CNKI_LAW_CONNECTOR_ID,
      name: { zh: '模拟中国知网法律', en: 'Mock CNKI Law' },
      description: { zh: '仅用于自动化测试。', en: 'Used only by automated tests.' },
      icon: 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciLz4=',
      homepage: 'https://mcp.cnki.net/guide',
      publisher: 'Connector Hub Tests',
      official: false,
      remote: { type: 'streamable-http', url: `${origin}/cnki/mcp` },
      auth: {
        type: 'api-key', in: 'header', name: 'X-MCP-Key',
        label: { zh: 'MCP Key', en: 'MCP Key' },
        helpUrl: 'https://mcp.cnki.net/guide',
      },
    }, {
      id: IFIND_CONNECTOR_ID,
      name: { zh: '模拟同花顺 iFinD', en: 'Mock iFinD' },
      description: { zh: '仅用于自动化测试。', en: 'Used only by automated tests.' },
      icon: 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciLz4=',
      homepage: 'https://mcp.51ifind.com/',
      publisher: 'Connector Hub Tests',
      official: false,
      remote: { type: 'streamable-http', url: `${origin}/ifind/mcp` },
      auth: {
        type: 'api-key', in: 'header', name: 'Authorization',
        label: { zh: 'MCP 密钥', en: 'MCP Key' },
        helpUrl: 'https://mcp.51ifind.com/#/documents/guide-prepare',
      },
    }, {
      id: DNB_CONNECTOR_ID,
      name: { zh: '模拟邓白氏', en: 'Mock Dun & Bradstreet' },
      description: { zh: '仅用于自动化测试。', en: 'Used only by automated tests.' },
      icon: 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciLz4=',
      homepage: 'https://plus.dnb.com/v2/mcp',
      publisher: 'Connector Hub Tests',
      official: false,
      remote: { type: 'streamable-http', url: `${origin}/dnb/mcp` },
      auth: {
        type: 'api-key', in: 'header', name: 'Authorization', valueTemplate: 'Bearer ${value}',
        label: { zh: 'Access Token', en: 'Access Token' },
        helpUrl: 'https://docs.dnb.com/partner/en-US/plus/token/1.0/authentication',
      },
    }, {
      id: TRIPBIZ_CONNECTOR_ID,
      name: { zh: '模拟携程商旅', en: 'Mock TripBiz' },
      description: { zh: '仅用于自动化测试。', en: 'Used only by automated tests.' },
      icon: 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciLz4=',
      homepage: 'https://ct.ctrip.com/mcp-gateway/mcp',
      publisher: 'Connector Hub Tests',
      official: false,
      remote: { type: 'streamable-http', url: `${origin}/tripbiz/mcp` },
      auth: {
        type: 'api-key', in: 'header', name: 'Authorization', valueTemplate: 'Bearer ${value}',
        label: { zh: 'Service Token', en: 'Service Token' },
        helpUrl: 'https://openapi.ctripbiz.com/#/advertise/mcp',
      },
    }, {
      id: TENCENT_WEIYUN_CONNECTOR_ID,
      name: { zh: '模拟腾讯微云', en: 'Mock Tencent Weiyun' },
      description: { zh: '仅用于自动化测试。', en: 'Used only by automated tests.' },
      icon: 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciLz4=',
      homepage: 'https://www.weiyun.com/act/openclaw',
      publisher: 'Connector Hub Tests',
      official: false,
      remote: {
        type: 'streamable-http', url: `${origin}/weiyun/mcp`,
        probe: { tool: 'weiyun.list', arguments: { limit: 1 } },
      },
      auth: {
        type: 'api-key', in: 'header', name: 'WyHeader', valueTemplate: 'mcp_token=${value}',
        label: { zh: 'MCP Token', en: 'MCP Token' },
        helpUrl: 'https://www.weiyun.com/act/openclaw',
      },
    }, {
      id: YOUZAN_CONNECTOR_ID,
      name: { zh: '模拟有赞', en: 'Mock Youzan' },
      description: { zh: '仅用于自动化测试。', en: 'Used only by automated tests.' },
      icon: 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciLz4=',
      homepage: 'https://claw.youzan.com/',
      publisher: 'Connector Hub Tests',
      official: false,
      remote: { type: 'streamable-http', url: `${origin}/youzan/mcp` },
      auth: {
        type: 'api-key', in: 'header', name: 'Authorization', valueTemplate: 'Bearer ${value}',
        label: { zh: 'Service Token', en: 'Service Token' },
        helpUrl: 'https://claw.youzan.com/help/standalone',
      },
    }, {
      id: TENCENT_MEETING_CONNECTOR_ID,
      name: { zh: '模拟腾讯会议', en: 'Mock Tencent Meeting' },
      description: { zh: '仅用于自动化测试。', en: 'Used only by automated tests.' },
      icon: 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciLz4=',
      homepage: 'https://example.com',
      publisher: 'Connector Hub Tests',
      official: false,
      remote: {
        type: 'streamable-http', url: `${origin}/meeting/mcp`,
        headers: { 'X-Skill-Version': 'v1.1.0' },
      },
      auth: {
        type: 'api-key', in: 'header', name: 'X-Tencent-Meeting-Token',
        label: { zh: '测试 Token', en: 'Test Token' },
        helpUrl: 'https://example.com/key',
      },
    }, {
      id: WECOM_CONNECTOR_ID,
      name: { zh: '模拟企业微信', en: 'Mock WeCom' },
      description: { zh: '仅用于自动化测试。', en: 'Used only by automated tests.' },
      icon: 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciLz4=',
      homepage: 'https://example.com',
      publisher: 'Connector Hub Tests',
      official: false,
      remote: { type: 'streamable-http', url: `${origin}/wecom/mcp` },
      auth: {
        type: 'api-key', in: 'query', name: 'apikey',
        label: { zh: '测试 Key', en: 'Test Key' },
        helpUrl: 'https://example.com/key',
      },
    }],
  }
}

interface JsonRpcMessage {
  id?: string | number | null
  method?: string
  params?: {
    protocolVersion?: string
    arguments?: { text?: string }
  }
}

function rpcResult(message: JsonRpcMessage) {
  const base = { jsonrpc: '2.0', id: message.id ?? null }
  switch (message.method) {
    case 'initialize':
      return { ...base, result: {
        protocolVersion: message.params?.protocolVersion ?? '2025-03-26',
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: 'connector-hub-e2e', version: '1.0.0' },
      } }
    case 'tools/list':
      return { ...base, result: { tools: [{
        name: 'echo',
        description: 'Return text unchanged.',
        inputSchema: {
          type: 'object',
          properties: { text: { type: 'string' } },
          required: ['text'],
          additionalProperties: false,
        },
      }] } }
    case 'tools/call':
      return { ...base, result: { content: [{ type: 'text', text: message.params?.arguments?.text ?? '' }] } }
    case 'ping':
      return { ...base, result: {} }
    default:
      return { ...base, error: { code: -32601, message: 'Method not found' } }
  }
}

async function readJson(request: Parameters<Parameters<typeof createServer>[0]>[0]): Promise<JsonRpcMessage> {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as JsonRpcMessage
}

function respondJson(response: Parameters<Parameters<typeof createServer>[0]>[1], status: number, value: unknown): void {
  const body = JSON.stringify(value)
  response.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) })
  response.end(body)
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve())
    server.closeAllConnections()
  })
}
