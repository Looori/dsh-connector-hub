import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const DEFAULT_REGISTRY = 'https://registry.npmjs.org'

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
  const registry = (options.registry ?? DEFAULT_REGISTRY).replace(/\/+$/, '')
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const maxAttempts = options.maxAttempts ?? 24
  const delayMs = options.delayMs ?? 8000
  const encoded = packageName.replace('/', '%2f')
  const baseUrl = `${registry}/${encoded}`

  let lastError = 'version not yet visible on registry'
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const url = `${baseUrl}?t=${Date.now()}`
      const res = await fetchImpl(url, { headers: { Accept: 'application/json', 'Cache-Control': 'no-cache' } })
      if (!res.ok) {
        lastError = `registry HTTP ${res.status}`
      } else {
        const doc = await res.json()
        const versionDoc = doc?.versions?.[version]
        const timeIso = doc?.time?.[version]
        if (versionDoc?.dist?.tarball && typeof timeIso === 'string') {
          const publishTimestamp = Math.floor(Date.parse(timeIso) / 1000)
          if (!Number.isFinite(publishTimestamp) || publishTimestamp <= 0) {
            throw new Error(`Invalid registry publish timestamp: ${timeIso}`)
          }
          const tarballRes = await fetchImpl(versionDoc.dist.tarball)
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
              tarballUrl: versionDoc.dist.tarball,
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
      const res = await fetchImpl(bustUrl, { headers: { 'Cache-Control': 'no-cache' } })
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
    const meta = await fetchRegistryReleaseMeta(flag('--package') ?? 'dsh-connector-hub', flag('--version'))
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
  } else {
    console.error('Usage: release-helpers.mjs <canary-version|registry-meta|record-release|verify-live> ...')
    process.exitCode = 1
  }
}
