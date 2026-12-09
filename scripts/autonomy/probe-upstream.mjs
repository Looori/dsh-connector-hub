import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const defaultRepoRoot = fileURLToPath(new URL('../../', import.meta.url))
const DEFAULT_REGISTRY = 'https://registry.npmjs.org'

/**
 * Query the official npm registry for upstream DeepSeek Harness and MCP client SDK releases,
 * comparing them with our declared compatibility ranges in packages/connector-hub/package.json.
 */
export async function probeUpstream(options = {}) {
  const repoRoot = resolve(options.repoRoot ?? defaultRepoRoot)
  const registry = (options.registry ?? DEFAULT_REGISTRY).replace(/\/+$/, '')
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const pkg = JSON.parse(await readFile(resolve(repoRoot, 'packages/connector-hub/package.json'), 'utf8'))

  const dshMeta = await fetchPackageDistTags(fetchImpl, registry, '@deepseek-ai/dsh')
  const mcpMeta = await fetchPackageDistTags(fetchImpl, registry, '@modelcontextprotocol/client')

  const alerts = []
  const declaredEngine = pkg.engines?.dsh ?? ''
  const declaredMcp = pkg.dependencies?.['@modelcontextprotocol/client'] ?? ''

  if (dshMeta.distTags?.latest && !satisfiesUpperMinor(dshMeta.distTags.latest, declaredEngine)) {
    alerts.push(`Upstream @deepseek-ai/dsh@latest (${dshMeta.distTags.latest}) exceeds declared engines.dsh (${declaredEngine})`)
  }
  if (dshMeta.distTags?.next && !satisfiesUpperMinor(dshMeta.distTags.next, declaredEngine)) {
    alerts.push(`Upstream @deepseek-ai/dsh@next (${dshMeta.distTags.next}) exceeds declared engines.dsh (${declaredEngine})`)
  }

  const report = {
    schemaVersion: 1,
    probedAt: new Date().toISOString(),
    registry,
    pluginVersion: pkg.version,
    declaredEnginesDsh: declaredEngine,
    declaredMcpClient: declaredMcp,
    upstream: {
      dsh: dshMeta,
      mcpClient: mcpMeta,
    },
    alerts,
  }

  if (options.outputPath) {
    const out = resolve(options.outputPath)
    await mkdir(dirname(out), { recursive: true })
    await writeFile(out, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
  }

  return report
}

async function fetchPackageDistTags(fetchImpl, registry, packageName) {
  const encoded = packageName.replace('/', '%2f')
  const url = `${registry}/${encoded}`
  try {
    const res = await fetchImpl(url, {
      headers: { Accept: 'application/vnd.npm.install-v1+json' },
    })
    if (!res.ok) {
      return { packageName, ok: false, httpStatus: res.status, distTags: {}, error: `HTTP ${res.status}` }
    }
    const data = await res.json()
    return {
      packageName,
      ok: true,
      httpStatus: res.status,
      distTags: data['dist-tags'] ?? {},
      error: null,
    }
  } catch (error) {
    return {
      packageName,
      ok: false,
      httpStatus: null,
      distTags: {},
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

/** Check `<X.Y.Z` upper bound in ranges like `>=0.2.1-rc.5 <0.3.0`. */
export function satisfiesUpperMinor(version, range) {
  const upperMatch = String(range).match(/<\s*(\d+)\.(\d+)\.(\d+)/)
  const verMatch = String(version).match(/^(\d+)\.(\d+)\.(\d+)/)
  if (!upperMatch || !verMatch) return true
  const upper = [Number(upperMatch[1]), Number(upperMatch[2]), Number(upperMatch[3])]
  const ver = [Number(verMatch[1]), Number(verMatch[2]), Number(verMatch[3])]
  for (let i = 0; i < 3; i++) {
    if (ver[i] < upper[i]) return true
    if (ver[i] > upper[i]) return false
  }
  return false
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2)
  const idx = args.indexOf('--output')
  const outputPath = idx === -1 ? undefined : args[idx + 1]
  const report = await probeUpstream({ outputPath })
  console.log(
    `Upstream probe: dsh@latest=${report.upstream.dsh.distTags.latest ?? 'n/a'} ` +
    `dsh@next=${report.upstream.dsh.distTags.next ?? 'n/a'} ` +
    `mcp-client@latest=${report.upstream.mcpClient.distTags.latest ?? 'n/a'}`,
  )
  for (const alert of report.alerts) console.log(`  ALERT: ${alert}`)
}
