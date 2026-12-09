import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { buildCockpit, publishCockpit } from '../scripts/autonomy/cockpit-build.mjs'
import { classifyRiskTier, runConstitutionCheck } from '../scripts/autonomy/constitution-check.mjs'
import { probeCatalog, sanitizeUrl } from '../scripts/autonomy/probe-catalog.mjs'
import { probeUpstream, satisfiesUpperMinor } from '../scripts/autonomy/probe-upstream.mjs'
import {
  bumpSemver,
  computeCanaryVersion,
  fetchRegistryReleaseMeta,
  recordMarketRelease,
  verifyLiveUrlSha256,
} from '../scripts/autonomy/release-helpers.mjs'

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

    const report = await probeUpstream({
      repoRoot,
      fetchImpl: async (url: string) => {
        if (url.includes('dsh')) {
          return new Response(JSON.stringify({ 'dist-tags': { latest: '0.2.5', next: '0.3.0-rc.1' } }), { status: 200 })
        }
        return new Response(JSON.stringify({ 'dist-tags': { latest: '2.2.0' } }), { status: 200 })
      },
    })
    expect(report.upstream.dsh.distTags.latest).toBe('0.2.5')
    expect(report.alerts.length).toBe(1)
    expect(report.alerts[0]).toContain('0.3.0-rc.1')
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
    expect(built.html).toContain('dsh-connector-hub')
    expect(built.html).toContain('ADR-005')

    const published = await publishCockpit({ repoRoot, siteRoot: fakeSite })
    expect(await readFile(published.htmlPath, 'utf8')).toContain('<!doctype html>')
    expect(JSON.parse(await readFile(published.statusPath, 'utf8')).catalog.count).toBe(built.status.catalog.count)
    expect(await readFile(resolve(fakeSite, 'dsh-connector-hub/catalog/v1/index.json'), 'utf8')).toBe('keep-v1\n')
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
})
