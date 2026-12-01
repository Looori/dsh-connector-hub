import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { chromium, type Browser } from 'playwright'
import { expect, it } from 'vitest'
import { run, startDshWeb, waitFor, type DshWebProcess } from './dsh-process'
import {
  BEARER_CONNECTOR_ID,
  CONNECTOR_ID,
  TENCENT_MAPS_CONNECTOR_ID,
  KUAIDI100_CONNECTOR_ID,
  CNKI_LAW_CONNECTOR_ID,
  IFIND_CONNECTOR_ID,
  DNB_CONNECTOR_ID,
  TRIPBIZ_CONNECTOR_ID,
  TENCENT_WEIYUN_CONNECTOR_ID,
  YOUZAN_CONNECTOR_ID,
  TENCENT_MEETING_CONNECTOR_ID,
  WECOM_CONNECTOR_ID,
  TEST_API_KEY,
  startFixtureServer,
} from './fixture-server'

const root = fileURLToPath(new URL('../..', import.meta.url))
const packageDir = resolve(root, 'packages/connector-hub')
const dshBin = process.env.DSH_BIN ?? resolve(packageDir, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
const keyringRegister = resolve(root, 'test/e2e/keyring-register.mjs')
const chromePath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const toolName = `mcp__${CONNECTOR_ID}__echo`

it('runs the API Key lifecycle through real DSH routes and the browser UI', { timeout: 180_000 }, async () => {
  const temporary = await mkdtemp(resolve(root, '.connector-hub-e2e-'))
  const home = resolve(temporary, 'home')
  const journal = resolve(temporary, 'keychain-journal.txt')
  await mkdir(home, { recursive: true })

  let fixture: Awaited<ReturnType<typeof startFixtureServer>> | undefined
  let web: DshWebProcess | undefined
  let browser: Browser | undefined
  try {
    fixture = await startFixtureServer()
    await run(process.execPath, ['build.mjs'], {
      cwd: packageDir,
      env: { ...process.env, NO_COLOR: '1' },
      timeout: 30_000,
    })
    await run(process.execPath, [dshBin, 'plugin', '--profile', 'web', 'add', packageDir], {
      cwd: root,
      env: {
        ...process.env,
        DSH_HOME: home,
        NO_COLOR: '1',
        CI: '1',
        npm_config_registry: 'https://registry.npmmirror.com',
      },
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
    web = startDshWeb(process.execPath, [dshBin, '--profile', 'web', '--patch', patch, '--port', '0', '--no-open'], {
      cwd: root,
      env: {
        ...process.env,
        DSH_HOME: home,
        NO_COLOR: '1',
        NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import=${pathToFileURL(keyringRegister).href}`.trim(),
        DSH_CONNECTOR_HUB_E2E_KEYCHAIN_JOURNAL: journal,
      },
    })

    const tokenUrl = await waitFor(() => {
      const match = web?.logs().match(/http:\/\/(?:127\.0\.0\.1|localhost):\d+\/\?token=[^\s]+/)
      if (web?.child.exitCode !== null && web?.child.exitCode !== undefined) {
        throw new Error(`DSH web exited early\n${web.safeLogs()}`)
      }
      return match?.[0]
    }, 'authenticated DSH web URL')
    const origin = new URL(tokenUrl).origin
    const login = await fetch(tokenUrl, { redirect: 'manual' })
    const cookie = login.headers.get('set-cookie')?.split(';', 1)[0]
    expect(login.status).toBe(303)
    expect(cookie).toBeTruthy()

    const request = async (path: string, method: 'GET' | 'POST' = 'GET', body?: Record<string, unknown>) => {
      const response = await fetch(`${origin}${path}`, {
        method,
        headers: { cookie: cookie ?? '', ...(body ? { 'content-type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      })
      return { status: response.status, body: await response.json() as any }
    }

    expect((await fetch(`${origin}/api/connector-hub/catalog`)).status).toBe(401)
    const catalog = await request('/api/connector-hub/catalog')
    expect(catalog.status).toBe(200)
    expect(catalog.body).toMatchObject({ source: 'network', stale: false })
    expect(catalog.body.catalog.connectors).toHaveLength(12)
    expect(catalog.body.catalog.connectors[0].id).toBe(CONNECTOR_ID)

    const rejected = await request('/api/connector-hub/api-key-connect', 'POST', { id: CONNECTOR_ID, key: 'wrong-key' })
    expect(rejected.status).toBe(400)
    expect((await request('/api/connector-hub/connectors')).body).toEqual([])
    expect(await readIfPresent(journal)).not.toContain('set ')

    const added = await request('/api/connector-hub/api-key-connect', 'POST', { id: CONNECTOR_ID, key: TEST_API_KEY })
    expect(added.status).toBe(200)
    expect(added.body).toMatchObject({ id: CONNECTOR_ID, status: 'connected', enabled: true })
    expect(added.body.tools).toContain(toolName)

    const configPath = resolve(home, 'connector-hub/connectors.json')
    const storedConfig = await readFile(configPath, 'utf8')
    expect(storedConfig).toContain(CONNECTOR_ID)
    expect(storedConfig).not.toContain(TEST_API_KEY)
    expect(await readFile(journal, 'utf8')).toContain(`set dsh-connector-hub ${CONNECTOR_ID}`)

    fixture.catalog.connectors[0].remote.url = `${fixture.origin}/v2/mcp`
    fixture.catalog.revision = 'e2e.2'
    const updates = await request('/api/connector-hub/catalog-refresh', 'POST')
    expect(updates.body.updates).toEqual([{ id: CONNECTOR_ID, kind: 'changed', fields: ['remote.url'] }])

    const beforeReplace = fixture.requests.length
    const replaced = await request('/api/connector-hub/api-key-connect', 'POST', { id: CONNECTOR_ID, key: TEST_API_KEY })
    expect(replaced.status).toBe(200)
    expect(replaced.body).toMatchObject({
      catalogRevision: 'e2e.1', remote: { url: `${fixture.origin}/mcp` },
      catalogUpdate: { kind: 'changed', fields: ['remote.url'] },
    })
    expect(fixture.requests.length).toBeGreaterThan(beforeReplace)
    expect(fixture.requests.slice(beforeReplace).every(path => path === '/mcp')).toBe(true)

    const beforeApply = fixture.requests.length
    const applied = await request('/api/connector-hub/api-key-connect', 'POST', { id: CONNECTOR_ID, applyCatalogUpdate: true })
    expect(applied.status).toBe(200)
    expect(applied.body).toMatchObject({
      catalogRevision: 'e2e.2', remote: { url: `${fixture.origin}/v2/mcp` }, catalogUpdate: null,
    })
    expect(fixture.requests.length).toBeGreaterThan(beforeApply)
    expect(fixture.requests.slice(beforeApply).every(path => path === '/v2/mcp')).toBe(true)
    expect(JSON.parse(await readFile(configPath, 'utf8')).connectors[CONNECTOR_ID]).toMatchObject({
      catalogRevision: 'e2e.2', remote: { url: `${fixture.origin}/v2/mcp` },
    })

    const probed = await request('/api/connector-hub/probe', 'POST', { id: CONNECTOR_ID })
    expect(probed.status).toBe(200)
    expect(probed.body.lastProbe).toMatchObject({ ok: true })
    expect(probed.body.lastProbe.tools).toContain(toolName)

    const remounted = await request('/api/connector-hub/remount', 'POST', { id: CONNECTOR_ID })
    expect(remounted.status).toBe(200)
    expect(remounted.body.generation).toBeGreaterThan(added.body.generation)
    expect(remounted.body.tools).toEqual(added.body.tools)

    const disabled = await request('/api/connector-hub/set-enabled', 'POST', { id: CONNECTOR_ID, enabled: false })
    expect(disabled.body).toMatchObject({ enabled: false, status: 'disabled', tools: [] })
    const enabled = await request('/api/connector-hub/set-enabled', 'POST', { id: CONNECTOR_ID, enabled: true })
    expect(enabled.body).toMatchObject({ enabled: true, status: 'connected' })
    expect(enabled.body.tools).toContain(toolName)

    expect((await request('/api/connector-hub/remove', 'POST', { id: CONNECTOR_ID })).body).toEqual({ removed: true })
    expect((await request('/api/connector-hub/connectors')).body).toEqual([])
    expect(await readFile(configPath, 'utf8')).not.toContain(TEST_API_KEY)
    expect(await readFile(journal, 'utf8')).toContain(`delete true dsh-connector-hub ${CONNECTOR_ID}`)

    for (const id of [
      BEARER_CONNECTOR_ID,
      TENCENT_MAPS_CONNECTOR_ID,
      KUAIDI100_CONNECTOR_ID,
      CNKI_LAW_CONNECTOR_ID,
      IFIND_CONNECTOR_ID,
      DNB_CONNECTOR_ID,
      TRIPBIZ_CONNECTOR_ID,
      TENCENT_WEIYUN_CONNECTOR_ID,
      YOUZAN_CONNECTOR_ID,
      TENCENT_MEETING_CONNECTOR_ID,
      WECOM_CONNECTOR_ID,
    ]) {
      const wrongKey = `wrong-${id}-key`
      const variantRejected = await request('/api/connector-hub/api-key-connect', 'POST', { id, key: wrongKey })
      expect(variantRejected.status).toBe(400)
      expect(JSON.stringify(variantRejected.body)).not.toContain(wrongKey)
      expect((await request('/api/connector-hub/connectors')).body).toEqual([])
      expect(await readIfPresent(journal)).not.toContain(`set dsh-connector-hub ${id}`)

      const before = fixture.requestDetails.length
      const variantAdded = await request('/api/connector-hub/api-key-connect', 'POST', { id, key: TEST_API_KEY })
      expect(variantAdded.status).toBe(200)
      expect(variantAdded.body).toMatchObject({ id, status: 'connected', enabled: true })
      expect(variantAdded.body.tools).toContain(`mcp__${id}__echo`)
      expect(JSON.stringify(variantAdded.body)).not.toContain(TEST_API_KEY)

      const variantProbe = await request('/api/connector-hub/probe', 'POST', { id })
      expect(variantProbe.status).toBe(200)
      expect(variantProbe.body.lastProbe).toMatchObject({ ok: true })
      expect((await request('/api/connector-hub/set-enabled', 'POST', { id, enabled: false })).body)
        .toMatchObject({ enabled: false, status: 'disabled', tools: [] })
      expect((await request('/api/connector-hub/set-enabled', 'POST', { id, enabled: true })).body)
        .toMatchObject({ enabled: true, status: 'connected' })

      const variantRequests = fixture.requestDetails.slice(before)
      expect(variantRequests.length).toBeGreaterThan(2)
      if (id === BEARER_CONNECTOR_ID) {
        expect(variantRequests.every(item => item.authorization === `Bearer ${TEST_API_KEY}`)).toBe(true)
      } else if (id === TENCENT_MAPS_CONNECTOR_ID) {
        expect(variantRequests.every(item => item.format === '0' && item.key === TEST_API_KEY)).toBe(true)
      } else if (id === KUAIDI100_CONNECTOR_ID) {
        expect(variantRequests.every(item => item.key === TEST_API_KEY && item.format === null && item.apikey === null)).toBe(true)
      } else if (id === CNKI_LAW_CONNECTOR_ID) {
        expect(variantRequests.every(item => item.mcpKey === TEST_API_KEY && item.authorization === undefined)).toBe(true)
      } else if (id === IFIND_CONNECTOR_ID) {
        expect(variantRequests.every(item => item.authorization === TEST_API_KEY && item.mcpKey === undefined)).toBe(true)
      } else if (id === DNB_CONNECTOR_ID) {
        expect(variantRequests.every(item => item.authorization === `Bearer ${TEST_API_KEY}` && item.mcpKey === undefined)).toBe(true)
      } else if (id === TRIPBIZ_CONNECTOR_ID) {
        expect(variantRequests.every(item => item.authorization === `Bearer ${TEST_API_KEY}` && item.mcpKey === undefined)).toBe(true)
      } else if (id === TENCENT_WEIYUN_CONNECTOR_ID) {
        expect(variantRequests.every(item => item.wyHeader === `mcp_token=${TEST_API_KEY}` && item.authorization === undefined)).toBe(true)
      } else if (id === YOUZAN_CONNECTOR_ID) {
        expect(variantRequests.every(item => item.authorization === `Bearer ${TEST_API_KEY}`)).toBe(true)
      } else if (id === TENCENT_MEETING_CONNECTOR_ID) {
        expect(variantRequests.every(item => item.meetingToken === TEST_API_KEY && item.skillVersion === 'v1.1.0')).toBe(true)
      } else {
        expect(variantRequests.every(item => item.apikey === TEST_API_KEY)).toBe(true)
      }

      expect((await request('/api/connector-hub/remove', 'POST', { id })).body).toEqual({ removed: true })
      expect(await readFile(journal, 'utf8')).toContain(`delete true dsh-connector-hub ${id}`)
    }
    expect((await request('/api/connector-hub/connectors')).body).toEqual([])
    expect(await readFile(configPath, 'utf8')).not.toContain(TEST_API_KEY)
    expect(web.logs()).not.toContain(TEST_API_KEY)
    expect(web.logs()).not.toContain(`wrong-${KUAIDI100_CONNECTOR_ID}-key`)
    expect(web.logs()).not.toContain(`wrong-${CNKI_LAW_CONNECTOR_ID}-key`)
    expect(web.logs()).not.toContain(`wrong-${IFIND_CONNECTOR_ID}-key`)
    expect(web.logs()).not.toContain(`wrong-${DNB_CONNECTOR_ID}-key`)
    expect(web.logs()).not.toContain(`wrong-${TRIPBIZ_CONNECTOR_ID}-key`)
    expect(web.logs()).not.toContain(`wrong-${TENCENT_WEIYUN_CONNECTOR_ID}-key`)
    expect(web.logs()).not.toContain(`wrong-${YOUZAN_CONNECTOR_ID}-key`)

    browser = await chromium.launch({
      headless: true,
      ...(existsSync(chromePath) ? { executablePath: chromePath } : {}),
    })
    const context = await browser.newContext({ locale: 'en-US' })
    const page = await context.newPage()
    const pageErrors: string[] = []
    page.on('pageerror', error => pageErrors.push(error.message))
    let connectRequests = 0
    page.on('request', request => {
      if (request.url().includes('/api/connector-hub/api-key-connect')) connectRequests++
    })

    await page.goto(tokenUrl)
    await page.getByRole('button', { name: 'Continue', exact: true }).click()
    await page.getByRole('dialog', { name: 'Preview Notice' }).waitFor({ state: 'hidden' })
    await page.getByText('Plugins', { exact: true }).first().click()
    await page.getByRole('tab', { name: 'Connectors', exact: true }).click()
    await page.getByRole('tab', { name: 'Discover', exact: true }).waitFor()
    await page.getByTestId(`connector-card-${CONNECTOR_ID}`).waitFor()

    await page.getByTestId(`connector-card-${CONNECTOR_ID}`).getByRole('button', { name: 'Add', exact: true }).click()
    await page.getByRole('dialog', { name: 'Add connector' }).waitFor()
    await page.getByRole('button', { name: 'Cancel', exact: true }).click()
    await page.getByRole('dialog').waitFor({ state: 'hidden' })
    expect(connectRequests).toBe(0)
    expect((await request('/api/connector-hub/connectors')).body).toEqual([])

    await page.getByTestId(`connector-card-${CONNECTOR_ID}`).getByRole('button', { name: 'Add', exact: true }).click()
    await page.getByLabel('Test Key', { exact: true }).fill(TEST_API_KEY)
    const addResponse = page.waitForResponse(response =>
      response.url().includes('/api/connector-hub/api-key-connect') && response.request().method() === 'POST')
    await page.getByRole('button', { name: 'Save and connect', exact: true }).click()
    expect((await addResponse).status()).toBe(200)
    await page.getByRole('dialog').waitFor({ state: 'hidden' })
    await page.getByRole('tab', { name: 'Yours', exact: true }).click()
    const row = page.getByTestId(`mine-row-${CONNECTOR_ID}`)
    await row.waitFor()
    await row.getByText('Connected', { exact: true }).waitFor()

    const disclosure = row.getByRole('button', { name: /^Mock API Key/ })
    const iconBox = (await row.locator('img').boundingBox())!
    const rowBox = (await disclosure.boundingBox())!
    const titleBox = (await row.getByText('Mock API Key', { exact: true }).boundingBox())!
    expect(iconBox.x).toBeGreaterThanOrEqual(rowBox.x)
    expect(iconBox.y).toBeGreaterThanOrEqual(rowBox.y)
    expect(iconBox.y + iconBox.height).toBeLessThanOrEqual(rowBox.y + rowBox.height)
    expect(iconBox.x + iconBox.width).toBeLessThan(titleBox.x)

    await disclosure.press('Enter')
    const tool = row.getByText(toolName, { exact: true })
    await tool.waitFor()
    await disclosure.press('Enter')
    await tool.waitFor({ state: 'hidden' })

    const probeResponse = page.waitForResponse(response =>
      response.url().includes('/api/connector-hub/probe') && response.request().method() === 'POST')
    await page.getByRole('button', { name: 'Actions: Mock API Key', exact: true }).click()
    await page.getByRole('menuitem', { name: 'Probe', exact: true }).click()
    expect((await probeResponse).status()).toBe(200)
    await page.getByText('Probe succeeded.', { exact: true }).waitFor()

    const disableResponse = page.waitForResponse(response => response.url().includes('/api/connector-hub/set-enabled'))
    await page.getByRole('switch', { name: 'Mock API Key', exact: true }).click()
    expect((await disableResponse).status()).toBe(200)
    await page.getByText('Connector disabled. Its tools were removed from every session.', { exact: true }).waitFor()
    await row.getByText('Disabled', { exact: true }).waitFor()

    const enableResponse = page.waitForResponse(response => response.url().includes('/api/connector-hub/set-enabled'))
    await page.getByRole('switch', { name: 'Mock API Key', exact: true }).click()
    expect((await enableResponse).status()).toBe(200)
    await row.getByText('Connected', { exact: true }).waitFor()

    await page.getByRole('button', { name: 'Actions: Mock API Key', exact: true }).click()
    await page.getByRole('menuitem', { name: 'Remove', exact: true }).click()
    await page.getByRole('dialog', { name: 'Remove connector · Mock API Key' }).waitFor()
    const removeResponse = page.waitForResponse(response => response.url().includes('/api/connector-hub/remove'))
    await page.getByRole('button', { name: 'Remove connector', exact: true }).click()
    expect((await removeResponse).status()).toBe(200)
    await page.getByText('No connectors added yet', { exact: true }).waitFor()
    expect((await request('/api/connector-hub/connectors')).body).toEqual([])

    const feedback = page.getByRole('link', { name: 'Feedback', exact: true })
    const backToTop = page.getByRole('link', { name: 'Back to top', exact: true })
    expect(await feedback.count()).toBe(0)
    expect(await backToTop.count()).toBe(0)

    await page.setViewportSize({ width: 900, height: 600 })
    const discoverTab = page.getByRole('tab', { name: 'Discover', exact: true })
    await discoverTab.click()
    const issuesUrl = 'https://github.com/Looori/dsh-connector-hub/issues'
    await context.route(issuesUrl, route => route.fulfill({ status: 200, body: 'Project issues' }))
    const [issuesPage] = await Promise.all([page.waitForEvent('popup'), feedback.click()])
    await issuesPage.waitForURL(issuesUrl)
    await issuesPage.close()

    expect((await discoverTab.boundingBox())?.y).toBeLessThan(0)
    await backToTop.press('Enter')
    await expect.poll(async () => (await discoverTab.boundingBox())?.y).toBeGreaterThan(0)
    expect(await discoverTab.getAttribute('aria-selected')).toBe('true')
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

async function readIfPresent(path: string): Promise<string> {
  try { return await readFile(path, 'utf8') } catch { return '' }
}
