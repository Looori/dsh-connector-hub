import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser } from 'playwright'
import { expect, it } from 'vitest'
import { ConnectorStore } from '../../packages/connector-hub/src/host/store'
import { run, startDshWeb, waitFor, type DshWebProcess } from './dsh-process'
import { CONNECTOR_ID, startFixtureServer } from './fixture-server'

const root = fileURLToPath(new URL('../..', import.meta.url))
const packageDir = resolve(root, 'packages/connector-hub')
const dshExecutable = process.env.DSH_EXECUTABLE
const dshBin = process.env.DSH_BIN ?? resolve(packageDir, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
const chromePath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'

it('moves the connector entry from plugin details and retains the selection across Host restarts',
  { timeout: 150_000 }, async () => {
    const temporary = await mkdtemp(resolve(tmpdir(), 'connector-entry-e2e-'))
    const store = new ConnectorStore(temporary)
    const env = { ...process.env, DSH_HOME: temporary, NO_COLOR: '1', CI: '1',
      npm_config_registry: 'https://registry.npmmirror.com' }
    const command = dshExecutable ?? process.execPath
    const prefix = dshExecutable === undefined ? [dshBin] : []
    const patch = resolve(temporary, 'e2e.patch.yml')
    let fixture: Awaited<ReturnType<typeof startFixtureServer>> | undefined
    let web: DshWebProcess | undefined
    let browser: Browser | undefined
    const pageErrors: string[] = []

    async function startWeb(): Promise<string> {
      const process = startDshWeb(command, [...prefix, '--profile', 'web', '--patch', patch, '--port', '0', '--no-open'],
        { cwd: root, env })
      web = process
      return waitFor(() => {
        if (process.child.exitCode !== null) throw new Error(process.safeLogs())
        return process.logs().match(/http:\/\/(?:127\.0\.0\.1|localhost):\d+\/\?token=[^\s]+/)?.[0]
      }, 'authenticated DSH web URL')
    }

    async function openWeb(browser: Browser, url: string, acknowledgePreview = false) {
      const page = await browser.newPage({ locale: 'en-US' })
      page.on('pageerror', error => pageErrors.push(error.message))
      await page.goto(url)
      if (acknowledgePreview) {
        await page.getByRole('button', { name: 'Continue', exact: true }).click()
        await page.getByRole('dialog', { name: 'Preview Notice' }).waitFor({ state: 'hidden' })
      }
      const nav = page.getByRole('navigation', { name: 'Global panels' })
      const plugins = nav.getByRole('button', { name: 'Plugins', exact: true })
      const sidebar = nav.getByRole('button', { name: 'Connectors', exact: true })
      const tab = page.getByRole('tab', { name: 'Connectors', exact: true })
      const settings = page.getByRole('group', { name: 'Connector entry location', exact: true })
      const openSettings = async () => {
        await plugins.click()
        await page.getByRole('button', { name: 'View dsh-connector-hub', exact: true }).click()
      }
      return { page, plugins, sidebar, tab, settings, openSettings }
    }

    try {
      fixture = await startFixtureServer()
      const connector = fixture.catalog.connectors[0]
      await store.write({ schemaVersion: 1, connectors: {
        [CONNECTOR_ID]: {
          addedAt: '2026-12-01T00:00:00.000Z', catalogRevision: fixture.catalog.revision,
          remote: connector.remote, auth: connector.auth, enabled: false,
        },
      } })
      const existingConfig = await readFile(store.filePath, 'utf8')
      await writeFile(patch, [
        '- id: connector-hub', '  config:', `    catalogUrl: ${fixture.catalogUrl}`,
        '- id: ui-settings-models', '  config:', '    credentialOnboarding: false', '',
      ].join('\n'), 'utf8')

      await run(process.execPath, ['build.mjs'], { cwd: packageDir, env, timeout: 30_000 })
      await run(command, [...prefix, 'plugin', '--profile', 'web', 'add', packageDir], { cwd: root, env, timeout: 90_000 })
      const url = await startWeb()
      expect((await fetch(new URL('/api/connector-hub/entry-placement', url))).status).toBe(401)
      browser = await chromium.launch(existsSync(chromePath) ? { executablePath: chromePath } : {})
      const first = await openWeb(browser, url, true)
      await first.plugins.click()
      await first.tab.click()
      await first.page.getByTestId(`mine-row-${CONNECTOR_ID}`).waitFor()
      expect(await first.sidebar.count()).toBe(0)
      await first.page.getByRole('tab', { name: 'Installed', exact: true }).click()
      await first.openSettings()
      expect(await first.settings.getByRole('radio', { name: 'Plugins page' }).isChecked()).toBe(true)
      await first.settings.getByRole('radio', { name: 'Left sidebar' }).check()
      expect(await first.sidebar.count()).toBe(0)

      await first.page.route('**/api/connector-hub/set-entry-placement', route => route.fulfill({
        status: 500, json: { error: 'simulated write failure' },
      }), { times: 1 })
      await first.page.getByRole('button', { name: 'Save', exact: true }).click()
      await first.page.getByText('Could not save. Please try again.', { exact: true }).waitFor()
      expect(await first.sidebar.count()).toBe(0)
      expect(await store.readEntryPlacement()).toBe('plugins')

      await first.page.getByRole('button', { name: 'Save', exact: true }).click()
      await first.page.getByText('Saved', { exact: true }).waitFor()
      await first.sidebar.click()
      await first.page.getByRole('heading', { name: 'Connectors', exact: true }).waitFor()
      await first.page.getByTestId(`mine-row-${CONNECTOR_ID}`).waitFor()
      await first.page.getByRole('tab', { name: 'Discover', exact: true }).click()
      await first.page.getByTestId(`connector-card-${CONNECTOR_ID}`).waitFor()
      await first.plugins.click()
      await first.page.getByRole('button', { name: 'View dsh-connector-hub', exact: true }).waitFor()
      expect(await first.tab.count()).toBe(0)

      await first.page.close()
      await web?.stop()
      const second = await openWeb(browser, await startWeb())
      await second.sidebar.click()
      await second.page.getByTestId(`mine-row-${CONNECTOR_ID}`).waitFor()
      await second.openSettings()
      expect(await second.settings.getByRole('radio', { name: 'Left sidebar' }).isChecked()).toBe(true)
      await second.settings.getByRole('radio', { name: 'Plugins page' }).check()
      await second.page.getByRole('button', { name: 'Save', exact: true }).click()
      await second.sidebar.waitFor({ state: 'detached' })
      await second.page.getByText('Saved', { exact: true }).waitFor()

      await second.page.close()
      await web?.stop()
      const third = await openWeb(browser, await startWeb())
      await third.plugins.click()
      await third.tab.click()
      await third.page.getByTestId(`mine-row-${CONNECTOR_ID}`).waitFor()
      expect(await third.sidebar.count()).toBe(0)
      expect(await readFile(store.filePath, 'utf8')).toBe(existingConfig)
      expect(pageErrors).toEqual([])
    } finally {
      try { await browser?.close() } finally {
        await web?.stop()
        await fixture?.close()
        await rm(temporary, { recursive: true, force: true })
      }
    }
  })
