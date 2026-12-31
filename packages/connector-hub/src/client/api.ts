import type { CatalogUpdate } from '../shared/catalog'
import type { ToolLoadingMode } from '../shared/config'
import type { CustomConnectorInput } from '../shared/custom-connector'
import type { EntryPlacement } from '../shared/entry-placement'
import type { SessionConnectorsResponse } from '../shared/session-policy'
import { isConnectorErrorCode, type ConnectorErrorCode } from '../shared/status'
import type { ConnectorToolPolicy } from '../shared/tool-policy'
import type { CatalogResult } from '../host/catalog'
import type { OAuthAttemptView, OAuthStartResult } from '../host/oauth'
import type { CatalogUpdateApplicationOptions, ConnectorView } from '../host/service'

export type CatalogResponse = CatalogResult & { updates: CatalogUpdate[] }
export type FetchImplementation = typeof globalThis.fetch

export interface ConnectorHubApi {
  getCatalog(): Promise<CatalogResponse>
  refreshCatalog(): Promise<CatalogResponse>
  listConnectors(): Promise<ConnectorView[]>
  connectApiKey(id: string, key?: string, options?: CatalogUpdateApplicationOptions): Promise<ConnectorView>
  connectCustom(input: CustomConnectorInput): Promise<ConnectorView>
  startOAuth(id: string, options?: CatalogUpdateApplicationOptions): Promise<OAuthStartResult>
  oauthStatus(attemptId: string): Promise<OAuthAttemptView>
  cancelOAuth(attemptId: string): Promise<{ cancelled: true }>
  probe(id: string): Promise<ConnectorView>
  remount(id: string): Promise<ConnectorView>
  setEnabled(id: string, enabled: boolean): Promise<ConnectorView>
  setToolPolicy(id: string, policy: ConnectorToolPolicy): Promise<ConnectorView>
  setToolLoading(id: string, toolLoading: ToolLoadingMode): Promise<ConnectorView>
  remove(id: string): Promise<{ removed: true }>
}

interface EntryPlacementApi {
  getEntryPlacement(signal?: AbortSignal): Promise<{ placement: EntryPlacement }>
  saveEntryPlacement(placement: EntryPlacement): Promise<{ placement: EntryPlacement }>
}

export interface SessionConnectorsApi {
  getSessionConnectors(sessionId: string): Promise<SessionConnectorsResponse>
  setSessionConnector(sessionId: string, id: string, enabled: boolean): Promise<SessionConnectorsResponse>
}

export class ConnectorHubApiError extends Error {
  constructor(message: string, readonly status: number, readonly errorCode: ConnectorErrorCode | null = null) {
    super(message)
    this.name = 'ConnectorHubApiError'
  }
}

/** Browser transport for the owner-only Host routes. Keys only exist in request bodies. */
export function createConnectorHubApi(
  fetchImpl: FetchImplementation = globalThis.fetch,
): ConnectorHubApi & EntryPlacementApi & SessionConnectorsApi {
  async function request<T>(path: string, init?: RequestInit): Promise<T> {
    const response = await fetchImpl(`api/connector-hub/${path}`, init)
    const body = await response.json().catch(() => null) as unknown
    if (!response.ok) {
      const message = isRecord(body) && typeof body.error === 'string'
        ? body.error
        : `HTTP ${response.status}`
      const errorCode = isRecord(body) && isConnectorErrorCode(body.errorCode)
        ? body.errorCode
        : null
      throw new ConnectorHubApiError(message, response.status, errorCode)
    }
    return body as T
  }

  function post<T>(path: string, body?: Record<string, unknown>): Promise<T> {
    return request<T>(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
  }

  return {
    getCatalog: () => request<CatalogResponse>('catalog'),
    refreshCatalog: () => post<CatalogResponse>('catalog-refresh'),
    listConnectors: () => request<ConnectorView[]>('connectors'),
    getEntryPlacement: signal => request('entry-placement', { signal, cache: 'no-store' }),
    saveEntryPlacement: placement => post('set-entry-placement', { placement }),
    connectApiKey: (id, key, options) => post<ConnectorView>('api-key-connect', { id, key, ...options }),
    connectCustom: input => post<ConnectorView>('custom-connect', { ...input }),
    startOAuth: (id, options) => post<OAuthStartResult>('oauth-start', { id, ...options }),
    oauthStatus: attemptId => post<OAuthAttemptView>('oauth-status', { attemptId }),
    cancelOAuth: attemptId => post<{ cancelled: true }>('oauth-cancel', { attemptId }),
    probe: id => post<ConnectorView>('probe', { id }),
    remount: id => post<ConnectorView>('remount', { id }),
    setEnabled: (id, enabled) => post<ConnectorView>('set-enabled', { id, enabled }),
    setToolPolicy: (id, policy) => post<ConnectorView>('set-tool-policy', {
      id,
      readOnly: policy.readOnly === true,
      disabledTools: policy.disabledTools ?? [],
      ...(policy.allowResources !== undefined ? { allowResources: policy.allowResources } : {}),
    }),
    setToolLoading: (id, toolLoading) => post<ConnectorView>('set-tool-loading', { id, toolLoading }),
    remove: id => post<{ removed: true }>('remove', { id }),
    getSessionConnectors: sessionId => post<SessionConnectorsResponse>('session-connectors', { sessionId }),
    setSessionConnector: (sessionId, id, enabled) =>
      post<SessionConnectorsResponse>('set-session-connector', { sessionId, id, enabled }),
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
