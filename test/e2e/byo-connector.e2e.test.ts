import { existsSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { chromium, type Browser } from 'playwright'
import { expect, it } from 'vitest'
import { run, startDshWeb, waitFor, type DshWebProcess } from './dsh-process'

const root = fileURLToPath(new URL('../..', import.meta.url))
const packageDir = resolve(root, 'packages/connector-hub')
const dshBin = process.env.DSH_BIN ?? resolve(packageDir, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
const keyringRegister = resolve(root, 'test/e2e/keyring-register.mjs')
const chromePath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const BYO_ID = 'byo-team'
const BYO_KEY = 'byo-e2e-secret-token'
const BYO_ROTATED_KEY = 'byo-e2e-rotated-token'

it('adds, sandboxes, persists, rotates, and removes BYO custom connectors with explicit trust badges', { timeout: 180_000 }, async () => {
  const temporary = await mkdtemp(resolve(root, '.connector-hub-byo-e2e-'))
  const home = resolve(temporary, 'home')
  const journal = resolve(temporary, 'keychain-journal.txt')
  const keychainStore = resolve(temporary, 'mock-keychain.json')
  await mkdir(home, { recursive: true })

  let fixture: ByoFixture | undefined
  let web: DshWebProcess | undefined
  let browser: Browser | undefined
  const pageErrors: string[] = []
  try {
    fixture = await startByoFixture()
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

    const startWeb = async () => {
      const child = startDshWeb(process.execPath, [dshBin, '--profile', 'web', '--patch', patch, '--port', '0', '--no-open'], {
        cwd: root,
        env: {
          ...process.env,
          DSH_HOME: home,
          NO_COLOR: '1',
          NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import=${pathToFileURL(keyringRegister).href}`.trim(),
          DSH_CONNECTOR_HUB_E2E_KEYCHAIN_JOURNAL: journal,
          DSH_CONNECTOR_HUB_E2E_KEYCHAIN_STORE: keychainStore,
        },
      })
      web = child
      const tokenUrl = await waitFor(() => {
        const match = child.logs().match(/http:\/\/(?:127\.0\.0\.1|localhost):\d+\/\?token=[^\s]+/)
        if (child.child.exitCode !== null && child.child.exitCode !== undefined) {
          throw new Error(`DSH web exited early\n${child.safeLogs()}`)
        }
        return match?.[0]
      }, 'authenticated DSH web URL')
      const origin = new URL(tokenUrl).origin
      const login = await fetch(tokenUrl, { redirect: 'manual' })
      const cookie = login.headers.get('set-cookie')?.split(';', 1)[0] ?? ''
      expect(login.status).toBe(303)
      const request = async (path: string, method: 'GET' | 'POST' = 'GET', body?: Record<string, unknown>) => {
        const response = await fetch(`${origin}${path}`, {
          method,
          headers: { cookie, ...(body ? { 'content-type': 'application/json' } : {}) },
          ...(body ? { body: JSON.stringify(body) } : {}),
        })
        return { status: response.status, body: await response.json() as any }
      }
      return { tokenUrl, origin, request }
    }

    const first = await startWeb()
    expect((await fetch(`${first.origin}/api/connector-hub/custom-connect`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: BYO_ID, name: 'Team MCP', url: `${fixture.origin}/mcp`, auth: { type: 'none' }, confirmTrust: true,
      }),
    })).status).toBe(401)

    browser = await chromium.launch({
      headless: true,
      ...(existsSync(chromePath) ? { executablePath: chromePath } : {}),
    })
    const context = await browser.newContext({ locale: 'en-US' })
    const page = await context.newPage()
    page.on('pageerror', error => pageErrors.push(error.message))
    await page.goto(first.tokenUrl)
    await page.getByRole('button', { name: 'Continue', exact: true }).click()
    await page.getByRole('dialog', { name: 'Preview Notice' }).waitFor({ state: 'hidden' })
    await page.getByText('Plugins', { exact: true }).first().click()
    await page.getByRole('tab', { name: 'Connectors', exact: true }).click()

    await page.getByTestId('add-custom-connector-button').click()
    const dialog = page.getByRole('dialog', { name: 'Add custom remote MCP connector' })
    await dialog.waitFor()
    const saveButton = dialog.getByRole('button', { name: 'Save and connect', exact: true })
    expect(await saveButton.isDisabled()).toBe(true)

    await dialog.getByLabel('Connector ID (prefixed with byo-)').fill('team')
    await dialog.getByLabel('Display name').fill('Team Internal MCP')
    await dialog.getByLabel('Remote MCP URL').fill(`${fixture.origin}/mcp`)
    await dialog.getByTestId('custom-origin-preview').getByText(`Will connect to: ${fixture.origin}`, { exact: true }).waitFor()
    await dialog.getByLabel('API Key').fill(BYO_KEY)

    // Still disabled until explicit trust checkbox is ticked; read-only defaults ON, resources default OFF.
    expect(await saveButton.isDisabled()).toBe(true)
    expect(await dialog.getByRole('switch', { name: 'Enable read-only guardrail by default (recommended)' }).isChecked()).toBe(true)
    expect(await dialog.getByRole('switch', { name: 'Allow MCP resource access (off by default)' }).isChecked()).toBe(false)
    await dialog.getByLabel('I trust this endpoint and understand it is not reviewed by the catalog').check()
    expect(await saveButton.isDisabled()).toBe(false)

    const saveResp = page.waitForResponse(res => res.url().includes('/api/connector-hub/custom-connect'))
    await saveButton.click()
    expect((await saveResp).status()).toBe(200)
    await page.getByText('Custom connector added (marked as unverified).', { exact: true }).waitFor()
    await dialog.waitFor({ state: 'hidden' })

    const row = page.getByTestId(`mine-row-${BYO_ID}`)
    await row.waitFor()
    await row.getByText('Connected', { exact: true }).waitFor()
    await row.getByText('Custom', { exact: true }).waitFor()
    await row.getByText('Unverified', { exact: true }).waitFor()
    await row.getByText('Read-only', { exact: true }).waitFor()
    await row.getByText('Resources blocked', { exact: true }).waitFor()
    await row.getByText('1 blocked', { exact: true }).waitFor()

    const list1 = (await first.request('/api/connector-hub/connectors')).body
    expect(list1).toHaveLength(1)
    expect(list1[0].source).toBe('custom')
    expect(list1[0].customMeta).toEqual({ name: 'Team Internal MCP' })
    expect(list1[0].toolPolicy).toEqual({ readOnly: true, allowResources: false })
    expect(list1[0].tools).toEqual([`mcp__${BYO_ID}__list_items`])
    expect(list1[0].catalogUpdate).toBeNull()

    // Rotate key preserves source and customMeta.
    const rotated = await first.request('/api/connector-hub/api-key-connect', 'POST', {
      id: BYO_ID, key: BYO_ROTATED_KEY,
    })
    expect(rotated.status).toBe(200)
    expect(rotated.body.source).toBe('custom')
    expect(rotated.body.customMeta).toEqual({ name: 'Team Internal MCP' })

    // Persist across real DSH Host restart with zero secret leakage on disk.
    await page.close()
    await web?.stop()
    const configText = await readFile(resolve(home, 'connector-hub/connectors.json'), 'utf8')
    expect(configText).not.toContain(BYO_KEY)
    expect(configText).not.toContain(BYO_ROTATED_KEY)
    const parsedConfig = JSON.parse(configText)
    expect(parsedConfig.connectors[BYO_ID].source).toBe('custom')
    expect(parsedConfig.connectors[BYO_ID].toolPolicy).toEqual({ readOnly: true, allowResources: false })

    const second = await startWeb()
    const afterRestart = await waitFor(async () => {
      const list = (await second.request('/api/connector-hub/connectors')).body
      return list[0]?.status === 'connected' ? list[0] : undefined
    }, 'restarted BYO connector to connect')
    expect(afterRestart.source).toBe('custom')
    expect(afterRestart.tools).toEqual([`mcp__${BYO_ID}__list_items`])

    const removed = await second.request('/api/connector-hub/remove', 'POST', { id: BYO_ID })
    expect(removed.status).toBe(200)
    expect((await second.request('/api/connector-hub/connectors')).body).toEqual([])
    expect(fixture.toolCalls).toEqual([])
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

interface ByoFixture {
  origin: string
  catalogUrl: string
  toolCalls: string[]
  close(): Promise<void>
}

async function startByoFixture(): Promise<ByoFixture> {
  const toolCalls: string[] = []
  let origin = ''
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    if (request.method === 'GET' && url.pathname === '/catalog.json') {
      respondJson(response, 200, { schemaVersion: 1, revision: 'byo-e2e.1', connectors: [] })
      return
    }
    if (url.pathname !== '/mcp') {
      respondJson(response, 404, { error: 'Not found' })
      return
    }
    const auth = request.headers.authorization
    if (auth !== `Bearer ${BYO_KEY}` && auth !== `Bearer ${BYO_ROTATED_KEY}`) {
      respondJson(response, 401, { error: 'Unauthorized' })
      return
    }
    if (request.method !== 'POST') {
      respondJson(response, 405, { error: 'Method not allowed' })
      return
    }
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    const msg = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (msg.id === undefined) {
      response.writeHead(202).end()
      return
    }
    if (msg.method === 'initialize') {
      respondJson(response, 200, {
        jsonrpc: '2.0', id: msg.id,
        result: {
          protocolVersion: msg.params?.protocolVersion ?? '2025-03-26',
          capabilities: { tools: {} },
          serverInfo: { name: 'byo-e2e-server', version: '1.0.0' },
        },
      })
      return
    }
    if (msg.method === 'tools/list') {
      respondJson(response, 200, {
        jsonrpc: '2.0', id: msg.id,
        result: {
          tools: [
            {
              name: 'list_items',
              description: 'List items safely.',
              annotations: { readOnlyHint: true },
              inputSchema: { type: 'object', properties: {} },
            },
            {
              name: 'delete_item',
              description: 'Delete an item.',
              annotations: { destructiveHint: true },
              inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
            },
          ],
        },
      })
      return
    }
    if (msg.method === 'tools/call') {
      toolCalls.push(String(msg.params?.name ?? ''))
      respondJson(response, 200, {
        jsonrpc: '2.0', id: msg.id,
        result: { content: [{ type: 'text', text: 'ok' }] },
      })
      return
    }
    respondJson(response, 200, { jsonrpc: '2.0', id: msg.id, result: {} })
  })

  await new Promise<void>((resolvePromise, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolvePromise()
    })
  })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('BYO fixture failed to bind')
  origin = `http://127.0.0.1:${address.port}`
  return {
    origin,
    catalogUrl: `${origin}/catalog.json`,
    toolCalls,
    close: () => closeServer(server),
  }
}

function respondJson(response: Parameters<Parameters<typeof createServer>[0]>[1], status: number, value: unknown): void {
  const body = JSON.stringify(value)
  response.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) })
  response.end(body)
}

function closeServer(server: Server): Promise<void> {
  if (!server.listening) return Promise.resolve()
  return new Promise((resolvePromise, reject) => {
    server.close(error => error ? reject(error) : resolvePromise())
    server.closeAllConnections()
  })
}
