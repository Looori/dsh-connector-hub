import { describe, expect, it } from 'vitest'
import {
  classifyConnectorError,
  deriveConnectorStatus,
  isConnectorErrorCode,
} from '../packages/connector-hub/src/shared/status'

const activeMount = { phase: 'active', settled: true }

describe('deriveConnectorStatus', () => {
  it('uses disabled and reauthorization states before runtime health', () => {
    expect(deriveConnectorStatus({
      enabled: false,
      mount: { phase: 'failed', settled: true, error: 'stale failure' },
      tools: [],
      probe: { ok: false, error: 'stale probe' },
    })).toEqual({ status: 'disabled', error: null })

    expect(deriveConnectorStatus({
      enabled: true,
      mount: activeMount,
      tools: [],
      requiresReauth: true,
    })).toEqual({ status: 'reauth-required', error: null })
  })

  it.each([
    [{ phase: 'pending', settled: false }, undefined],
    [{ phase: 'loading', settled: false }, []],
    [{ phase: 'active', settled: false }, []],
  ])('reports connecting while mount startup is unsettled', (mount, tools) => {
    expect(deriveConnectorStatus({ enabled: true, mount, tools }).status).toBe('connecting')
  })

  it('reports a connected active mount even when the server publishes no tools', () => {
    expect(deriveConnectorStatus({
      enabled: true,
      mount: activeMount,
      tools: [],
      probe: { ok: true },
    })).toEqual({ status: 'connected', error: null })
  })

  it('surfaces mount, registry and probe failures with safe summaries', () => {
    expect(deriveConnectorStatus({
      enabled: true,
      mount: { phase: 'failed', settled: true, error: 'serverName already in use' },
      tools: [],
    })).toEqual({ status: 'failed', error: 'serverName already in use' })

    expect(deriveConnectorStatus({
      enabled: true,
      mount: activeMount,
      tools: null,
    })).toEqual({ status: 'failed', error: 'DSH tool registry is unavailable' })

    expect(deriveConnectorStatus({
      enabled: true,
      mount: activeMount,
      tools: ['mcp__amap__maps_geo'],
      probe: { ok: false, error: 'Invalid API Key' },
    })).toEqual({ status: 'failed', error: 'Invalid API Key' })
  })

  it('treats an enabled but unexpectedly disposed mount as failed', () => {
    expect(deriveConnectorStatus({
      enabled: true,
      mount: { phase: 'disposed', settled: true },
      tools: [],
    })).toEqual({ status: 'failed', error: 'MCP client is disposed' })
  })
})

describe('classifyConnectorError', () => {
  it('classifies retryable transient failures and fail-closed non-retryable errors', () => {
    expect(classifyConnectorError('mcp-client: serverName "amap" is already in use by another mcp-client instance'))
      .toEqual({ code: 'server-name-conflict', retryable: false })
    expect(classifyConnectorError('serverName already in use'))
      .toEqual({ code: null, retryable: false })
    expect(classifyConnectorError('Fixed OAuth callback port 43118 is already in use'))
      .toEqual({ code: 'oauth-port-conflict', retryable: false })
    expect(classifyConnectorError('ignored', { requiresReauth: true }))
      .toEqual({ code: 'oauth-reauth-required', retryable: false })
    expect(classifyConnectorError('OAuth refresh token was rejected; reauthorization is required'))
      .toEqual({ code: 'oauth-reauth-required', retryable: false })
    expect(classifyConnectorError('Connector credential is missing'))
      .toEqual({ code: 'credential-missing', retryable: false })
    expect(classifyConnectorError('Stored credential is corrupted or unsupported'))
      .toEqual({ code: 'credential-missing', retryable: false })
    expect(classifyConnectorError('OS keyring unavailable: Keychain is locked'))
      .toEqual({ code: 'keyring-unavailable', retryable: false })
    expect(classifyConnectorError('ignored', { existingCode: 'keyring-unavailable' }))
      .toEqual({ code: 'keyring-unavailable', retryable: false })
    expect(classifyConnectorError('OAuth token refresh failed: HTTP 503 Service Unavailable'))
      .toEqual({ code: 'oauth-refresh-failed', retryable: true })
    expect(classifyConnectorError('OAuth token refresh failed: invalid_client (HTTP 401)'))
      .toEqual({ code: 'oauth-refresh-failed', retryable: false })
    expect(classifyConnectorError('OAuth token refresh failed: Dynamic OAuth client registration is forbidden'))
      .toEqual({ code: 'oauth-refresh-failed', retryable: false })
    expect(classifyConnectorError('fetch failed: certificate has expired (CERT_HAS_EXPIRED)'))
      .toEqual({ code: null, retryable: false })
    expect(classifyConnectorError('Error POSTing to endpoint (HTTP 401): Unauthorized'))
      .toEqual({ code: 'upstream-auth-failed', retryable: false })
    expect(classifyConnectorError('Error POSTing to endpoint (HTTP 403): Forbidden'))
      .toEqual({ code: 'upstream-auth-failed', retryable: false })
    expect(classifyConnectorError('Request failed: ETIMEDOUT'))
      .toEqual({ code: 'upstream-timeout', retryable: true })
    expect(classifyConnectorError('Error POSTing to endpoint (HTTP 504): Gateway Timeout'))
      .toEqual({ code: 'upstream-timeout', retryable: true })
    expect(classifyConnectorError('fetch failed: connect ECONNREFUSED 127.0.0.1:9999'))
      .toEqual({ code: 'upstream-unreachable', retryable: true })
    expect(classifyConnectorError('Error POSTing to endpoint (HTTP 503): Service Unavailable'))
      .toEqual({ code: 'upstream-unreachable', retryable: true })
    expect(classifyConnectorError('unexpected schema mismatch'))
      .toEqual({ code: null, retryable: false })
  })

  it('blocks TLS failures, spoofed upstream bodies, and unknown OAuth errors (fail-closed)', () => {
    for (const tlsMessage of [
      'OAuth token refresh failed: fetch failed: certificate has expired (CERT_HAS_EXPIRED)',
      'fetch failed: self-signed certificate',
      'fetch failed: self-signed certificate in certificate chain',
      'fetch failed: unable to get local issuer certificate',
      "fetch failed: Hostname/IP does not match certificate's altnames: Host: example.com",
      'fetch failed: unable to verify leaf signature',
      'SSL routines:ssl3_get_record:wrong version number',
    ]) {
      expect(classifyConnectorError(tlsMessage)).toEqual({ code: null, retryable: false })
    }

    // Spoofed upstream bodies must not mimic local errors or OAuth error codes.
    expect(classifyConnectorError('Error POSTing to endpoint (HTTP 401): serverName "amap" is already in use'))
      .toEqual({ code: 'upstream-auth-failed', retryable: false })
    expect(classifyConnectorError('Error POSTing to endpoint (HTTP 401): Keychain is locked'))
      .toEqual({ code: 'upstream-auth-failed', retryable: false })
    expect(classifyConnectorError('Upstream error: Secret Service collection is locked'))
      .toEqual({ code: null, retryable: false })
    expect(classifyConnectorError('Upstream error: invalid_grant'))
      .toEqual({ code: null, retryable: false })
    expect(classifyConnectorError('Upstream error: Fixed OAuth callback port 9999 is already in use'))
      .toEqual({ code: null, retryable: false })
    // Unknown OAuth refresh descriptions fail closed.
    expect(classifyConnectorError('OAuth token refresh failed: Unknown client id'))
      .toEqual({ code: 'oauth-refresh-failed', retryable: false })
  })

  it('validates known connector error codes strictly', () => {
    expect(isConnectorErrorCode('oauth-port-conflict')).toBe(true)
    expect(isConnectorErrorCode('upstream-unreachable')).toBe(true)
    expect(isConnectorErrorCode('constructor')).toBe(false)
    expect(isConnectorErrorCode(42)).toBe(false)
  })
})
