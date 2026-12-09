import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const defaultRepoRoot = fileURLToPath(new URL('../../', import.meta.url))
const DEFAULT_TIMEOUT_MS = 10_000
const DEFAULT_CONCURRENCY = 5

/**
 * Credential-free live health probe for all curated connectors and watchlist candidates.
 * Never transmits or logs secrets, and strips query parameters from reported URLs.
 */
export async function probeCatalog(options = {}) {
  const repoRoot = resolve(options.repoRoot ?? defaultRepoRoot)
  const vantage = options.vantage ?? 'local'
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const concurrency = options.concurrency ?? DEFAULT_CONCURRENCY
  const fetchImpl = options.fetchImpl ?? globalThis.fetch

  const snapshotPath = resolve(options.snapshotPath ?? resolve(repoRoot, 'packages/connector-hub/catalog/index.json'))
  const watchlistPath = resolve(options.watchlistPath ?? resolve(repoRoot, '.autonomy/watchlist.json'))

  const catalog = JSON.parse(await readFile(snapshotPath, 'utf8'))
  const watchlist = await readFile(watchlistPath, 'utf8').then(JSON.parse).catch(() => ({ candidates: [] }))

  const connectors = await mapConcurrent(catalog.connectors, concurrency, connector =>
    probeConnector(connector, { timeoutMs, fetchImpl }),
  )

  const candidates = await mapConcurrent(watchlist.candidates ?? [], concurrency, candidate =>
    probeWatchCandidate(candidate, { timeoutMs, fetchImpl }),
  )

  const summary = {
    total: connectors.length,
    healthy: connectors.filter(item => item.status === 'healthy').length,
    degraded: connectors.filter(item => item.status === 'degraded').length,
    down: connectors.filter(item => item.status === 'down').length,
    watchlistTotal: candidates.length,
    watchlistReachable: candidates.filter(item => item.status === 'healthy').length,
  }

  const report = {
    schemaVersion: 1,
    probedAt: new Date().toISOString(),
    vantage,
    catalogRevision: catalog.revision,
    summary,
    connectors,
    watchlist: candidates,
  }

  if (options.outputPath) {
    const out = resolve(options.outputPath)
    await mkdir(dirname(out), { recursive: true })
    await writeFile(out, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
  }

  return report
}

async function probeConnector(connector, { timeoutMs, fetchImpl }) {
  const startedAt = Date.now()
  const remoteUrl = connector.remote?.url
  const endpoint = await probeMcpEndpoint(remoteUrl, connector.remote?.headers, { timeoutMs, fetchImpl })

  let oauth = null
  if (connector.auth?.type === 'oauth') {
    oauth = await probeOAuthMetadata(remoteUrl, connector.auth, endpoint.wwwAuthenticate, { timeoutMs, fetchImpl })
  }

  let status = 'healthy'
  if (!endpoint.reachable) {
    status = 'down'
  } else if (endpoint.httpStatus === 404 || (endpoint.httpStatus >= 500 && endpoint.httpStatus < 600)) {
    status = 'degraded'
  } else if (oauth && oauth.cimdOk === false) {
    status = 'degraded'
  }

  return {
    id: connector.id,
    name: connector.name,
    publisher: connector.publisher,
    authType: connector.auth?.type ?? 'none',
    url: sanitizeUrl(remoteUrl),
    status,
    latencyMs: Date.now() - startedAt,
    httpStatus: endpoint.httpStatus,
    error: endpoint.error,
    oauth,
  }
}

async function probeWatchCandidate(candidate, { timeoutMs, fetchImpl }) {
  const startedAt = Date.now()
  const endpoint = await probeMcpEndpoint(candidate.url, undefined, { timeoutMs, fetchImpl })
  let oauth = null
  if (candidate.kind === 'oauth') {
    oauth = await probeOAuthMetadata(
      candidate.url,
      { type: 'oauth', clientMetadataUrl: candidate.clientMetadataUrl },
      endpoint.wwwAuthenticate,
      { timeoutMs, fetchImpl },
    )
  }
  const status = !endpoint.reachable
    ? 'down'
    : (endpoint.httpStatus === 404 || endpoint.httpStatus >= 500 ? 'degraded' : 'healthy')

  return {
    id: candidate.id,
    name: candidate.name,
    url: sanitizeUrl(candidate.url),
    reason: candidate.reason,
    status,
    latencyMs: Date.now() - startedAt,
    httpStatus: endpoint.httpStatus,
    error: endpoint.error,
    oauth,
  }
}

async function probeMcpEndpoint(rawUrl, extraHeaders, { timeoutMs, fetchImpl }) {
  try {
    const headers = {
      Accept: 'application/json, text/event-stream',
      'Content-Type': 'application/json',
      ...(extraHeaders ?? {}),
    }
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'dsh-connector-hub-probe', version: '1.0.0' },
      },
    })
    const response = await fetchWithTimeout(fetchImpl, rawUrl, { method: 'POST', headers, body, redirect: 'follow' }, timeoutMs)
    const wwwAuthenticate = response.headers?.get?.('www-authenticate') ?? null
    await response.body?.cancel?.().catch(() => {})
    return {
      reachable: true,
      httpStatus: response.status,
      wwwAuthenticate,
      error: null,
    }
  } catch (error) {
    return {
      reachable: false,
      httpStatus: null,
      wwwAuthenticate: null,
      error: summarizeError(error),
    }
  }
}

async function probeOAuthMetadata(rawUrl, auth, wwwAuthenticate, { timeoutMs, fetchImpl }) {
  const result = {
    protectedResourceUrl: null,
    protectedResourceOk: null,
    authServerIssuer: null,
    supportsCimd: null,
    cimdOk: null,
  }

  // 1. Check CIMD URL if configured
  if (typeof auth?.clientMetadataUrl === 'string') {
    try {
      const res = await fetchWithTimeout(fetchImpl, auth.clientMetadataUrl, { method: 'GET' }, timeoutMs)
      result.cimdOk = res.ok
      await res.body?.cancel?.().catch(() => {})
    } catch {
      result.cimdOk = false
    }
  }

  // 2. Discover protected resource metadata URL
  let prUrl = extractResourceMetadataUrl(wwwAuthenticate)
  if (!prUrl) {
    try {
      const parsed = new URL(rawUrl)
      prUrl = `${parsed.origin}/.well-known/oauth-protected-resource`
    } catch {
      return result
    }
  }
  result.protectedResourceUrl = sanitizeUrl(prUrl)

  try {
    const prRes = await fetchWithTimeout(fetchImpl, prUrl, { method: 'GET', headers: { Accept: 'application/json' } }, timeoutMs)
    result.protectedResourceOk = prRes.ok
    if (!prRes.ok) {
      await prRes.body?.cancel?.().catch(() => {})
      return result
    }
    const prDoc = await prRes.json().catch(() => null)
    const authServer = Array.isArray(prDoc?.authorization_servers) ? prDoc.authorization_servers[0] : null
    if (typeof authServer === 'string') {
      const asUrl = buildAuthServerMetadataUrl(authServer)
      const asRes = await fetchWithTimeout(fetchImpl, asUrl, { method: 'GET', headers: { Accept: 'application/json' } }, timeoutMs)
      if (asRes.ok) {
        const asDoc = await asRes.json().catch(() => null)
        result.authServerIssuer = typeof asDoc?.issuer === 'string' ? asDoc.issuer : authServer
        result.supportsCimd = asDoc?.client_id_metadata_document_supported === true
      } else {
        await asRes.body?.cancel?.().catch(() => {})
      }
    }
  } catch {
    result.protectedResourceOk = false
  }
  return result
}

function extractResourceMetadataUrl(header) {
  if (typeof header !== 'string') return null
  const match = header.match(/resource_metadata="([^"]+)"/i)
  return match ? match[1] : null
}

function buildAuthServerMetadataUrl(issuer) {
  const parsed = new URL(issuer)
  const pathname = parsed.pathname.replace(/\/+$/, '')
  return pathname
    ? `${parsed.origin}/.well-known/oauth-authorization-server${pathname}`
    : `${parsed.origin}/.well-known/oauth-authorization-server`
}

async function fetchWithTimeout(fetchImpl, url, init, timeoutMs) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error(`Timeout after ${timeoutMs}ms`)), timeoutMs)
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
}

export function sanitizeUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl)
    return `${parsed.origin}${parsed.pathname}${parsed.search ? '?<redacted>' : ''}`
  } catch {
    return '<invalid-url>'
  }
}

function summarizeError(error) {
  const cause = error?.cause?.code ?? error?.cause?.message
  const base = error instanceof Error ? error.message : String(error)
  const combined = cause && !base.includes(String(cause)) ? `${base} (${cause})` : base
  return combined.slice(0, 180)
}

async function mapConcurrent(items, limit, worker) {
  const results = new Array(items.length)
  let nextIndex = 0
  async function run() {
    while (nextIndex < items.length) {
      const current = nextIndex++
      results[current] = await worker(items[current], current)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, Math.max(1, items.length)) }, run))
  return results
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2)
  const flag = name => {
    const idx = args.indexOf(name)
    return idx === -1 ? undefined : args[idx + 1]
  }
  const report = await probeCatalog({
    vantage: flag('--vantage') ?? 'local',
    outputPath: flag('--output'),
    timeoutMs: flag('--timeout') ? Number(flag('--timeout')) : undefined,
  })
  console.log(
    `Catalog probe [${report.vantage}] rev=${report.catalogRevision}: ` +
    `${report.summary.healthy}/${report.summary.total} healthy, ` +
    `${report.summary.degraded} degraded, ${report.summary.down} down`,
  )
  for (const item of report.connectors) {
    if (item.status !== 'healthy') {
      console.log(`  - ${item.id}: ${item.status} (http=${item.httpStatus ?? 'n/a'}, error=${item.error ?? 'none'})`)
    }
  }
}
