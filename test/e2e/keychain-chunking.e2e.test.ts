import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { chromium, type Browser } from 'playwright'
import { expect, it } from 'vitest'
import { startOAuthFixtureServer, type OAuthFixtureServer } from '../oauth-fixture-server'
import { run, startDshWeb, waitFor, type DshWebProcess } from './dsh-process'

const root = fileURLToPath(new URL('../..', import.meta.url))
const packageDir = resolve(root, 'packages/connector-hub')
const dshBin = process.env.DSH_BIN ?? resolve(packageDir, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
const keyringRegister = resolve(root, 'test/e2e/keyring-register.mjs')
const chromePath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const WINDOWS_CRED_MAX_BYTES = 2_560

it('chunks >4 KiB OAuth credentials under a 2560-byte keyring cap across refresh, restart, and removal', { timeout: 180_000 }, async () => {
  const temporary = await mkdtemp(resolve(root, '.connector-hub-chunk-e2e-'))
  const home = resolve(temporary, 'home')
  const journal = resolve(temporary, 'keychain-journal.txt')
  const keychainStore = resolve(temporary, 'mock-keychain.json')
  await mkdir(home, { recursive: true })

  let fixture: OAuthFixtureServer | undefined
  let web: DshWebProcess | undefined
  let browser: Browser | undefined
  try {
    fixture = await startOAuthFixtureServer()
    fixture.includeAccount = true
    fixture.accountName = '跨平台工作区🚀'
    fixture.tokenPaddingLength = 1_800
    await run(process.execPath, [dshBin, 'plugin', '--profile', 'web', 'add', packageDir], {
      cwd: root,
      env: { ...process.env, DSH_HOME: home, NO_COLOR: '1', CI: '1' },
      timeout: 120_000,
    })

    const patch = resolve(temporary, 'e2e.patch.yml')
    await writeFile(patch, [
      '- id: connector-hub',
      '  config:',
      `    catalogUrl: ${fixture.catalogUrl}`,
      '- id: ui-settings-models',
      '  config:',
      '    credentialOnboarding: false',
      '',
    ].join('\n'), 'utf8')
    const env = {
      ...process.env,
      DSH_HOME: home,
      NO_COLOR: '1',
      NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import=${pathToFileURL(keyringRegister).href}`.trim(),
      DSH_CONNECTOR_HUB_E2E_KEYCHAIN_JOURNAL: journal,
      DSH_CONNECTOR_HUB_E2E_KEYCHAIN_STORE: keychainStore,
      DSH_CONNECTOR_HUB_E2E_KEYCHAIN_MAX_BYTES: String(WINDOWS_CRED_MAX_BYTES),
    }

    web = startDshWeb(process.execPath, [dshBin, '--profile', 'web', '--patch', patch, '--port', '0', '--no-open'], {
      cwd: root,
      env,
    })
    let tokenUrl = await authenticatedUrl(web)
    let cookie = await loginCookie(tokenUrl)
    let request = apiRequest(new URL(tokenUrl).origin, cookie)

    browser = await chromium.launch({
      headless: true,
      ...(existsSync(chromePath) ? { executablePath: chromePath } : {}),
    })
    const context = await browser.newContext({ locale: 'en-US' })
    const page = await context.newPage()
    const pageErrors: string[] = []
    page.on('pageerror', error => pageErrors.push(error.message))
    await page.goto(tokenUrl)
    await page.getByRole('button', { name: 'Continue', exact: true }).click()
    await page.getByRole('dialog', { name: 'Preview Notice' }).waitFor({ state: 'hidden' })
    await page.getByText('Plugins', { exact: true }).first().click()
    await page.getByRole('tab', { name: 'Connectors', exact: true }).click()
    await page.getByTestId('connector-card-notion').waitFor()
    await page.getByRole('button', { name: 'Add', exact: true }).click()
    await page.getByRole('button', { name: 'Authorize', exact: true }).click()
    await page.getByText('OAuth authorization succeeded. Its tools are now available in every session.', { exact: true }).waitFor()
    await page.getByRole('dialog').waitFor({ state: 'hidden' })

    // Every stored keyring entry must satisfy both UTF-16LE and UTF-8 2560-byte caps.
    const storeAfterAuth = JSON.parse(await readFile(keychainStore, 'utf8')) as Record<string, string>
    const authEntries = Object.entries(storeAfterAuth)
    expect(authEntries.length).toBeGreaterThan(3)
    const gen1ChunkKeys = authEntries.map(([k]) => k).filter(k => k.includes('.c.'))
    expect(gen1ChunkKeys.length).toBeGreaterThan(2)
    for (const [, value] of authEntries) {
      expect(value.length * 2).toBeLessThanOrEqual(WINDOWS_CRED_MAX_BYTES)
      expect(Buffer.byteLength(value, 'utf8')).toBeLessThanOrEqual(WINDOWS_CRED_MAX_BYTES)
    }
    const manifestRaw = storeAfterAuth['dsh-connector-hub\0notion']
    expect(JSON.parse(manifestRaw)).toMatchObject({ v: 1, chunked: true })
    expect(manifestRaw).not.toContain('access-1')
    expect(await readFile(resolve(home, 'connector-hub/connectors.json'), 'utf8')).not.toContain('access-1')

    // Rotate the large token on 401 and verify old chunks are cleaned up.
    fixture.rejectMcpOnce = true
    const refreshed = await request('/api/connector-hub/probe', 'POST', { id: 'notion' })
    expect(refreshed.status).toBe(200)
    expect(refreshed.body.lastProbe).toMatchObject({ ok: true })
    expect(fixture.refreshRequests).toHaveLength(1)
    const storeAfterRefresh = JSON.parse(await readFile(keychainStore, 'utf8')) as Record<string, string>
    for (const staleKey of gen1ChunkKeys) expect(Object.hasOwn(storeAfterRefresh, staleKey)).toBe(false)
    for (const [, value] of Object.entries(storeAfterRefresh)) {
      expect(value.length * 2).toBeLessThanOrEqual(WINDOWS_CRED_MAX_BYTES)
      expect(Buffer.byteLength(value, 'utf8')).toBeLessThanOrEqual(WINDOWS_CRED_MAX_BYTES)
    }

    // Restart DSH Host and confirm the chunked secret restores cleanly.
    await browser.close()
    browser = undefined
    await web.stop()
    web = startDshWeb(process.execPath, [dshBin, '--profile', 'web', '--patch', patch, '--port', '0', '--no-open'], {
      cwd: root,
      env,
    })
    tokenUrl = await authenticatedUrl(web)
    cookie = await loginCookie(tokenUrl)
    request = apiRequest(new URL(tokenUrl).origin, cookie)
    const restarted = await waitFor(async () => {
      const response = await request('/api/connector-hub/connectors')
      return response.body[0]?.status === 'connected' ? response.body[0] : undefined
    }, 'chunked OAuth connector reconnected after restart', 30_000)
    expect(restarted).toMatchObject({ id: 'notion', status: 'connected', account: '跨平台工作区🚀' })
    expect(restarted.tools).toContain('mcp__notion__echo')

    // Removing the connector deletes the manifest and every chunk entry.
    const removed = await request('/api/connector-hub/remove', 'POST', { id: 'notion' })
    expect(removed.body).toEqual({ removed: true })
    expect(JSON.parse(await readFile(keychainStore, 'utf8'))).toEqual({})
    expect(await readFile(journal, 'utf8')).not.toContain('access-1')
    expect(await readFile(journal, 'utf8')).not.toContain('access-2')
    expect(pageErrors).toEqual([])
  } catch (error) {
    if (web) console.error(web.safeLogs())
    throw error
  } finally {
    await browser?.close()
    await web?.stop()
    await fixture?.close()
    await rm(temporary, { recursive: true, force: true })
  }
})

async function authenticatedUrl(web: DshWebProcess): Promise<string> {
  return waitFor(() => {
    const match = web.logs().match(/http:\/\/(?:127\.0\.0\.1|localhost):\d+\/\?token=[^\s]+/)
    if (web.child.exitCode !== null && web.child.exitCode !== undefined) {
      throw new Error(`DSH web exited early\n${web.safeLogs()}`)
    }
    return match?.[0]
  }, 'authenticated DSH web URL')
}

async function loginCookie(tokenUrl: string): Promise<string> {
  const login = await fetch(tokenUrl, { redirect: 'manual' })
  const cookie = login.headers.get('set-cookie')?.split(';', 1)[0]
  expect(login.status).toBe(303)
  expect(cookie).toBeTruthy()
  return cookie ?? ''
}

function apiRequest(origin: string, cookie: string) {
  return async (path: string, method: 'GET' | 'POST' = 'GET', body?: Record<string, unknown>) => {
    const response = await fetch(`${origin}${path}`, {
      method,
      headers: { cookie, ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    })
    return { status: response.status, body: await response.json() as any }
  }
}
