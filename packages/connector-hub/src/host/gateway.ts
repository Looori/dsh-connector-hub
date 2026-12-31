import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { lookup as dnsLookup } from 'node:dns/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { StoredConnector } from '../shared/config'
import {
  isBlockedIpAddress,
  isExactLoopbackHost,
  isIpLiteral,
  validateCustomHeaderSecret,
  validateCustomRemoteUrl,
} from '../shared/custom-connector'
import {
  classifyConnectorError,
  type ConnectorErrorCode,
} from '../shared/status'
import {
  evaluateToolPolicy,
  extractToolAnnotations,
  hasActiveToolPolicy,
  MAX_TOOL_NAME_LENGTH,
  READ_ONLY_RESOURCE_METHODS,
  type ConnectorToolPolicy,
  type ToolBlockReason,
  type UpstreamToolSummary,
} from '../shared/tool-policy'
import {
  OAuthReauthorizationError,
  OAuthRefreshPermanentError,
  OAuthRefreshTransientError,
  type OAuthTokenRefresher,
} from './oauth-refresh'
import { KeyringUnavailableError, SecretFormatError, type ApiKeySecret, type OAuthSecret, type SecretStore } from './secrets'
import { redactText, safeErrorMessage } from './redact'

export const GATEWAY_HEADER = 'X-Connector-Hub-Key'
export const MAX_REQUEST_BODY_BYTES = 4 * 1024 * 1024
export const MAX_TOOLS_LIST_RESPONSE_BYTES = 16 * 1024 * 1024
const MAX_DISCOVERED_TOOLS = 2048
const MAX_TOOL_DESCRIPTION_LENGTH = 512

// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_GLOBAL_PATTERN = /[\x00-\x1f\x7f]/g
const PRINTABLE_ASCII_PATTERN = /^[\x20-\x7e]+$/
const ENVELOPE_KEYS = new Set(['jsonrpc', 'id', 'method', 'params'])
const TOOL_AND_RESOURCE_PARAMS_KEYS = new Set(['name', 'arguments', 'cursor', 'uri'])
const KNOWN_RESOURCE_METHODS = new Set([
  'resources/list',
  'resources/templates/list',
  'resources/read',
  'resources/subscribe',
  'resources/unsubscribe',
])

const FORWARD_REQUEST_HEADERS = [
  'accept',
  'content-type',
  'mcp-session-id',
  'mcp-protocol-version',
  'last-event-id',
] as const
const HOP_BY_HOP_HEADERS = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade', 'host', 'content-length', 'content-encoding',
])

export interface CredentialGatewayOptions {
  getConnector(id: string): StoredConnector | undefined | Promise<StoredConnector | undefined>
  secrets: SecretStore
  /** Test-only deterministic key; production uses 32 random bytes. */
  hubKey?: string
  /** Defaults to global fetch so DSH's installed dispatcher remains effective. */
  fetchImpl?: typeof globalThis.fetch
  /** Optional DNS lookup override for testing custom connector SSRF guards. */
  lookupImpl?: (hostname: string) => Promise<Array<{ address: string }>>
  oauthRefresher?: OAuthTokenRefresher
  onToolsDiscovered?: (id: string, tools: UpstreamToolSummary[]) => void
  now?: () => Date
}

interface ParsedPostRequest {
  kind: 'jsonrpc' | 'opaque' | 'invalid-json'
  isBatch: boolean
  raw: unknown
  messages: Record<string, unknown>[]
  toolsListRequests: Map<string, boolean>
}

export interface GatewayErrorRecord {
  seq: number
  code: ConnectorErrorCode | null
  retryable: boolean
  summary: string
  updatedAt: string
}

export class CredentialGateway {
  readonly hubKey: string
  private readonly getConnector: CredentialGatewayOptions['getConnector']
  private readonly secrets: SecretStore
  private readonly fetchImpl: typeof globalThis.fetch
  private readonly usingDefaultFetch: boolean
  private readonly lookupImpl?: CredentialGatewayOptions['lookupImpl']
  private readonly oauthRefresher?: OAuthTokenRefresher
  private readonly onToolsDiscovered?: CredentialGatewayOptions['onToolsDiscovered']
  private readonly now: () => Date
  private readonly discoveredTools = new Map<string, Map<string, UpstreamToolSummary>>()
  private readonly lastErrors = new Map<string, GatewayErrorRecord>()
  private errorSequence = 0
  private readonly server: Server
  private gatewayOrigin: string | undefined

  private constructor(options: CredentialGatewayOptions) {
    this.getConnector = options.getConnector
    this.secrets = options.secrets
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.usingDefaultFetch = options.fetchImpl === undefined
    this.lookupImpl = options.lookupImpl
    this.oauthRefresher = options.oauthRefresher
    this.onToolsDiscovered = options.onToolsDiscovered
    this.now = options.now ?? (() => new Date())
    this.hubKey = options.hubKey ?? randomBytes(32).toString('base64url')
    this.server = createServer((request, response) => {
      void this.handle(request, response)
    })
  }

  static async start(options: CredentialGatewayOptions): Promise<CredentialGateway> {
    const gateway = new CredentialGateway(options)
    await new Promise<void>((resolve, reject) => {
      gateway.server.once('error', reject)
      gateway.server.listen(0, '127.0.0.1', () => {
        gateway.server.off('error', reject)
        resolve()
      })
    })
    const address = gateway.server.address()
    if (address === null || typeof address === 'string') throw new Error('Gateway did not bind to a TCP port')
    gateway.gatewayOrigin = `http://127.0.0.1:${address.port}`
    return gateway
  }

  /** Configuration consumed by mcp-client; the key never enters disk storage or logs. */
  endpoint(id: string): { url: string, headers: Record<string, string> } {
    if (!/^[a-z0-9-]{1,24}$/.test(id) || !this.gatewayOrigin) throw new Error('Invalid or unavailable gateway endpoint')
    return {
      url: `${this.gatewayOrigin}/c/${id}/mcp`,
      headers: { [GATEWAY_HEADER]: this.hubKey },
    }
  }

  getDiscoveredTools(id: string): UpstreamToolSummary[] {
    const entries = this.discoveredTools.get(id)
    if (!entries) return []
    return [...entries.values()]
      .map(tool => structuredClone(tool))
      .sort((left, right) => left.name.localeCompare(right.name))
  }

  clearDiscoveredTools(id: string): void {
    this.discoveredTools.delete(id)
  }

  errorSeq(): number {
    return this.errorSequence
  }

  lastError(id: string): GatewayErrorRecord | null {
    const entry = this.lastErrors.get(id)
    return entry ? { ...entry } : null
  }

  clearLastError(id: string): void {
    this.lastErrors.delete(id)
  }

  pruneErrors(activeIds: ReadonlySet<string>): void {
    for (const id of [...this.lastErrors.keys()]) {
      if (!activeIds.has(id)) this.lastErrors.delete(id)
    }
  }

  async close(): Promise<void> {
    if (!this.server.listening) return
    const closed = new Promise<void>((resolve, reject) => {
      this.server.close(error => error ? reject(error) : resolve())
    })
    this.server.closeAllConnections()
    await closed
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const abort = new AbortController()
    let routeId: string | undefined
    const activeSecrets: Array<string | undefined> = [this.hubKey]
    const extraSensitiveKeys: Array<string | undefined> = []
    const abortOnDisconnect = () => {
      if (!response.writableFinished) abort.abort()
    }
    response.once('close', abortOnDisconnect)
    try {
      const route = parseRoute(request.url ?? '/')
      if (!route) throw new GatewayHttpError(404, 'Unknown gateway route')
      if (!this.authorized(request.headers[GATEWAY_HEADER.toLowerCase()])) {
        throw new GatewayHttpError(403, 'Invalid gateway key')
      }
      routeId = route.id

      const method = request.method ?? 'GET'
      if (!['POST', 'GET', 'DELETE'].includes(method)) throw new GatewayHttpError(405, 'Method not allowed')
      const connector = await this.getConnector(route.id)
      if (!connector) throw new GatewayHttpError(404, 'Unknown connector')
      if (connector.auth.type === 'api-key') extraSensitiveKeys.push(connector.auth.name)

      const isCustom = connector.source === 'custom'
      if (isCustom) {
        const queryAuthName = connector.auth.type === 'api-key' && connector.auth.in === 'query'
          ? connector.auth.name
          : undefined
        validateCustomRemoteUrl(
          connector.remote.url,
          { queryAuthName },
          message => new GatewayHttpError(400, message),
        )
      }
      const upstream = new URL(connector.remote.url)
      if (isCustom && !isExactLoopbackHost(upstream.hostname) && !isIpLiteral(upstream.hostname)
        && (this.lookupImpl !== undefined || this.usingDefaultFetch)) {
        await assertResolvedHostAllowed(upstream.hostname, this.lookupImpl)
      }
      const headers = forwardedHeaders(request)
      for (const [name, value] of Object.entries(connector.remote.headers ?? {})) headers.set(name, value)
      const rawBody = method === 'GET' ? undefined : await readBody(request)
      const policy = connector.toolPolicy
      const policyActive = hasActiveToolPolicy(policy)
      const knownReadOnlyTools = connector.remote.probe
        ? new Set([connector.remote.probe.tool])
        : undefined

      if (method === 'DELETE' && policyActive && rawBody !== undefined && rawBody.byteLength > 0) {
        throw new GatewayHttpError(400, 'DELETE requests must not include a body while connector tool policy is active')
      }
      if (method === 'POST' && policyActive && !hasValidUtf8JsonCharset(headers.get('content-type'))) {
        throw new GatewayHttpError(400, 'Unsupported request charset while connector tool policy is active')
      }

      const parsedPost = method === 'POST' && rawBody !== undefined
        ? inspectMcpPostRequest(rawBody, policyActive)
        : undefined

      if (parsedPost?.kind === 'invalid-json') {
        respondJson(response, 400, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Invalid JSON-RPC request while connector tool policy is active' },
        })
        return
      }

      // Layer 2 guardrail: reject disallowed tools/call and resources/* before credential injection or upstream fetch.
      if (policyActive && parsedPost?.kind === 'jsonrpc') {
        const blocked = this.checkPolicyRequests(route.id, parsedPost, policy, knownReadOnlyTools, isCustom, activeSecrets, extraSensitiveKeys)
        if (blocked !== null) {
          respondJson(response, blocked.status, blocked.payload)
          return
        }
      }

      // Forward canonical re-serialized JSON whenever a policy is active to eliminate duplicate-key
      // and key-casing parser differentials between V8 and upstream JSON decoders.
      let forwardBody = rawBody
      if (policyActive && parsedPost?.kind === 'jsonrpc') {
        const canonical = Buffer.from(JSON.stringify(parsedPost.raw), 'utf8')
        const copy = new Uint8Array(canonical.byteLength)
        copy.set(canonical)
        forwardBody = copy.buffer
        headers.set('content-type', 'application/json')
      }

      const credential = await this.injectCredential(route.id, connector, upstream, headers, activeSecrets)

      let upstreamResponse = await this.fetchImpl(upstream, {
        method,
        headers,
        body: forwardBody,
        signal: abort.signal,
        ...(isCustom ? { redirect: 'manual' as const } : {}),
      })
      if (isCustom && upstreamResponse.status >= 300 && upstreamResponse.status < 400) {
        await upstreamResponse.body?.cancel().catch(() => {})
        throw new GatewayHttpError(
          502,
          'Custom connector upstream redirected (blocked to protect credentials)',
          'upstream-redirect-blocked',
        )
      }
      if (upstreamResponse.status === 401 && credential && this.oauthRefresher) {
        await upstreamResponse.body?.cancel().catch(() => {})
        const refreshed = await this.oauthRefresher.afterUnauthorized(route.id, connector, credential)
        activeSecrets.push(refreshed.tokens.access_token, refreshed.tokens.refresh_token)
        headers.set('authorization', `Bearer ${refreshed.tokens.access_token}`)
        upstreamResponse = await this.fetchImpl(upstream, {
          method,
          headers,
          body: forwardBody,
          signal: abort.signal,
          ...(isCustom ? { redirect: 'manual' as const } : {}),
        })
        if (isCustom && upstreamResponse.status >= 300 && upstreamResponse.status < 400) {
          await upstreamResponse.body?.cancel().catch(() => {})
          throw new GatewayHttpError(
            502,
            'Custom connector upstream redirected (blocked to protect credentials)',
            'upstream-redirect-blocked',
          )
        }
      }

      if (!abort.signal.aborted) {
        if (upstreamResponse.status >= 200 && upstreamResponse.status < 300) {
          this.lastErrors.delete(route.id)
        } else if (upstreamResponse.status >= 300) {
          const message = `Upstream returned HTTP ${upstreamResponse.status}`
          const classified = classifyConnectorError(message)
          this.recordError(route.id, classified.code, classified.retryable, message, activeSecrets, extraSensitiveKeys)
        }
      }

      // Layer 1 guardrail: discover upstream tools and filter tools/list responses before DSH registers them.
      if (parsedPost && parsedPost.toolsListRequests.size > 0
        && upstreamResponse.status >= 200 && upstreamResponse.status < 300) {
        await this.forwardToolsListResponse(
          route.id,
          parsedPost.toolsListRequests,
          policy,
          knownReadOnlyTools,
          isCustom,
          activeSecrets,
          extraSensitiveKeys,
          upstreamResponse,
          response,
        )
        return
      }

      writeUpstreamHeaders(response, upstreamResponse.headers)
      response.writeHead(upstreamResponse.status)
      if (upstreamResponse.body === null) response.end()
      else await pipeline(Readable.fromWeb(
        upstreamResponse.body as unknown as Parameters<typeof Readable.fromWeb>[0],
      ), response)
    } catch (error) {
      if (response.headersSent) {
        response.destroy()
        return
      }
      if (error instanceof GatewayHttpError) {
        const safe = safeErrorMessage(error, 300, activeSecrets, extraSensitiveKeys)
        if (routeId && !abort.signal.aborted) {
          this.recordError(routeId, error.errorCode ?? null, false, safe, activeSecrets, extraSensitiveKeys)
        }
        respondJson(response, error.status, {
          ok: false,
          error: safe,
          ...(error.errorCode ? { errorCode: error.errorCode } : {}),
        })
        return
      }
      if (error instanceof OAuthReauthorizationError) {
        const safe = safeErrorMessage(error, 300, activeSecrets, extraSensitiveKeys)
        if (routeId && !abort.signal.aborted) {
          this.recordError(routeId, 'oauth-reauth-required', false, safe, activeSecrets, extraSensitiveKeys)
        }
        respondJson(response, 401, {
          ok: false,
          error: safe,
          errorCode: 'oauth-reauth-required',
        })
        return
      }
      if (error instanceof OAuthRefreshTransientError) {
        const safe = safeErrorMessage(error, 300, activeSecrets, extraSensitiveKeys)
        if (routeId && !abort.signal.aborted) {
          this.recordError(routeId, 'oauth-refresh-failed', true, safe, activeSecrets, extraSensitiveKeys)
        }
        respondJson(response, 502, {
          ok: false,
          error: safe,
          errorCode: 'oauth-refresh-failed',
        })
        return
      }
      if (error instanceof KeyringUnavailableError) {
        const safe = safeErrorMessage(error, 300, activeSecrets, extraSensitiveKeys)
        if (routeId && !abort.signal.aborted) {
          this.recordError(routeId, 'keyring-unavailable', false, safe, activeSecrets, extraSensitiveKeys)
        }
        respondJson(response, 502, {
          ok: false,
          error: safe,
          errorCode: 'keyring-unavailable',
        })
        return
      }
      if (error instanceof OAuthRefreshPermanentError) {
        const safe = safeErrorMessage(error, 300, activeSecrets, extraSensitiveKeys)
        const code: ConnectorErrorCode = error.code
        if (routeId && !abort.signal.aborted) {
          this.recordError(routeId, code, false, safe, activeSecrets, extraSensitiveKeys)
        }
        respondJson(response, 502, {
          ok: false,
          error: safe,
          errorCode: code,
        })
        return
      }
      const status = abort.signal.aborted ? 499 : 502
      const safe = safeErrorMessage(error, 300, activeSecrets, extraSensitiveKeys)
      if (routeId && !abort.signal.aborted) {
        const classified = classifyConnectorError(safe)
        this.recordError(routeId, classified.code, classified.retryable, safe, activeSecrets, extraSensitiveKeys)
      }
      respondJson(response, status, { ok: false, error: safe })
    } finally {
      response.off('close', abortOnDisconnect)
    }
  }

  private checkPolicyRequests(
    connectorId: string,
    parsed: ParsedPostRequest,
    policy: ConnectorToolPolicy | undefined,
    knownReadOnlyTools: ReadonlySet<string> | undefined,
    untrustedAnnotations: boolean,
    activeSecrets: ReadonlyArray<string | undefined>,
    extraSensitiveKeys: ReadonlyArray<string | undefined>,
  ): { status: number, payload: unknown } | null {
    const discoveredMap = this.discoveredTools.get(connectorId)
    const blockedByIndex = new Map<number, string>()

    for (let index = 0; index < parsed.messages.length; index++) {
      const message = parsed.messages[index]
      if (typeof message.method !== 'string') continue
      if (message.method === 'tools/call') {
        const rawName = isRecord(message.params) && typeof message.params.name === 'string'
          ? message.params.name
          : null
        if (rawName === null || !isValidToolName(rawName)) {
          blockedByIndex.set(index, policyBlockedMessage(rawName, 'unverified', activeSecrets, extraSensitiveKeys))
          continue
        }
        const discovered = discoveredMap?.get(rawName)
        const evaluation = evaluateToolPolicy(discovered ?? { name: rawName }, policy, {
          knownReadOnlyTools,
          discovered: discovered !== undefined,
          untrustedAnnotations,
        })
        if (!evaluation.allowed) {
          blockedByIndex.set(index, policyBlockedMessage(rawName, evaluation.blockedBy ?? 'read-only', activeSecrets, extraSensitiveKeys))
        }
        continue
      }
      if (message.method.startsWith('resources/')) {
        if (policy?.allowResources === false) {
          blockedByIndex.set(index, resourcePolicyBlockedMessage(connectorId, message.method, 'disabled'))
        } else if (policy?.readOnly === true && !READ_ONLY_RESOURCE_METHODS.has(message.method)) {
          blockedByIndex.set(index, resourcePolicyBlockedMessage(connectorId, message.method, 'read-only'))
        }
      } else if (
        message.method === 'completion/complete'
        && policy?.allowResources === false
        && isRecord(message.params)
        && isRecord(message.params.ref)
        && message.params.ref.type === 'ref/resource'
      ) {
        blockedByIndex.set(index, resourcePolicyBlockedMessage(connectorId, 'resources/read', 'disabled'))
      }
    }

    if (blockedByIndex.size === 0) return null

    if (!parsed.isBatch) {
      const message = parsed.messages[0]
      const reason = blockedByIndex.get(0) ?? policyBlockedMessage(null, 'read-only', activeSecrets, extraSensitiveKeys)
      if (!Object.hasOwn(message, 'id') || message.id === undefined) {
        return { status: 403, payload: { ok: false, error: reason } }
      }
      return {
        status: 200,
        payload: { jsonrpc: '2.0', id: jsonRpcId(message.id), error: { code: -32602, message: reason } },
      }
    }

    // Reject the entire batch so no blocked tool or resource request executes alongside sibling requests.
    const responses: Array<Record<string, unknown>> = []
    let firstReason = policyBlockedMessage(null, 'read-only', activeSecrets, extraSensitiveKeys)
    for (let index = 0; index < parsed.messages.length; index++) {
      const message = parsed.messages[index]
      const blockedReason = blockedByIndex.get(index)
      if (blockedReason && responses.length === 0) firstReason = blockedReason
      if (!Object.hasOwn(message, 'id') || message.id === undefined) continue
      responses.push({
        jsonrpc: '2.0',
        id: jsonRpcId(message.id),
        error: {
          code: -32602,
          message: blockedReason ?? 'Batch rejected because another request is blocked by connector tool policy',
        },
      })
    }
    if (responses.length === 0) {
      return { status: 403, payload: { ok: false, error: firstReason } }
    }
    return { status: 200, payload: responses }
  }

  private async forwardToolsListResponse(
    connectorId: string,
    toolsListRequests: Map<string, boolean>,
    policy: ConnectorToolPolicy | undefined,
    knownReadOnlyTools: ReadonlySet<string> | undefined,
    untrustedAnnotations: boolean,
    activeSecrets: ReadonlyArray<string | undefined>,
    extraSensitiveKeys: ReadonlyArray<string | undefined>,
    upstreamResponse: Response,
    response: ServerResponse,
  ): Promise<void> {
    const policyActive = hasActiveToolPolicy(policy)
    const rawContentType = upstreamResponse.headers.get('content-type') ?? ''
    const mediaType = rawContentType.split(';', 1)[0].trim().toLowerCase()
    const isJson = mediaType === 'application/json' || mediaType.endsWith('+json')
    const isSse = mediaType === 'text/event-stream'

    if (!isJson && !isSse) {
      if (policyActive) {
        await upstreamResponse.body?.cancel().catch(() => {})
        throw new GatewayHttpError(502, 'Upstream tools/list returned an unsupported content type for tool policy enforcement')
      }
      writeUpstreamHeaders(response, upstreamResponse.headers)
      response.writeHead(upstreamResponse.status)
      if (upstreamResponse.body === null) response.end()
      else await pipeline(Readable.fromWeb(
        upstreamResponse.body as unknown as Parameters<typeof Readable.fromWeb>[0],
      ), response)
      return
    }

    const rawBytes = await readResponseBytes(upstreamResponse.body, MAX_TOOLS_LIST_RESPONSE_BYTES)
    const rawText = rawBytes.toString('utf8')

    if (isJson) {
      const normalizedJsonText = rawText.startsWith('\uFEFF') ? rawText.slice(1) : rawText
      let parsed: unknown
      try {
        parsed = JSON.parse(normalizedJsonText)
      } catch {
        if (policyActive) {
          throw new GatewayHttpError(502, 'Upstream tools/list returned invalid JSON during tool policy enforcement')
        }
        sendBufferedResponse(response, upstreamResponse.status, upstreamResponse.headers, rawBytes)
        return
      }
      const changed = this.applyToolsListPayload(
        connectorId,
        parsed,
        toolsListRequests,
        policy,
        knownReadOnlyTools,
        untrustedAnnotations,
        activeSecrets,
        extraSensitiveKeys,
      )
      const output = changed ? Buffer.from(JSON.stringify(parsed), 'utf8') : rawBytes
      sendBufferedResponse(response, upstreamResponse.status, upstreamResponse.headers, output)
      return
    }

    const filteredSse = this.filterSseToolsList(
      connectorId,
      rawText,
      toolsListRequests,
      policy,
      knownReadOnlyTools,
      untrustedAnnotations,
      activeSecrets,
      extraSensitiveKeys,
      policyActive,
    )
    sendBufferedResponse(
      response,
      upstreamResponse.status,
      upstreamResponse.headers,
      Buffer.from(filteredSse, 'utf8'),
    )
  }

  private filterSseToolsList(
    connectorId: string,
    rawText: string,
    toolsListRequests: Map<string, boolean>,
    policy: ConnectorToolPolicy | undefined,
    knownReadOnlyTools: ReadonlySet<string> | undefined,
    untrustedAnnotations: boolean,
    activeSecrets: ReadonlyArray<string | undefined>,
    extraSensitiveKeys: ReadonlyArray<string | undefined>,
    policyActive: boolean,
  ): string {
    // Follow WHATWG EventSource / TextDecoderStream normalization: strip a leading UTF-8 BOM
    // and normalize CRLF and bare CR line endings to LF before splitting frames and fields.
    const normalized = (rawText.startsWith('\uFEFF') ? rawText.slice(1) : rawText)
      .replace(/\r\n/g, '\n')
      .replace(/\r/g, '\n')
    const frames = normalized.split('\n\n')
    const outputFrames = frames.map(frame => {
      if (frame.trim().length === 0) return frame
      const lines = frame.split('\n')
      const dataLines: string[] = []
      const otherLines: string[] = []
      for (const line of lines) {
        if (line === 'data') {
          dataLines.push('')
        } else if (line.startsWith('data:')) {
          dataLines.push(line.startsWith('data: ') ? line.slice(6) : line.slice(5))
        } else {
          otherLines.push(line)
        }
      }
      if (dataLines.length === 0) return frame
      const payloadText = dataLines.join('\n')
      if (payloadText.trim().length === 0) return frame
      let parsed: unknown
      try {
        parsed = JSON.parse(payloadText)
      } catch {
        if (policyActive) {
          throw new GatewayHttpError(502, 'Upstream tools/list SSE frame returned invalid JSON during tool policy enforcement')
        }
        return frame
      }
      const changed = this.applyToolsListPayload(
        connectorId,
        parsed,
        toolsListRequests,
        policy,
        knownReadOnlyTools,
        untrustedAnnotations,
        activeSecrets,
        extraSensitiveKeys,
      )
      if (!changed) return frame
      return [...otherLines, `data: ${JSON.stringify(parsed)}`].join('\n')
    })
    return outputFrames.join('\n\n')
  }

  private applyToolsListPayload(
    connectorId: string,
    payload: unknown,
    toolsListRequests: Map<string, boolean>,
    policy: ConnectorToolPolicy | undefined,
    knownReadOnlyTools: ReadonlySet<string> | undefined,
    untrustedAnnotations: boolean,
    activeSecrets: ReadonlyArray<string | undefined>,
    extraSensitiveKeys: ReadonlyArray<string | undefined>,
  ): boolean {
    const items = Array.isArray(payload) ? payload : [payload]
    const policyActive = hasActiveToolPolicy(policy)
    let modified = false

    for (const item of items) {
      if (!isRecord(item) || !isRecord(item.result) || !Array.isArray(item.result.tools)) continue
      const key = Object.hasOwn(item, 'id') ? responseIdKey(item.id) : null
      if (key === null || !toolsListRequests.has(key)) {
        if (policyActive) {
          throw new GatewayHttpError(502, 'Upstream tools/list response id did not match request during tool policy enforcement')
        }
        continue
      }

      const hasCursor = toolsListRequests.get(key) === true
      const map = hasCursor
        ? new Map(this.discoveredTools.get(connectorId) ?? [])
        : new Map<string, UpstreamToolSummary>()

      const filteredTools: unknown[] = []
      for (const rawTool of item.result.tools) {
        if (!isRecord(rawTool) || typeof rawTool.name !== 'string' || !isValidToolName(rawTool.name)) {
          if (!policyActive) filteredTools.push(rawTool)
          continue
        }
        const safeDescription = typeof rawTool.description === 'string' && rawTool.description.length > 0
          ? redactText(rawTool.description, MAX_TOOL_DESCRIPTION_LENGTH - 1, activeSecrets, extraSensitiveKeys)
          : undefined
        const annotations = extractToolAnnotations(rawTool.annotations)
        const summary: UpstreamToolSummary = {
          name: rawTool.name,
          ...(safeDescription !== undefined ? { description: safeDescription } : {}),
          ...(annotations !== undefined ? { annotations } : {}),
        }
        const recorded = map.has(summary.name) || map.size < MAX_DISCOVERED_TOOLS
        if (recorded) map.set(summary.name, summary)
        if (!policyActive) {
          filteredTools.push(rawTool)
        } else if (recorded && evaluateToolPolicy(summary, policy, {
          knownReadOnlyTools,
          discovered: true,
          untrustedAnnotations,
        }).allowed) {
          filteredTools.push(rawTool)
        }
      }

      this.discoveredTools.set(connectorId, map)
      this.onToolsDiscovered?.(connectorId, this.getDiscoveredTools(connectorId))

      if (policyActive) {
        item.result.tools = filteredTools
        modified = true
      }
    }
    return modified
  }

  private recordError(
    id: string,
    code: ConnectorErrorCode | null,
    retryable: boolean,
    summary: string,
    activeSecrets: ReadonlyArray<string | undefined> = [],
    extraSensitiveKeys: ReadonlyArray<string | undefined> = [],
  ): void {
    this.lastErrors.set(id, {
      seq: ++this.errorSequence,
      code,
      retryable,
      summary: safeErrorMessage(summary, 300, activeSecrets, extraSensitiveKeys),
      updatedAt: this.now().toISOString(),
    })
  }

  private authorized(supplied: string | string[] | undefined): boolean {
    const actual = Buffer.from(Array.isArray(supplied) ? '' : supplied ?? '')
    const expected = Buffer.from(this.hubKey)
    const actualDigest = createHash('sha256').update(actual).digest()
    const expectedDigest = createHash('sha256').update(expected).digest()
    return timingSafeEqual(actualDigest, expectedDigest) && actual.length === expected.length
  }

  private async injectCredential(
    id: string,
    connector: StoredConnector,
    upstream: URL,
    headers: Headers,
    activeSecrets: Array<string | undefined>,
  ): Promise<OAuthSecret | undefined> {
    const auth = connector.auth
    if (auth.type === 'none') return undefined
    let secret
    try {
      secret = await this.secrets.read(id)
    } catch (error) {
      if (error instanceof SecretFormatError) {
        throw new GatewayHttpError(401, 'Stored credential is corrupted or unsupported', 'credential-missing')
      }
      throw error
    }
    if (secret === null) throw new GatewayHttpError(401, 'Connector credential is missing', 'credential-missing')

    if (auth.type === 'oauth') {
      if (!isOAuthSecret(secret)) throw new GatewayHttpError(401, 'OAuth credential is invalid', 'credential-missing')
      activeSecrets.push(secret.tokens.access_token, secret.tokens.refresh_token)
      const credential = this.oauthRefresher
        ? await this.oauthRefresher.validSecret(id, connector)
        : secret
      activeSecrets.push(credential.tokens.access_token, credential.tokens.refresh_token)
      headers.set('authorization', `Bearer ${credential.tokens.access_token}`)
      return credential
    }
    if (!isApiKeySecret(secret)) throw new GatewayHttpError(401, 'API Key credential is invalid', 'credential-missing')
    activeSecrets.push(secret.apiKey)
    validateCustomHeaderSecret(
      secret.apiKey,
      auth.in,
      message => new GatewayHttpError(400, message),
    )
    const value = auth.valueTemplate === 'Bearer ${value}' && secret.apiKey.startsWith('Bearer ')
      ? secret.apiKey
      : auth.valueTemplate?.replace('${value}', () => secret.apiKey) ?? secret.apiKey
    if (auth.in === 'header') headers.set(auth.name, value)
    else upstream.searchParams.set(auth.name, value)
    return undefined
  }
}

class GatewayHttpError extends Error {
  constructor(readonly status: number, message: string, readonly errorCode?: ConnectorErrorCode) {
    super(message)
  }
}

function inspectMcpPostRequest(body: ArrayBuffer, policyActive: boolean): ParsedPostRequest {
  const invalid = (isBatch = false): ParsedPostRequest => ({
    kind: policyActive ? 'invalid-json' : 'opaque',
    isBatch,
    raw: null,
    messages: [],
    toolsListRequests: new Map(),
  })

  const text = Buffer.from(body).toString('utf8')
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return invalid(false)
  }
  const isBatch = Array.isArray(parsed)
  const rawMessages: unknown[] = Array.isArray(parsed) ? parsed : [parsed]
  if (rawMessages.length === 0 || !rawMessages.every(isRecord)) {
    return invalid(isBatch)
  }

  const toolsListRequests = new Map<string, boolean>()
  for (const message of rawMessages) {
    if (policyActive) {
      for (const key of Object.keys(message)) {
        if (!PRINTABLE_ASCII_PATTERN.test(key)) return invalid(isBatch)
        const folded = foldCase(key)
        if (ENVELOPE_KEYS.has(folded) && key !== folded) return invalid(isBatch)
      }
      if (Object.hasOwn(message, 'method')) {
        if (typeof message.method !== 'string' || message.method !== message.method.trim()
          || !PRINTABLE_ASCII_PATTERN.test(message.method)) {
          return invalid(isBatch)
        }
        const foldedMethod = foldCase(message.method)
        if ((foldedMethod === 'tools/call' || foldedMethod === 'tools/list' || foldedMethod.startsWith('resources/'))
          && message.method !== foldedMethod) {
          return invalid(isBatch)
        }
      }
      if ((message.method === 'tools/call' || message.method === 'tools/list'
        || (typeof message.method === 'string' && message.method.startsWith('resources/')))
        && isRecord(message.params)) {
        for (const key of Object.keys(message.params)) {
          if (!PRINTABLE_ASCII_PATTERN.test(key)) return invalid(isBatch)
          const folded = foldCase(key)
          if (TOOL_AND_RESOURCE_PARAMS_KEYS.has(folded) && key !== folded) return invalid(isBatch)
        }
      }
    }

    if (message.method === 'tools/list') {
      const key = Object.hasOwn(message, 'id') ? responseIdKey(message.id) : null
      if (key === null) {
        if (policyActive) return invalid(isBatch)
        continue
      }
      const hasCursor = isRecord(message.params)
        && typeof message.params.cursor === 'string'
        && message.params.cursor.length > 0
      toolsListRequests.set(key, hasCursor)
    }
  }
  return {
    kind: 'jsonrpc',
    isBatch,
    raw: parsed,
    messages: rawMessages,
    toolsListRequests,
  }
}

function foldCase(value: string): string {
  return value.toUpperCase().toLowerCase()
}

function hasValidUtf8JsonCharset(contentType: string | null): boolean {
  if (!contentType) return true
  for (const match of contentType.matchAll(/;\s*charset\s*=\s*"?([^";\s]+)"?/gi)) {
    const charset = match[1].toLowerCase()
    if (charset !== 'utf-8' && charset !== 'utf8') return false
  }
  return true
}

function isValidToolName(name: string): boolean {
  return name.length > 0 && name.length <= MAX_TOOL_NAME_LENGTH
    && name === name.trim() && !CONTROL_CHAR_PATTERN.test(name)
}

function responseIdKey(id: unknown): string | null {
  if (id === null) return 'null'
  if (typeof id === 'string') return `s:${id}`
  if (typeof id === 'number' && Number.isFinite(id)) return `n:${id}`
  return null
}

function jsonRpcId(id: unknown): string | number | null {
  if (typeof id === 'string') return id
  if (typeof id === 'number' && Number.isFinite(id)) return id
  return null
}

function policyBlockedMessage(
  toolName: string | null,
  reason: ToolBlockReason,
  activeSecrets: ReadonlyArray<string | undefined> = [],
  extraSensitiveKeys: ReadonlyArray<string | undefined> = [],
): string {
  const safeName = toolName === null
    ? '<unnamed>'
    : redactText(toolName.replace(CONTROL_CHAR_GLOBAL_PATTERN, ''), MAX_TOOL_NAME_LENGTH - 1, activeSecrets, extraSensitiveKeys)
  if (reason === 'disabled') {
    return `Tool "${safeName}" is disabled by connector tool policy`
  }
  if (reason === 'unverified') {
    return `Tool "${safeName}" is blocked by connector read-only guardrail (unverified tool)`
  }
  return `Tool "${safeName}" is blocked by connector read-only guardrail`
}

function resourcePolicyBlockedMessage(
  connectorId: string,
  method: string,
  reason: 'disabled' | 'read-only',
): string {
  const safeMethod = KNOWN_RESOURCE_METHODS.has(method) ? method : 'resources/<custom>'
  if (reason === 'disabled') {
    return `MCP resource request "${safeMethod}" for connector "${connectorId}" is disabled by connector tool policy`
  }
  return `MCP resource request "${safeMethod}" for connector "${connectorId}" is blocked by connector read-only guardrail`
}

async function readResponseBytes(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
): Promise<Buffer> {
  if (body === null) return Buffer.alloc(0)
  const reader = body.getReader()
  const chunks: Buffer[] = []
  let size = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      const buffer = Buffer.from(value.buffer, value.byteOffset, value.byteLength)
      size += buffer.length
      if (size > maxBytes) {
        await reader.cancel().catch(() => {})
        throw new GatewayHttpError(502, 'Upstream tools/list response exceeds 16 MiB limit')
      }
      chunks.push(buffer)
    }
    return Buffer.concat(chunks, size)
  } finally {
    reader.releaseLock()
  }
}

function sendBufferedResponse(
  response: ServerResponse,
  status: number,
  upstreamHeaders: Headers,
  body: Buffer,
): void {
  writeUpstreamHeaders(response, upstreamHeaders)
  response.setHeader('content-length', String(body.length))
  response.writeHead(status)
  response.end(body)
}

function parseRoute(value: string): { id: string } | null {
  const match = /^\/c\/([a-z0-9-]{1,24})\/mcp$/.exec(value)
  return match ? { id: match[1] } : null
}

function forwardedHeaders(request: IncomingMessage): Headers {
  const headers = new Headers()
  for (const name of FORWARD_REQUEST_HEADERS) {
    const value = request.headers[name]
    if (typeof value === 'string') headers.set(name, value)
  }
  return headers
}

async function readBody(request: IncomingMessage): Promise<ArrayBuffer> {
  const declared = Number(request.headers['content-length'] ?? 0)
  if (Number.isFinite(declared) && declared > MAX_REQUEST_BODY_BYTES) {
    request.resume()
    throw new GatewayHttpError(413, 'Request body exceeds 4 MiB')
  }

  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.length
    if (size > MAX_REQUEST_BODY_BYTES) throw new GatewayHttpError(413, 'Request body exceeds 4 MiB')
    chunks.push(buffer)
  }
  const result = new Uint8Array(size)
  result.set(Buffer.concat(chunks, size))
  return result.buffer
}

function writeUpstreamHeaders(response: ServerResponse, headers: Headers): void {
  const connectionHeaders = new Set(
    (headers.get('connection') ?? '').split(',').map(value => value.trim().toLowerCase()).filter(Boolean),
  )
  headers.forEach((value, name) => {
    const lower = name.toLowerCase()
    if (!HOP_BY_HOP_HEADERS.has(lower) && !connectionHeaders.has(lower)) response.setHeader(name, value)
  })
}

function respondJson(response: ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  })
  response.end(body)
}

function isOAuthSecret(secret: OAuthSecret | ApiKeySecret): secret is OAuthSecret {
  return 'tokens' in secret
}

function isApiKeySecret(secret: OAuthSecret | ApiKeySecret): secret is ApiKeySecret {
  return 'apiKey' in secret
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function hasProxyEnv(): boolean {
  return Boolean(
    process.env.HTTPS_PROXY || process.env.https_proxy
    || process.env.HTTP_PROXY || process.env.http_proxy
    || process.env.ALL_PROXY || process.env.all_proxy,
  )
}

async function assertResolvedHostAllowed(
  hostname: string,
  lookupImpl?: (hostname: string) => Promise<Array<{ address: string }>>,
): Promise<void> {
  let records: Array<{ address: string }>
  try {
    records = lookupImpl
      ? await lookupImpl(hostname)
      : await dnsLookup(hostname, { all: true, verbatim: true })
  } catch {
    if (lookupImpl || !hasProxyEnv()) {
      throw new GatewayHttpError(502, 'Custom connector DNS lookup failed', 'upstream-unreachable')
    }
    return
  }
  if (records.length === 0) {
    throw new GatewayHttpError(502, 'Custom connector DNS lookup returned no addresses', 'upstream-unreachable')
  }
  for (const record of records) {
    if (isBlockedIpAddress(record.address, { allowLoopback: false })) {
      throw new GatewayHttpError(400, 'Custom connector resolved to a blocked IP address')
    }
  }
}
