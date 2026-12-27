import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { buildCockpit, parseRoadmapFromIntent, publishCockpit } from '../scripts/autonomy/cockpit-build.mjs'
import { classifyRiskTier, runConstitutionCheck } from '../scripts/autonomy/constitution-check.mjs'
import { probeCatalog, sanitizeUrl } from '../scripts/autonomy/probe-catalog.mjs'
import { probeUpstream, satisfiesUpperMinor } from '../scripts/autonomy/probe-upstream.mjs'
import {
  assertSafeTarballUrl,
  bumpSemver,
  checkPublishedTarballMatch,
  computeCanaryVersion,
  encodePackageName,
  fetchRegistryReleaseMeta,
  normalizeRegistryUrl,
  recordMarketRelease,
  verifyLiveUrlSha256,
  waitForInstallPackument,
} from '../scripts/autonomy/release-helpers.mjs'
import {
  assertSafePackageName,
  buildCleanNpmEnv,
  isTransientNpmInstallError,
  runNpmInstallWithRetry,
} from '../scripts/autonomy/verify-npm-install.mjs'

const repoRoot = fileURLToPath(new URL('../', import.meta.url))
const tempPaths: string[] = []

afterEach(async () => {
  await Promise.all(tempPaths.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

async function makeTempDir(prefix: string) {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempPaths.push(dir)
  return dir
}

describe('autonomy constitution checker', () => {
  it('passes against the repository baseline with zero violations', async () => {
    const report = await runConstitutionCheck({ repoRoot, changedFiles: [] })
    expect(report.ok).toBe(true)
    expect(report.violations).toEqual([])
    expect(report.riskTier).toBe(0)
    expect(report.catalogRevision).toBeTruthy()
  })

  it('classifies risk tiers according to constitution path rules', async () => {
    const constitution = JSON.parse(await readFile(resolve(repoRoot, '.autonomy/constitution.json'), 'utf8'))
    expect(classifyRiskTier(['catalog/connectors/notion.yaml', 'README.md'], constitution.riskTiers)).toBe(0)
    expect(classifyRiskTier(['packages/connector-hub/src/client/App.tsx'], constitution.riskTiers)).toBe(1)
    expect(classifyRiskTier(['packages/connector-hub/src/host/gateway.ts'], constitution.riskTiers)).toBe(2)
  })

  it('rejects forbidden local-only paths and drifted legacy catalog hashes', async () => {
    const fakeSite = await makeTempDir('autonomy-site-')
    await mkdir(resolve(fakeSite, 'dsh-connector-hub/catalog/v1'), { recursive: true })
    await mkdir(resolve(fakeSite, 'dsh-connector-hub/catalog/v2'), { recursive: true })
    await writeFile(resolve(fakeSite, 'dsh-connector-hub/catalog/v1/index.json'), 'tampered-v1\n', 'utf8')
    await writeFile(resolve(fakeSite, 'dsh-connector-hub/catalog/v2/index.json'), 'tampered-v2\n', 'utf8')

    const report = await runConstitutionCheck({
      repoRoot,
      siteRoot: fakeSite,
      changedFiles: ['.dsh/token.json', 'docs/progress.md'],
    })
    expect(report.ok).toBe(false)
    expect(report.violations.some(v => v.includes('frozen catalog channel v1'))).toBe(true)
    expect(report.violations.some(v => v.includes('frozen catalog channel v2'))).toBe(true)
    expect(report.violations.some(v => v.includes('.dsh/token.json'))).toBe(true)
    expect(report.violations.some(v => v.includes('docs/progress.md'))).toBe(true)
  })

  it('enforces productIdentityInvariants and warns when intent.md changes', async () => {
    const baseReport = await runConstitutionCheck({
      repoRoot,
      changedFiles: ['.autonomy/intent.md'],
    })
    expect(baseReport.ok).toBe(true)
    expect(baseReport.warnings.some(w => w.includes('Product Critic'))).toBe(true)

    // Tampered copy missing required intent headings and weakened invariant must fail
    const fakeRepo = await makeTempDir('autonomy-identity-')
    await mkdir(resolve(fakeRepo, '.autonomy'), { recursive: true })
    const constitution = JSON.parse(await readFile(resolve(repoRoot, '.autonomy/constitution.json'), 'utf8'))
    constitution.productIdentityInvariants.mustRemainZeroBackend = false
    await writeFile(resolve(fakeRepo, '.autonomy/constitution.json'), JSON.stringify(constitution), 'utf8')
    await writeFile(resolve(fakeRepo, '.autonomy/state.json'), await readFile(resolve(repoRoot, '.autonomy/state.json'), 'utf8'), 'utf8')
    await writeFile(resolve(fakeRepo, '.autonomy/ledger.json'), await readFile(resolve(repoRoot, '.autonomy/ledger.json'), 'utf8'), 'utf8')
    await writeFile(resolve(fakeRepo, '.autonomy/release-intent.json'), await readFile(resolve(repoRoot, '.autonomy/release-intent.json'), 'utf8'), 'utf8')
    await writeFile(resolve(fakeRepo, '.autonomy/intent.md'), '# Wiped intent\n', 'utf8')

    const failed = await runConstitutionCheck({ repoRoot: fakeRepo, changedFiles: [] })
    expect(failed.ok).toBe(false)
    expect(failed.violations.some(v => v.includes('mustRemainZeroBackend'))).toBe(true)
    expect(failed.violations.some(v => v.includes('## Mission'))).toBe(true)
    expect(failed.violations.some(v => v.includes('structured roadmap checklist'))).toBe(true)
  })
})

describe('autonomy probes', () => {
  it('redacts query strings in reported URLs', () => {
    expect(sanitizeUrl('https://mcp.example.com/mcp?format=0&key=secret')).toBe('https://mcp.example.com/mcp?<redacted>')
    expect(sanitizeUrl('https://mcp.example.com/mcp')).toBe('https://mcp.example.com/mcp')
  })

  it('probes catalog endpoints without sending credentials and classifies responses', async () => {
    const dir = await makeTempDir('autonomy-probe-')
    const snapshot = resolve(dir, 'catalog.json')
    const watchlist = resolve(dir, 'watchlist.json')
    const output = resolve(dir, 'health.json')

    await writeFile(snapshot, JSON.stringify({
      schemaVersion: 1,
      revision: '2026-12-09.1',
      connectors: [
        {
          id: 'ok-oauth',
          name: { zh: '正常 OAuth', en: 'OK OAuth' },
          publisher: 'Test',
          remote: { type: 'streamable-http', url: 'https://ok.example.test/mcp' },
          auth: { type: 'oauth', clientMetadataUrl: 'https://ok.example.test/cimd.json' },
        },
        {
          id: 'broken-404',
          name: { zh: '失效服务', en: 'Broken' },
          publisher: 'Test',
          remote: { type: 'streamable-http', url: 'https://broken.example.test/mcp' },
          auth: { type: 'api-key', in: 'header', name: 'Authorization' },
        },
        {
          id: 'offline-net',
          name: { zh: '断网服务', en: 'Offline' },
          publisher: 'Test',
          remote: { type: 'streamable-http', url: 'https://offline.example.test/mcp' },
          auth: { type: 'none' },
        },
      ],
    }), 'utf8')
    await writeFile(watchlist, JSON.stringify({ candidates: [] }), 'utf8')

    const mockFetch = async (url: string) => {
      if (url === 'https://ok.example.test/mcp') {
        return new Response('', {
          status: 401,
          headers: { 'www-authenticate': 'Bearer resource_metadata="https://ok.example.test/.well-known/oauth-protected-resource"' },
        })
      }
      if (url === 'https://ok.example.test/cimd.json') return new Response('{}', { status: 200 })
      if (url === 'https://ok.example.test/.well-known/oauth-protected-resource') {
        return new Response(JSON.stringify({ authorization_servers: ['https://auth.example.test'] }), { status: 200 })
      }
      if (url === 'https://auth.example.test/.well-known/oauth-authorization-server') {
        return new Response(JSON.stringify({ issuer: 'https://auth.example.test', client_id_metadata_document_supported: true }), { status: 200 })
      }
      if (url === 'https://broken.example.test/mcp') return new Response('Not Found', { status: 404 })
      throw new Error('ECONNREFUSED')
    }

    const report = await probeCatalog({
      snapshotPath: snapshot,
      watchlistPath: watchlist,
      outputPath: output,
      vantage: 'test',
      fetchImpl: mockFetch,
    })

    expect(report.summary).toEqual({
      total: 3,
      healthy: 1,
      degraded: 1,
      down: 1,
      watchlistTotal: 0,
      watchlistReachable: 0,
    })
    expect(report.connectors[0].oauth?.supportsCimd).toBe(true)
    expect(report.connectors[0].oauth?.cimdOk).toBe(true)
    expect(report.connectors[1].status).toBe('degraded')
    expect(report.connectors[2].status).toBe('down')
    const written = JSON.parse(await readFile(output, 'utf8'))
    expect(written.vantage).toBe('test')
  })

  it('detects when upstream DSH releases cross the declared engines upper bound', async () => {
    expect(satisfiesUpperMinor('0.2.9', '>=0.2.1-rc.5 <0.3.0')).toBe(true)
    expect(satisfiesUpperMinor('0.3.0-rc.1', '>=0.2.1-rc.5 <0.3.0')).toBe(false)
    expect(satisfiesUpperMinor('0.3.0-rc.1', '>=0.2.1-rc.5 <0.4.0')).toBe(true)
    expect(satisfiesUpperMinor('0.4.0-rc.1', '>=0.2.1-rc.5 <0.4.0')).toBe(false)
    expect(satisfiesUpperMinor('0.4.0-rc.1', '>=0.2.1-rc.5 <0.5.0')).toBe(true)
    expect(satisfiesUpperMinor('0.5.0-rc.1', '>=0.2.1-rc.5 <0.5.0')).toBe(false)

    const compatible = await probeUpstream({
      repoRoot,
      fetchImpl: async (url: string) => {
        if (url.includes('dsh')) {
          return new Response(JSON.stringify({ 'dist-tags': { latest: '0.3.0-rc.5', next: '0.4.0-rc.1' } }), { status: 200 })
        }
        return new Response(JSON.stringify({ 'dist-tags': { latest: '2.6.0' } }), { status: 200 })
      },
    })
    expect(compatible.upstream.dsh.distTags.latest).toBe('0.3.0-rc.5')
    expect(compatible.alerts).toEqual([])

    const alertReport = await probeUpstream({
      repoRoot,
      fetchImpl: async (url: string) => {
        if (url.includes('dsh')) {
          return new Response(JSON.stringify({ 'dist-tags': { latest: '0.4.0-rc.1', next: '0.5.0-rc.1' } }), { status: 200 })
        }
        return new Response(JSON.stringify({ 'dist-tags': { latest: '2.6.0' } }), { status: 200 })
      },
    })
    expect(alertReport.alerts.length).toBe(1)
    expect(alertReport.alerts[0]).toContain('0.5.0-rc.1')
  })
})

describe('autonomy cockpit generator', () => {
  it('builds and publishes index.html and status.json without touching existing site folders', async () => {
    const fakeSite = await makeTempDir('autonomy-cockpit-site-')
    await mkdir(resolve(fakeSite, '.git'))
    await mkdir(resolve(fakeSite, 'dsh-connector-hub/catalog/v1'), { recursive: true })
    await writeFile(resolve(fakeSite, 'dsh-connector-hub/catalog/v1/index.json'), 'keep-v1\n', 'utf8')

    const built = await buildCockpit({ repoRoot })
    expect(built.status.catalog.count).toBeGreaterThanOrEqual(20)
    expect(built.status.roadmap.completedCount).toBeGreaterThanOrEqual(2)
    expect(built.status.roadmap.openCount).toBeGreaterThanOrEqual(2)
    expect(built.html).toContain('dsh-connector-hub')
    expect(built.html).toContain('ADR-007')
    expect(built.html).toContain('roadmapList')
    expect(parseRoadmapFromIntent('### H1\n- [x] Done\n- [ ] Next\n')).toEqual({
      completedCount: 1,
      openCount: 1,
      horizons: [{ title: 'H1', items: [{ done: true, text: 'Done' }, { done: false, text: 'Next' }] }],
    })

    const published = await publishCockpit({ repoRoot, siteRoot: fakeSite })
    expect(await readFile(published.htmlPath, 'utf8')).toContain('<!doctype html>')
    expect(JSON.parse(await readFile(published.statusPath, 'utf8')).catalog.count).toBe(built.status.catalog.count)
    expect(await readFile(resolve(fakeSite, 'dsh-connector-hub/catalog/v1/index.json'), 'utf8')).toBe('keep-v1\n')
  })

  it('preserves existing probe and upstream data when republished without fresh signals', async () => {
    const fakeSite = await makeTempDir('autonomy-cockpit-preserve-')
    await mkdir(resolve(fakeSite, '.git'))

    await publishCockpit({
      repoRoot,
      siteRoot: fakeSite,
      healthSignal: {
        probedAt: '2026-12-10T00:18:00.000Z',
        vantage: 'cloud',
        summary: { total: 20, healthy: 19, degraded: 1, down: 0, watchlistTotal: 2, watchlistReachable: 2 },
        connectors: [
          { id: 'notion', status: 'healthy', httpStatus: 401, latencyMs: 120 },
          { id: 'tencent-meeting', status: 'degraded', httpStatus: 500, latencyMs: 230 },
        ],
      },
      upstreamSignal: {
        probedAt: '2026-12-10T00:18:00.000Z',
        upstream: {
          dsh: { distTags: { latest: '0.2.2-rc.5', next: '0.2.2-rc.5' } },
          mcpClient: { distTags: { latest: '2.5.0' } },
        },
        alerts: [],
      },
    })

    // Republish without --health / --upstream (as release.yml and catalog-sync.yml do)
    const republished = await publishCockpit({ repoRoot, siteRoot: fakeSite })
    const preserved = JSON.parse(await readFile(republished.statusPath, 'utf8'))
    expect(preserved.upstream).toEqual({
      probedAt: '2026-12-10T00:18:00.000Z',
      dshLatest: '0.2.2-rc.5',
      dshNext: '0.2.2-rc.5',
      mcpClientLatest: '2.5.0',
      alerts: [],
    })
    expect(preserved.catalog.probedAt).toBe('2026-12-10T00:18:00.000Z')
    expect(preserved.catalog.vantage).toBe('cloud')
    expect(preserved.catalog.summary.healthy).toBe(1)
    expect(preserved.catalog.summary.degraded).toBe(1)
    expect(preserved.catalog.summary.watchlistTotal).toBe(2)
    expect(preserved.catalog.summary.watchlistReachable).toBe(2)
    expect(preserved.catalog.connectors.find((c: { id: string }) => c.id === 'notion')?.health).toEqual({
      status: 'healthy',
      httpStatus: 401,
      latencyMs: 120,
    })

    // Subsequent publish WITH fresh signals cleanly replaces preserved data
    await publishCockpit({
      repoRoot,
      siteRoot: fakeSite,
      healthSignal: {
        probedAt: '2026-12-11T00:18:00.000Z',
        vantage: 'local-cn',
        summary: { total: 20, healthy: 20, degraded: 0, down: 0, watchlistTotal: 2, watchlistReachable: 2 },
        connectors: [{ id: 'notion', status: 'healthy', httpStatus: 401, latencyMs: 85 }],
      },
      upstreamSignal: {
        probedAt: '2026-12-11T00:18:00.000Z',
        upstream: {
          dsh: { distTags: { latest: '0.2.3', next: '0.2.3' } },
          mcpClient: { distTags: { latest: '2.6.0' } },
        },
        alerts: ['check'],
      },
    })
    const refreshed = JSON.parse(await readFile(republished.statusPath, 'utf8'))
    expect(refreshed.upstream.dshLatest).toBe('0.2.3')
    expect(refreshed.upstream.alerts).toEqual(['check'])
    expect(refreshed.catalog.vantage).toBe('local-cn')
    expect(refreshed.catalog.connectors.find((c: { id: string }) => c.id === 'notion')?.health.latencyMs).toBe(85)
    expect(refreshed.catalog.connectors.find((c: { id: string }) => c.id === 'tencent-meeting')?.health).toBeNull()
  })
})

describe('autonomy release helpers', () => {
  it('computes canary and bumped semver versions', () => {
    expect(computeCanaryVersion('0.3.5', 42)).toBe('0.3.5-canary.42')
    expect(computeCanaryVersion('0.3.5-rc.1', 7)).toBe('0.3.5-canary.7')
    expect(bumpSemver('0.3.4', 'patch')).toBe('0.3.5')
    expect(bumpSemver('0.3.4', 'minor')).toBe('0.4.0')
    expect(bumpSemver('0.3.4', '1.0.0')).toBe('1.0.0')
  })

  it('fetches registry metadata, verifies tarball hash, records release, and checks live URL SHA-256', async () => {
    const tarballBytes = Buffer.from('fake-tgz-contents')
    const expectedSha1 = createHash('sha1').update(tarballBytes).digest('hex')
    const expectedSha256 = createHash('sha256').update(tarballBytes).digest('hex')

    const meta = await fetchRegistryReleaseMeta('dsh-connector-hub', '0.3.5', {
      maxAttempts: 2,
      delayMs: 1,
      fetchImpl: async (url: string) => {
        if (url.endsWith('.tgz')) return new Response(tarballBytes, { status: 200 })
        return new Response(JSON.stringify({
          time: { '0.3.5': '2026-12-09T08:00:00.000Z' },
          versions: {
            '0.3.5': {
              dist: {
                tarball: 'https://registry.npmjs.org/dsh-connector-hub/-/dsh-connector-hub-0.3.5.tgz',
                shasum: expectedSha1,
                integrity: 'sha512-test',
              },
            },
          },
        }), { status: 200 })
      },
    })
    expect(meta.publishTimestamp).toBe(Math.floor(Date.parse('2026-12-09T08:00:00.000Z') / 1000))
    expect(meta.sha256).toBe(expectedSha256)

    const dir = await makeTempDir('autonomy-releases-')
    const releasesPath = resolve(dir, 'releases.json')
    await writeFile(releasesPath, JSON.stringify({ 'dsh-connector-hub': {} }), 'utf8')
    await recordMarketRelease(releasesPath, {
      packageName: 'dsh-connector-hub',
      version: '0.3.5',
      publishTimestamp: meta.publishTimestamp,
      enginesDsh: '>=0.2.1-rc.5 <0.3.0',
    })
    const recorded = JSON.parse(await readFile(releasesPath, 'utf8'))
    expect(recorded['dsh-connector-hub']['0.3.5'].publishTimestamp).toBe(meta.publishTimestamp)

    let calls = 0
    const live = await verifyLiveUrlSha256('https://looori.github.io/dsh-connector-hub/catalog/v3/index.json', tarballBytes, {
      maxAttempts: 3,
      delayMs: 1,
      fetchImpl: async () => {
        calls++
        return calls === 1 ? new Response('stale', { status: 200 }) : new Response(tarballBytes, { status: 200 })
      },
    })
    expect(live.ok).toBe(true)
    expect(live.attempts).toBe(2)
  })

  it('waits for un-busted CDN install packument and retries transient ETARGET npm installs', async () => {
    const seenUrls: string[] = []
    const seenAccepts: string[] = []
    let packumentCalls = 0

    const ready = await waitForInstallPackument('dsh-connector-hub', '0.4.0-canary.9', {
      maxAttempts: 4,
      delayMs: 1,
      fetchImpl: async (url: string, init?: RequestInit) => {
        packumentCalls++
        seenUrls.push(url)
        const headers = new Headers(init?.headers)
        seenAccepts.push(headers.get('accept') ?? '')
        if (packumentCalls < 3) {
          // Simulate stale CDN corgi packument without the newly published canary
          return new Response(JSON.stringify({
            versions: { '0.3.4': { dist: { tarball: 'https://registry.npmjs.org/dsh-connector-hub/-/dsh-connector-hub-0.3.4.tgz' } } },
          }), { status: 200 })
        }
        return new Response(JSON.stringify({
          versions: {
            '0.4.0-canary.9': { dist: { tarball: 'https://registry.npmjs.org/dsh-connector-hub/-/dsh-connector-hub-0.4.0-canary.9.tgz' } },
          },
        }), { status: 200 })
      },
    })

    expect(ready).toEqual({ ok: true, packageName: 'dsh-connector-hub', version: '0.4.0-canary.9', attempts: 3 })
    expect(seenUrls.every(url => url === 'https://registry.npmjs.org/dsh-connector-hub')).toBe(true)
    expect(seenAccepts.every(accept => accept.includes('application/vnd.npm.install-v1+json'))).toBe(true)

    // Rejects prototype keys and non-http(s) registries
    await expect(waitForInstallPackument('dsh-connector-hub', 'constructor', {
      maxAttempts: 1,
      delayMs: 1,
      fetchImpl: async () => new Response(JSON.stringify({ versions: {} }), { status: 200 }),
    })).rejects.toThrow(/Timed out/)
    await expect(waitForInstallPackument('dsh-connector-hub', '0.4.0', {
      registry: 'file:///tmp/evil',
      maxAttempts: 1,
      delayMs: 1,
    })).rejects.toThrow(/Unsupported registry protocol/)

    expect(isTransientNpmInstallError('npm error code ETARGET\nnpm error notarget No matching version found')).toBe(true)
    expect(isTransientNpmInstallError('npm error code EINTEGRITY')).toBe(false)
    // EINTEGRITY must explicitly veto retry even if another transient token appears in output
    expect(isTransientNpmInstallError('npm error code EINTEGRITY\nfetch failed on optional dep')).toBe(false)

    // Strict package name validation blocks path traversal and CLI flag smuggling
    for (const bad of ['..', '.', '@foo/..', '--global', '-f', 'foo/../../bar', 'UPPER']) {
      expect(() => assertSafePackageName(bad)).toThrow(/Invalid package name/)
      expect(() => encodePackageName(bad)).toThrow(/Invalid package name/)
    }
    expect(assertSafePackageName('dsh-connector-hub')).toBe('dsh-connector-hub')
    expect(assertSafePackageName('@deepseek-ai/dsh-home-paths')).toBe('@deepseek-ai/dsh-home-paths')

    // Registry and tarball URL hardening blocks non-loopback HTTP, credentials, query/hash, and protocol downgrade
    expect(normalizeRegistryUrl('https://registry.npmjs.org/')).toBe('https://registry.npmjs.org')
    expect(normalizeRegistryUrl('http://127.0.0.1:4873/')).toBe('http://127.0.0.1:4873')
    expect(() => normalizeRegistryUrl('http://registry.npmjs.org')).toThrow(/non-loopback HTTP/)
    expect(() => normalizeRegistryUrl('https://user:pass@registry.npmjs.org')).toThrow(/credentials/)
    expect(() => normalizeRegistryUrl('https://registry.npmjs.org?x=1')).toThrow(/query/)
    expect(() => assertSafeTarballUrl('http://169.254.169.254/latest', 'https://registry.npmjs.org')).toThrow(/downgraded/)
    expect(() => assertSafeTarballUrl('http://127.0.0.1:4873/a.tgz', 'https://registry.npmjs.org')).toThrow(/downgraded/)
    expect(assertSafeTarballUrl('http://127.0.0.1:4873/a.tgz', 'http://127.0.0.1:4873')).toBe('http://127.0.0.1:4873/a.tgz')

    // Clean npm env strips CI secrets and all case-variant npm_config_* vars
    const sanitized = buildCleanNpmEnv(
      {
        PATH: '/usr/bin',
        GH_TOKEN: 'secret-gh',
        GITHUB_TOKEN: 'secret-github',
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'secret-oidc',
        ACTIONS_ID_TOKEN_REQUEST_URL: 'https://oidc.example',
        NPM_TOKEN: 'secret-npm',
        NODE_AUTH_TOKEN: 'secret-node',
        AUTONOMY_APP_PRIVATE_KEY: 'secret-pem',
        npm_config_registry: 'https://evil.example',
        NPM_CONFIG_OFFLINE: 'true',
        Npm_Config__authToken: 'secret-auth',
      },
      { cacheDir: '/tmp/c', userConfig: '/tmp/u', globalConfig: '/tmp/g' },
    )
    expect(sanitized.PATH).toBe('/usr/bin')
    expect(sanitized.npm_config_cache).toBe('/tmp/c')
    expect(sanitized.GH_TOKEN).toBeUndefined()
    expect(sanitized.GITHUB_TOKEN).toBeUndefined()
    expect(sanitized.ACTIONS_ID_TOKEN_REQUEST_TOKEN).toBeUndefined()
    expect(sanitized.ACTIONS_ID_TOKEN_REQUEST_URL).toBeUndefined()
    expect(sanitized.NPM_TOKEN).toBeUndefined()
    expect(sanitized.NODE_AUTH_TOKEN).toBeUndefined()
    expect(sanitized.AUTONOMY_APP_PRIVATE_KEY).toBeUndefined()
    expect(sanitized.npm_config_registry).toBeUndefined()
    expect(sanitized.NPM_CONFIG_OFFLINE).toBeUndefined()
    expect(sanitized.Npm_Config__authToken).toBeUndefined()

    // Retries transient ETARGET and wipes stale cache/project dirs between attempts
    const root = await makeTempDir('autonomy-retry-')
    const cacheDir = resolve(root, 'cache')
    const projectDir = resolve(root, 'project')
    await mkdir(cacheDir, { recursive: true })
    await mkdir(projectDir, { recursive: true })
    await writeFile(resolve(cacheDir, 'stale.txt'), 'old', 'utf8')
    await writeFile(resolve(projectDir, 'partial.txt'), 'old', 'utf8')

    let installCalls = 0
    let staleExistedOnSecondAttempt = true
    const installed = await runNpmInstallWithRetry(['install', 'dsh-connector-hub@0.4.0'], {
      env: {},
      cacheDir,
      projectDir,
      resetProjectDir: true,
      maxAttempts: 3,
      delayMs: 1,
      sleepFn: async () => {},
      execNpm: async () => {
        installCalls++
        if (installCalls === 1) {
          return { status: 1, stdout: '', stderr: 'npm error code ETARGET\nNo matching version found', error: null }
        }
        staleExistedOnSecondAttempt = await readFile(resolve(cacheDir, 'stale.txt'), 'utf8').then(() => true, () => false)
        return { status: 0, stdout: 'added 1 package', stderr: '', error: null }
      },
    })
    expect(installed).toEqual({ ok: true, attempts: 2 })
    expect(staleExistedOnSecondAttempt).toBe(false)

    // Fails immediately without retrying on non-transient errors (e.g. EINTEGRITY)
    let permanentCalls = 0
    await expect(runNpmInstallWithRetry(['install', 'dsh-connector-hub@0.4.0'], {
      env: {},
      cacheDir,
      projectDir,
      resetProjectDir: true,
      maxAttempts: 4,
      delayMs: 1,
      sleepFn: async () => {},
      execNpm: async () => {
        permanentCalls++
        return { status: 1, stdout: '', stderr: 'npm error code EINTEGRITY sha512 mismatch', error: null }
      },
    })).rejects.toThrow(/EINTEGRITY/)
    expect(permanentCalls).toBe(1)
  })

  it('keeps blocking GitHub Actions E2E/release jobs on ubuntu-latest with Playwright deps (LES-013)', async () => {
    for (const file of ['.github/workflows/ci.yml', '.github/workflows/release.yml', '.github/workflows/autonomy-sentinel.yml']) {
      const workflow = await readFile(resolve(repoRoot, file), 'utf8')
      expect(workflow).not.toMatch(/runs-on:\s*macos-latest\b/)
      expect(workflow).toContain('runs-on: ubuntu-latest')
      expect(workflow).toContain('playwright install --with-deps chromium')
    }
  })

  it('covers Cloudflare 300s corgi TTL, verifies bit-identical npm resume, and keeps rollback incident path non-fatal (LES-014)', async () => {
    const unpublished = await checkPublishedTarballMatch({
      packageName: 'dsh-connector-hub',
      version: '0.6.0',
      localShasum: 'abc123',
      localIntegrity: 'sha512-xyz',
      fetchImpl: async () => new Response(JSON.stringify({ versions: {}, 'dist-tags': { latest: '0.5.1' } }), { status: 200 }),
    })
    expect(unpublished).toEqual({ alreadyPublished: false })

    const matched = await checkPublishedTarballMatch({
      packageName: 'dsh-connector-hub',
      version: '0.6.0',
      localShasum: 'abc123',
      localIntegrity: 'sha512-xyz',
      fetchImpl: async () => new Response(JSON.stringify({
        'dist-tags': { latest: '0.6.0' },
        versions: { '0.6.0': { dist: { shasum: 'abc123', integrity: 'sha512-xyz' } } },
      }), { status: 200 }),
    })
    expect(matched).toMatchObject({ alreadyPublished: true, version: '0.6.0', shasum: 'abc123' })

    await expect(checkPublishedTarballMatch({
      packageName: 'dsh-connector-hub',
      version: '0.6.0',
      localShasum: 'abc123',
      localIntegrity: 'sha512-xyz',
      fetchImpl: async () => new Response(JSON.stringify({
        'dist-tags': { latest: '0.6.0' },
        versions: { '0.6.0': { dist: { shasum: 'tampered', integrity: 'sha512-xyz' } } },
      }), { status: 200 }),
    })).rejects.toThrow(/different checksum/)

    const verifyScript = await readFile(resolve(repoRoot, 'scripts/autonomy/verify-npm-install.mjs'), 'utf8')
    expect(verifyScript).toMatch(/maxAttempts\s*=\s*18/)
    expect(verifyScript).toMatch(/delayMs\s*=\s*20_000/)

    const releaseWorkflow = await readFile(resolve(repoRoot, '.github/workflows/release.yml'), 'utf8')
    expect(releaseWorkflow).toContain('check-published')
    expect(releaseWorkflow).toContain('ROLLBACK_TAG_RC=$?')

    const ciWorkflow = await readFile(resolve(repoRoot, '.github/workflows/ci.yml'), 'utf8')
    expect(ciWorkflow).toContain('runs-on: windows-latest')
    expect(ciWorkflow).toContain('vitest run --exclude "test/e2e/**"')
  })
})
