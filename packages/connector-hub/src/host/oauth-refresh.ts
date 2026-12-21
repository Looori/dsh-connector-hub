import { resolve } from 'node:path'
import {
  discoverOAuthServerInfo,
  OAuthError,
  OAuthErrorCode,
  refreshAuthorization,
  type OAuthTokens,
} from '@modelcontextprotocol/client'
import type { StoredConnector } from '../shared/config'
import { isTlsErrorText, type ConnectorDiagnostic, type ConnectorErrorCode } from '../shared/status'
import { withFileLock } from './atomic-file'
import { safeErrorMessage, scrubLiteralSecrets } from './redact'
import { KeyringUnavailableError, SecretFormatError, type OAuthSecret, type SecretStore } from './secrets'

export const OAUTH_REFRESH_WINDOW_MS = 5 * 60 * 1000

interface OAuthTokenRefresherOptions {
  secrets: SecretStore
  dshHome: string
  fetchImpl?: typeof globalThis.fetch
  now?: () => Date
  onReauthRequired?: (id: string) => void | Promise<void>
}

/** Refresh rotating OAuth tokens behind a cross-process lock, without remounting MCP clients. */
export class OAuthTokenRefresher {
  private readonly secrets: SecretStore
  private readonly lockDirectory: string
  private readonly fetchImpl: typeof globalThis.fetch
  private readonly now: () => Date
  private readonly onReauthRequired?: (id: string) => void | Promise<void>
  private readonly lastErrors = new Map<string, ConnectorDiagnostic>()

  constructor(options: OAuthTokenRefresherOptions) {
    this.secrets = options.secrets
    this.lockDirectory = resolve(options.dshHome, 'connector-hub', 'locks')
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.now = options.now ?? (() => new Date())
    this.onReauthRequired = options.onReauthRequired
  }

  lastError(id: string): ConnectorDiagnostic | null {
    const entry = this.lastErrors.get(id)
    return entry ? { ...entry } : null
  }

  clearError(id: string): void {
    this.lastErrors.delete(id)
  }

  pruneErrors(activeIds: ReadonlySet<string>): void {
    for (const id of [...this.lastErrors.keys()]) {
      if (!activeIds.has(id)) this.lastErrors.delete(id)
    }
  }

  async validSecret(id: string, connector: StoredConnector): Promise<OAuthSecret> {
    const secret = await this.readOAuthSecret(id)
    if (!secret.tokens.refresh_token || secret.tokens.expires_at > this.now().getTime() + OAUTH_REFRESH_WINDOW_MS) {
      const priorCode = this.lastErrors.get(id)?.code
      if (priorCode === 'oauth-refresh-failed' || priorCode === 'credential-missing' || priorCode === 'keyring-unavailable') {
        this.lastErrors.delete(id)
      }
      return secret
    }
    return this.refreshWithLock(id, connector, secret)
  }

  async afterUnauthorized(id: string, connector: StoredConnector, failed: OAuthSecret): Promise<OAuthSecret> {
    if (!failed.tokens.refresh_token) {
      return withFileLock(this.lockDirectory, id, async () => {
        const latest = await this.readOAuthSecret(id, [failed.tokens.access_token])
        if (latest.tokens.access_token !== failed.tokens.access_token) {
          this.lastErrors.delete(id)
          return latest
        }
        const message = 'OAuth access token was rejected; reauthorization is required'
        this.recordError(id, 'oauth-reauth-required', message)
        await this.requireReauth(id)
        throw new OAuthReauthorizationError(message)
      })
    }
    return this.refreshWithLock(id, connector, failed)
  }

  async revoke(id: string, connector: StoredConnector, secret: OAuthSecret): Promise<void> {
    if (connector.auth.type !== 'oauth') return
    const fetchFn = this.guardedFetch.bind(this)
    const discovered = await discoverOAuthServerInfo(connector.remote.url, { fetchFn })
    const metadata: unknown = discovered.authorizationServerMetadata
    const endpoint = isRecord(metadata) && typeof metadata.revocation_endpoint === 'string'
      ? metadata.revocation_endpoint
      : undefined
    if (!endpoint) return
    const clientId = connector.auth.clientId ?? connector.auth.clientMetadataUrl
    if (!clientId) throw new Error('OAuth public client identity is unavailable')
    const body = new URLSearchParams({
      token: secret.tokens.refresh_token ?? secret.tokens.access_token,
      client_id: clientId,
    })
    const response = await fetchFn(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body,
      signal: AbortSignal.timeout(10_000),
    })
    if (!response.ok) throw new Error(`OAuth token revocation failed with HTTP ${response.status}`)
    await response.body?.cancel()
  }

  private async refreshWithLock(
    id: string,
    connector: StoredConnector,
    original: OAuthSecret,
  ): Promise<OAuthSecret> {
    return withFileLock(this.lockDirectory, id, async () => {
      const latest = await this.readOAuthSecret(id, [original.tokens.access_token, original.tokens.refresh_token])
      if (latest.tokens.access_token !== original.tokens.access_token) {
        this.lastErrors.delete(id)
        return latest
      }
      if (!latest.tokens.refresh_token) {
        const message = 'OAuth refresh token is missing; reauthorization is required'
        this.recordError(id, 'oauth-reauth-required', message)
        await this.requireReauth(id)
        throw new OAuthReauthorizationError(message)
      }
      let tokens: OAuthTokens
      try {
        tokens = await this.refresh(connector, latest.tokens.refresh_token)
      } catch (error) {
        if (isInvalidGrant(error)) {
          const current = await this.secrets.read(id).catch(readError => {
            if (readError instanceof KeyringUnavailableError) {
              this.recordError(
                id,
                'keyring-unavailable',
                safeErrorMessage(readError, 300, [latest.tokens.access_token, latest.tokens.refresh_token]),
              )
              throw readError
            }
            return null
          })
          if (current && 'tokens' in current && current.tokens.access_token !== latest.tokens.access_token) {
            this.lastErrors.delete(id)
            return current
          }
          const message = 'OAuth refresh token was rejected; reauthorization is required'
          this.recordError(id, 'oauth-reauth-required', message)
          await this.requireReauth(id)
          throw new OAuthReauthorizationError(message)
        }
        if (error instanceof OAuthReauthorizationError
          || error instanceof OAuthRefreshTransientError
          || error instanceof OAuthRefreshPermanentError) {
          throw error
        }
        const safeLiterals = [latest.tokens.access_token, latest.tokens.refresh_token]
        const summary = formatRefreshFailureMessage(error, safeLiterals)
        const retryable = isTransientRefreshError(error)
        this.recordError(id, 'oauth-refresh-failed', summary)
        // Never attach the raw unredacted upstream Error as `cause`.
        if (retryable) throw new OAuthRefreshTransientError(summary)
        throw new OAuthRefreshPermanentError(summary)
      }
      // Persist rotated tokens outside the refresh catch so post-rotation keychain write failures
      // never trigger automatic retries with a stale single-use refresh token.
      const next = secretFromTokens(tokens, this.now(), latest.account)
      try {
        await this.secrets.write(id, next)
      } catch (error) {
        const message = `OAuth token storage failed: ${safeErrorMessage(
          error,
          300,
          [latest.tokens.access_token, latest.tokens.refresh_token, tokens.access_token, tokens.refresh_token],
        )}`
        const code: ConnectorErrorCode = error instanceof KeyringUnavailableError
          ? 'keyring-unavailable'
          : 'credential-missing'
        this.recordError(id, code, message)
        throw new OAuthRefreshPermanentError(message, code)
      }
      this.lastErrors.delete(id)
      return next
    })
  }

  private async refresh(connector: StoredConnector, refreshToken: string): Promise<OAuthTokens> {
    if (connector.auth.type !== 'oauth') throw new Error('OAuth refresh requires OAuth configuration')
    const fetchFn = this.guardedFetch.bind(this)
    const discovered = await discoverOAuthServerInfo(connector.remote.url, { fetchFn })
    const metadata = discovered.authorizationServerMetadata
    const issuer = metadata?.issuer ?? String(discovered.authorizationServerUrl)
    const clientId = connector.auth.clientId ?? connector.auth.clientMetadataUrl
    if (!clientId) throw new Error('OAuth public client identity is unavailable')
    return refreshAuthorization(discovered.authorizationServerUrl, {
      metadata,
      clientInformation: { client_id: clientId, token_endpoint_auth_method: 'none', issuer },
      refreshToken,
      resource: discovered.resourceMetadata?.resource ?? connector.remote.url,
      fetchFn,
    })
  }

  private async readOAuthSecret(
    id: string,
    knownSecrets: ReadonlyArray<string | undefined> = [],
  ): Promise<OAuthSecret> {
    let secret
    try {
      secret = await this.secrets.read(id)
    } catch (error) {
      if (error instanceof KeyringUnavailableError) {
        this.recordError(id, 'keyring-unavailable', safeErrorMessage(error, 300, knownSecrets))
        throw error
      }
      if (error instanceof SecretFormatError) {
        const message = 'Stored credential is corrupted or unsupported'
        this.recordError(id, 'credential-missing', message)
        throw new OAuthRefreshPermanentError(message, 'credential-missing')
      }
      throw error
    }
    if (!secret || !('tokens' in secret)) throw new Error('OAuth credential is missing or invalid')
    return secret
  }

  private recordError(id: string, code: ConnectorDiagnostic['code'], message: string): void {
    this.lastErrors.set(id, {
      code,
      summary: safeErrorMessage(message),
      updatedAt: this.now().toISOString(),
    })
  }

  private async requireReauth(id: string): Promise<void> {
    await this.onReauthRequired?.(id)
  }

  private guardedFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const url = new URL(input instanceof Request ? input.url : input)
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET')
    if (method.toUpperCase() === 'POST' && /\/(?:register|registration)$/.test(url.pathname)) {
      throw new Error('Dynamic OAuth client registration is forbidden')
    }
    return this.fetchImpl(input, init)
  }
}

export class OAuthReauthorizationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'OAuthReauthorizationError'
  }
}

export class OAuthRefreshTransientError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'OAuthRefreshTransientError'
  }
}

export class OAuthRefreshPermanentError extends Error {
  constructor(message: string, readonly code: ConnectorErrorCode = 'oauth-refresh-failed') {
    super(message)
    this.name = 'OAuthRefreshPermanentError'
  }
}

const SDK_PARSE_ERROR_HTTP_PATTERN = /^HTTP\s+(\d{3}):\s*Invalid OAuth error response:/i
const TRANSIENT_OAUTH_CODES = new Set([
  'server_error',
  'temporarily_unavailable',
])
const TRANSIENT_NETWORK_CODES = new Set([
  'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNRESET',
  'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE', 'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT',
])

function formatRefreshFailureMessage(error: unknown, secrets: ReadonlyArray<string | undefined>): string {
  if (error instanceof OAuthError) {
    const httpMatch = error.message.match(SDK_PARSE_ERROR_HTTP_PATTERN)
    const statusText = httpMatch ? ` (HTTP ${httpMatch[1]})` : ''
    const code = /^[a-z0-9_]{2,64}$/i.test(error.code) ? error.code : 'oauth_error'
    return scrubLiteralSecrets(`OAuth token refresh failed: ${code}${statusText}`, secrets)
  }
  const detail = safeErrorMessage(error, 300, secrets)
  return `OAuth token refresh failed: ${detail}`
}

function isTransientRefreshError(error: unknown): boolean {
  const flattened = safeErrorMessage(error)
  if (isTlsErrorText(flattened) || hasTlsErrorCode(error)) return false

  if (error instanceof OAuthError) {
    // Only trust the HTTP status synthesized by the SDK's parseErrorResponse prefix,
    // never free-form text inside server-controlled error_description.
    const httpMatch = error.message.match(SDK_PARSE_ERROR_HTTP_PATTERN)
    const status = httpMatch ? Number(httpMatch[1]) : null
    if (!TRANSIENT_OAUTH_CODES.has(error.code)) return false
    if (status !== null && status >= 400 && status < 500 && status !== 408) return false
    return status === null || [408, 500, 502, 503, 504].includes(status)
  }

  if (error instanceof Error && (
    error.name === 'IssuerMismatchError'
    || error.name === 'AuthorizationServerMismatchError'
    || error.name === 'InsecureTokenEndpointError'
    || error.name === 'ZodError'
  )) {
    return false
  }

  if (hasNetworkErrorCode(error)) return true
  if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) return true
  if (/\bHTTP\s+(?:408|500|502|503|504)\b/i.test(flattened)) return true
  if (/\b(?:ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ECONNRESET|EHOSTUNREACH|ENETUNREACH|EPIPE|timed out)\b/i.test(flattened)) {
    return true
  }
  if (error instanceof TypeError && /\bfetch failed\b/i.test(error.message)) return true
  return false
}

function hasTlsErrorCode(error: unknown, depth = 0): boolean {
  if (!error || typeof error !== 'object' || depth > 3) return false
  if ('code' in error && typeof error.code === 'string' && isTlsErrorText(error.code)) return true
  if (error instanceof Error && error.cause !== undefined) return hasTlsErrorCode(error.cause, depth + 1)
  return false
}

function hasNetworkErrorCode(error: unknown, depth = 0): boolean {
  if (!error || typeof error !== 'object' || depth > 3) return false
  if ('code' in error && typeof error.code === 'string' && TRANSIENT_NETWORK_CODES.has(error.code)) return true
  if (error instanceof Error && error.cause !== undefined) return hasNetworkErrorCode(error.cause, depth + 1)
  return false
}

function secretFromTokens(
  tokens: OAuthTokens,
  now: Date,
  account?: Record<string, unknown>,
): OAuthSecret {
  return {
    v: 1,
    tokens: {
      access_token: tokens.access_token,
      ...(tokens.refresh_token === undefined ? {} : { refresh_token: tokens.refresh_token }),
      expires_at: tokens.expires_in === undefined
        ? Number.MAX_SAFE_INTEGER
        : now.getTime() + tokens.expires_in * 1000,
      ...(tokens.scope === undefined ? {} : { scope: tokens.scope }),
    },
    ...(account === undefined ? {} : { account: structuredClone(account) }),
  }
}

function isInvalidGrant(error: unknown): boolean {
  return error instanceof OAuthError && error.code === OAuthErrorCode.InvalidGrant
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
