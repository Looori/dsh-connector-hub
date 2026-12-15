import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const DEFAULT_REGISTRY = 'https://registry.npmjs.org'
const FETCH_TIMEOUT_MS = 15_000
const STRICT_PACKAGE_NAME_PATTERN = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

function isLoopbackHost(hostname) {
  return LOOPBACK_HOSTS.has(String(hostname ?? '').toLowerCase())
}

export function normalizeRegistryUrl(registry) {
  const raw = String(registry ?? DEFAULT_REGISTRY).trim().replace(/\/+$/, '')
  let parsed
  try {
    parsed = new URL(raw)
  } catch {
    throw new Error(`Invalid registry URL: ${raw}`)
  }
  if (parsed.username || parsed.password) {
    throw new Error('Registry URL must not include embedded credentials')
  }
  if (parsed.search || parsed.hash) {
    throw new Error('Registry URL must not include query parameters or fragments')
  }
  if (parsed.protocol === 'https:') {
    return raw
  }
  if (parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname)) {
    return raw
  }
  throw new Error(`Unsupported registry protocol or non-loopback HTTP registry: ${raw}`)
}

export function assertSafeTarballUrl(tarballUrl, registryUrl) {
  let parsed
  try {
    parsed = new URL(String(tarballUrl ?? ''))
  } catch {
    throw new Error(`Invalid tarball URL: ${tarballUrl}`)
  }
  if (parsed.username || parsed.password) {
    throw new Error('Tarball URL must not include embedded credentials')
  }
  const registryParsed = new URL(registryUrl)
  if (parsed.protocol === 'https:') {
    return parsed.href
  }
  if (
    parsed.protocol === 'http:' &&
    registryParsed.protocol === 'http:' &&
    isLoopbackHost(parsed.hostname)
  ) {
    return parsed.href
  }
  throw new Error(`Unsupported or downgraded tarball URL: ${tarballUrl}`)
}

export function encodePackageName(packageName) {
  const trimmed = String(packageName ?? '').trim()
  if (!STRICT_PACKAGE_NAME_PATTERN.test(trimmed)) {
    throw new Error(`Invalid package name: ${packageName}`)
  }
  return trimmed.replace(/\//g, '%2f')
}

function fetchWithTimeout(fetchImpl, url, init = {}) {
  if (fetchImpl !== globalThis.fetch || init.signal) {
    return fetchImpl(url, init)
  }
  return fetchImpl(url, { ...init, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
}

/**
 * Compute target release version from current version, bump mode, and run number.
 */
export function computeCanaryVersion(baseVersion, runNumber) {
  const clean = String(baseVersion).replace(/-.*$/, '')
  if (!/^\d+\.\d+\.\d+$/.test(clean)) {
    throw new Error(`Invalid base semver version: ${baseVersion}`)
  }
  const run = Number.isInteger(Number(runNumber)) && Number(runNumber) > 0 ? Number(runNumber) : 1
  return `${clean}-canary.${run}`
}

export function bumpSemver(currentVersion, bump) {
  const match = String(currentVersion).match(/^(\d+)\.(\d+)\.(\d+)/)
  if (!match) throw new Error(`Invalid semver version: ${currentVersion}`)
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  if (bump === 'patch') return `${major}.${minor}.${patch + 1}`
  if (bump === 'minor') return `${major}.${minor + 1}.0`
  if (/^\d+\.\d+\.\d+$/.test(String(bump))) return String(bump)
  throw new Error(`Unsupported bump target: ${bump}`)
}

/**
 * Poll the official npm registry until the published version appears,
 * returning its exact Unix publish timestamp, shasum, integrity, and tarball SHA-256.
 */
export async function fetchRegistryReleaseMeta(packageName, version, options = {}) {
  const registry = normalizeRegistryUrl(options.registry)
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const maxAttempts = options.maxAttempts ?? 36
  const delayMs = options.delayMs ?? 10_000
  const encoded = encodePackageName(packageName)
  const baseUrl = `${registry}/${encoded}`

  let lastError = 'version not yet visible on registry'
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const url = `${baseUrl}?t=${Date.now()}`
      const res = await fetchWithTimeout(fetchImpl, url, {
        headers: { Accept: 'application/json', 'Cache-Control': 'no-cache' },
      })
      if (!res.ok) {
        lastError = `registry HTTP ${res.status}`
      } else {
        const doc = await res.json()
        const versions = doc?.versions && typeof doc.versions === 'object' ? doc.versions : null
        const times = doc?.time && typeof doc.time === 'object' ? doc.time : null
        const versionDoc = versions && Object.hasOwn(versions, version) ? versions[version] : null
        const timeIso = times && Object.hasOwn(times, version) ? times[version] : null
        if (versionDoc?.dist?.tarball && typeof timeIso === 'string') {
          const publishTimestamp = Math.floor(Date.parse(timeIso) / 1000)
          if (!Number.isFinite(publishTimestamp) || publishTimestamp <= 0) {
            throw new Error(`Invalid registry publish timestamp: ${timeIso}`)
          }
          const tarballUrl = assertSafeTarballUrl(versionDoc.dist.tarball, registry)
          const tarballRes = await fetchWithTimeout(fetchImpl, tarballUrl)
          if (!tarballRes.ok) {
            lastError = `tarball HTTP ${tarballRes.status}`
          } else {
            const bytes = Buffer.from(await tarballRes.arrayBuffer())
            const sha256 = createHash('sha256').update(bytes).digest('hex')
            const sha1 = createHash('sha1').update(bytes).digest('hex')
            if (versionDoc.dist.shasum && sha1 !== versionDoc.dist.shasum) {
              throw new Error(`Tarball SHA-1 mismatch: got ${sha1}, registry reported ${versionDoc.dist.shasum}`)
            }
            return {
              packageName,
              version,
              publishTimeIso: timeIso,
              publishTimestamp,
              tarballUrl,
              shasum: versionDoc.dist.shasum ?? sha1,
              integrity: versionDoc.dist.integrity ?? null,
              sha256,
              bytes: bytes.length,
            }
          }
        }
      }
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
    }
    if (attempt < maxAttempts) await sleep(delayMs)
  }

  throw new Error(`Timed out waiting for ${packageName}@${version} on ${registry}: ${lastError}`)
}

/**
 * Poll the un-busted npm install packument endpoint (Accept: application/vnd.npm.install-v1+json)
 * until the CDN edge serving `npm install` exposes the newly published version.
 *
 * Unlike `fetchRegistryReleaseMeta` (which uses `?t=` to query origin immediately),
 * `npm install` requests the cacheable abbreviated corgi packument without a query string,
 * which Cloudflare/Fastly can serve stale for seconds to minutes after publish.
 */
export async function waitForInstallPackument(packageName, version, options = {}) {
  const registry = normalizeRegistryUrl(options.registry)
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const maxAttempts = options.maxAttempts ?? 36
  const delayMs = options.delayMs ?? 10_000
  const encoded = encodePackageName(packageName)
  const url = `${registry}/${encoded}`

  let lastError = 'version not yet visible in abbreviated install packument'
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const res = await fetchWithTimeout(fetchImpl, url, {
        headers: {
          Accept: 'application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8',
        },
      })
      if (!res.ok) {
        lastError = `registry HTTP ${res.status}`
      } else {
        const doc = await res.json()
        const versions = doc?.versions && typeof doc.versions === 'object' ? doc.versions : null
        const versionDoc = versions && Object.hasOwn(versions, version) ? versions[version] : null
        if (versionDoc?.dist?.tarball && typeof versionDoc.dist.tarball === 'string') {
          assertSafeTarballUrl(versionDoc.dist.tarball, registry)
          return { ok: true, packageName, version, attempts: attempt }
        }
        lastError = `version ${version} not yet present in CDN install packument`
      }
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
    }
    if (attempt < maxAttempts) await sleep(delayMs)
  }

  throw new Error(`Timed out waiting for install packument ${packageName}@${version} on ${registry}: ${lastError}`)
}

/**
 * Verify whether an exact target version is already live on npm@latest with
 * identical packument shasum and SRI integrity, enabling idempotent resume.
 */
export async function checkPublishedTarballMatch({
  packageName,
  version,
  localShasum,
  localIntegrity,
  registry,
  fetchImpl = globalThis.fetch,
}) {
  const normalizedRegistry = normalizeRegistryUrl(registry)
  const encoded = encodePackageName(packageName)
  const cleanVersion = String(version ?? '').trim()
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(cleanVersion)) {
    throw new Error(`Invalid target version: ${version}`)
  }
  if (!localShasum || !localIntegrity) {
    throw new Error('localShasum and localIntegrity are required')
  }

  const res = await fetchWithTimeout(fetchImpl, `${normalizedRegistry}/${encoded}?t=${Date.now()}`, {
    headers: { Accept: 'application/json', 'Cache-Control': 'no-cache' },
  })
  if (res.status === 404) {
    return { alreadyPublished: false }
  }
  if (!res.ok) {
    throw new Error(`Failed to query registry for ${packageName}: HTTP ${res.status}`)
  }

  const doc = await res.json()
  const versions = doc?.versions && typeof doc.versions === 'object' ? doc.versions : null
  const versionDoc = versions && Object.hasOwn(versions, cleanVersion) ? versions[cleanVersion] : null
  if (!versionDoc) {
    return { alreadyPublished: false }
  }

  const distTags = doc?.['dist-tags'] && typeof doc['dist-tags'] === 'object' ? doc['dist-tags'] : null
  const currentLatest = distTags && Object.hasOwn(distTags, 'latest') ? distTags.latest : null
  if (currentLatest !== cleanVersion) {
    throw new Error(
      `${packageName}@${cleanVersion} already exists on npm but dist-tags.latest is "${currentLatest ?? 'none'}"`,
    )
  }

  const remoteShasum = versionDoc?.dist?.shasum
  const remoteIntegrity = versionDoc?.dist?.integrity
  if (remoteShasum !== localShasum || remoteIntegrity !== localIntegrity) {
    throw new Error(
      `${packageName}@${cleanVersion} is already published on npm with different checksum/integrity (${remoteShasum} !== ${localShasum})`,
    )
  }

  return {
    alreadyPublished: true,
    packageName,
    version: cleanVersion,
    shasum: remoteShasum,
    integrity: remoteIntegrity,
  }
}

/**
 * Record an officially published version into market/releases.json atomically.
 */
export async function recordMarketRelease(releasesPath, { packageName, version, publishTimestamp, enginesDsh }) {
  const path = resolve(releasesPath)
  const data = JSON.parse(await readFile(path, 'utf8'))
  if (!data[packageName] || typeof data[packageName] !== 'object') {
    data[packageName] = {}
  }
  data[packageName][version] = {
    publishTimestamp,
    engines: enginesDsh,
  }
  await atomicWrite(path, `${JSON.stringify(data, null, 2)}\n`)
  return data
}

/**
 * Poll a live GitHub Pages URL until HTTP 200 matches expected byte-for-byte SHA-256.
 */
export async function verifyLiveUrlSha256(url, expectedBytes, options = {}) {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const maxAttempts = options.maxAttempts ?? 18
  const delayMs = options.delayMs ?? 10_000
  const expectedHash = createHash('sha256').update(expectedBytes).digest('hex')

  let lastStatus = 'unreachable'
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const bustUrl = `${url}${url.includes('?') ? '&' : '?'}t=${Date.now()}`
      const res = await fetchWithTimeout(fetchImpl, bustUrl, { headers: { 'Cache-Control': 'no-cache' } })
      if (res.ok) {
        const body = Buffer.from(await res.arrayBuffer())
        const actualHash = createHash('sha256').update(body).digest('hex')
        if (actualHash === expectedHash) {
          return { ok: true, url, sha256: actualHash, attempts: attempt }
        }
        lastStatus = `hash mismatch (${actualHash} !== ${expectedHash})`
      } else {
        lastStatus = `HTTP ${res.status}`
      }
    } catch (error) {
      lastStatus = error instanceof Error ? error.message : String(error)
    }
    if (attempt < maxAttempts) await sleep(delayMs)
  }
  throw new Error(`Live URL verification failed for ${url}: ${lastStatus}`)
}

async function atomicWrite(path, contents) {
  await mkdir(dirname(path), { recursive: true })
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, contents, 'utf8')
    await rename(temporary, path)
  } catch (error) {
    await unlink(temporary).catch(() => {})
    throw error
  }
}

function sleep(ms) {
  return new Promise(resolvePromise => setTimeout(resolvePromise, ms))
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [cmd, ...args] = process.argv.slice(2)
  const flag = name => {
    const idx = args.indexOf(name)
    return idx === -1 ? undefined : args[idx + 1]
  }
  if (cmd === 'canary-version') {
    console.log(computeCanaryVersion(flag('--base'), flag('--run')))
  } else if (cmd === 'registry-meta') {
    const meta = await fetchRegistryReleaseMeta(flag('--package') ?? 'dsh-connector-hub', flag('--version'), {
      registry: flag('--registry'),
      maxAttempts: flag('--attempts') ? Number(flag('--attempts')) : undefined,
      delayMs: flag('--delay') ? Number(flag('--delay')) : undefined,
    })
    console.log(JSON.stringify(meta, null, 2))
  } else if (cmd === 'record-release') {
    await recordMarketRelease(flag('--releases') ?? 'market/releases.json', {
      packageName: flag('--package') ?? 'dsh-connector-hub',
      version: flag('--version'),
      publishTimestamp: Number(flag('--timestamp')),
      enginesDsh: flag('--engines'),
    })
    console.log(`Recorded ${flag('--version')} into ${flag('--releases') ?? 'market/releases.json'}`)
  } else if (cmd === 'verify-live') {
    const expected = await readFile(resolve(flag('--file')))
    const res = await verifyLiveUrlSha256(flag('--url'), expected, {
      maxAttempts: flag('--attempts') ? Number(flag('--attempts')) : 18,
      delayMs: flag('--delay') ? Number(flag('--delay')) : 10_000,
    })
    console.log(`Verified ${res.url} (sha256=${res.sha256}, attempts=${res.attempts})`)
  } else if (cmd === 'check-published') {
    const packRaw = JSON.parse(await readFile(resolve(flag('--pack-json')), 'utf8'))
    const packEntry = Array.isArray(packRaw) ? packRaw[0] : packRaw
    const match = await checkPublishedTarballMatch({
      packageName: flag('--package') ?? 'dsh-connector-hub',
      version: flag('--version'),
      localShasum: packEntry?.shasum,
      localIntegrity: packEntry?.integrity,
      registry: flag('--registry'),
    })
    console.log(JSON.stringify(match))
  } else {
    console.error('Usage: release-helpers.mjs <canary-version|registry-meta|check-published|record-release|verify-live> ...')
    process.exitCode = 1
  }
}
