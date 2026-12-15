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
const CONNECTOR_ID = 'od-mock'
const API_KEY = 'on-demand-e2e-secret'

it('supports per-connector on-demand tool loading on DSH 0.3.x and graceful fallback on 0.2.x', { timeout: 180_000 }, async () => {
  const temporary = await mkdtemp(resolve(root, '.connector-hub-ondemand-e2e-'))
  const home = resolve(temporary, 'home')
  const docsDir = resolve(temporary, 'docs')
  const journal = resolve(temporary, 'keychain-journal.txt')
  const keychainStore = resolve(temporary, 'mock-keychain.json')
  await mkdir(home, { recursive: true })
  await mkdir(docsDir, { recursive: true })

  let fixture: OnDemandFixture | undefined
  let web: DshWebProcess | undefined
  let browser: Browser | undefined
  const pageErrors: string[] = []
  try {
    fixture = await startOnDemandFixture()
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
      '- id: workspace-controller',
      '  config:',
      `    documentsDirectory: ${docsDir}`,
      '',
    ].join('\n'), 'utf8')

    const startWeb = async () => {
      const child = startDshWeb(process.execPath, [dshBin, '--profile', 'web', '--patch', patch, '--port', '0', '--no-open'], {
        cwd: root,
        env: {
          ...process.env,
          DSH_HOME: home,
          NO_COLOR: '1',
          SSH_CONNECTION: '127.0.0.1 1 127.0.0.1 22',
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
    expect((await fetch(`${first.origin}/api/connector-hub/set-tool-loading`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: CONNECTOR_ID, toolLoading: 'on-demand' }),
    })).status).toBe(401)

    const added = await first.request('/api/connector-hub/api-key-connect', 'POST', {
      id: CONNECTOR_ID, key: API_KEY,
    })
    expect(added.status).toBe(200)
    expect(added.body.toolLoading).toBe('eager')
    expect(added.body.effectiveToolLoading).toBe('eager')
    expect(added.body.tools).toEqual([
      `mcp__${CONNECTOR_ID}__ambiguous_op`,
      `mcp__${CONNECTOR_ID}__delete_record`,
      `mcp__${CONNECTOR_ID}__echo`,
      `mcp__${CONNECTOR_ID}__get_status`,
    ])

    browser = await chromium.launch({
      headless: true,
      ...(existsSync(chromePath) ? { executablePath: chromePath } : {}),
    })
    const context = await browser.newContext({ locale: 'en-US' })
    const page = await context.newPage()
    page.on('pageerror', error => pageErrors.push(error.message))

    if (!added.body.onDemandSupported) {
      // DSH 0.2.x fallback verification:
      const rejected = await first.request('/api/connector-hub/set-tool-loading', 'POST', {
        id: CONNECTOR_ID, toolLoading: 'on-demand',
      })
      expect(rejected.status).toBe(409)

      await page.goto(first.tokenUrl)
      await page.getByRole('button', { name: 'Continue', exact: true }).click()
      await page.getByRole('dialog', { name: 'Preview Notice' }).waitFor({ state: 'hidden' })
      await page.getByText('Plugins', { exact: true }).first().click()
      await page.getByRole('tab', { name: 'Connectors', exact: true }).click()

      await page.getByRole('button', { name: 'Actions: Mock On-Demand MCP', exact: true }).click()
      await page.getByRole('menuitem', { name: 'Tool permissions', exact: true }).click()
      const dialog = page.getByRole('dialog', { name: 'Tool permissions' })
      await dialog.waitFor()
      expect(await dialog.getByRole('switch', { name: 'On-demand tool loading (save context)', exact: true }).isDisabled()).toBe(true)
      await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
      await dialog.waitFor({ state: 'hidden' })

      // Seed toolLoading: "on-demand" on disk (simulating shared connectors.json from 0.3.x) -> 0.2.x falls back cleanly
      await page.close()
      await web?.stop()
      const cfgPath = resolve(home, 'connector-hub/connectors.json')
      const cfg = JSON.parse(await readFile(cfgPath, 'utf8'))
      cfg.connectors[CONNECTOR_ID].toolLoading = 'on-demand'
      await writeFile(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8')

      const restarted = await startWeb()
      const fallbackView = await waitFor(async () => {
        const list = (await restarted.request('/api/connector-hub/connectors')).body
        return list[0]?.status === 'connected' ? list[0] : undefined
      }, '0.2.x eager fallback connection')
      expect(fallbackView.toolLoading).toBe('on-demand')
      expect(fallbackView.effectiveToolLoading).toBe('eager')
      expect(fallbackView.onDemandSupported).toBe(false)
      expect(fallbackView.tools).toHaveLength(4)

      const page2 = await context.newPage()
      page2.on('pageerror', error => pageErrors.push(error.message))
      await page2.goto(restarted.tokenUrl)
      await page2.getByText('Plugins', { exact: true }).first().click()
      await page2.getByRole('tab', { name: 'Connectors', exact: true }).click()
      const row2 = page2.getByTestId(`mine-row-${CONNECTOR_ID}`)
      await row2.getByText('On-demand (eager fallback)', { exact: true }).waitFor()

      await page2.getByRole('button', { name: 'Actions: Mock On-Demand MCP', exact: true }).click()
      await page2.getByRole('menuitem', { name: 'Tool permissions', exact: true }).click()
      const dialog2 = page2.getByRole('dialog', { name: 'Tool permissions' })
      await dialog2.getByRole('switch', { name: 'On-demand tool loading (save context)', exact: true }).click()
      const resetRes = page2.waitForResponse(res => res.url().includes('/api/connector-hub/set-tool-loading'))
      await dialog2.getByRole('button', { name: 'Save and apply', exact: true }).click()
      expect((await resetRes).status()).toBe(200)
      await dialog2.waitFor({ state: 'hidden' })
      const finalCfg = JSON.parse(await readFile(cfgPath, 'utf8'))
      expect(finalCfg.connectors[CONNECTOR_ID].toolLoading).toBeUndefined()
      expect(pageErrors).toEqual([])
      return
    }

    // DSH 0.3.x real on-demand E2E verification:
    const seenSessionIds: string[] = []
    page.on('request', req => {
      if (req.url().includes('/api/connector-hub/session-connectors') && req.method() === 'POST') {
        try {
          const payload = req.postDataJSON() as { sessionId?: string }
          if (payload?.sessionId && !seenSessionIds.includes(payload.sessionId)) {
            seenSessionIds.push(payload.sessionId)
          }
        } catch { /* ignore */ }
      }
    })

    await page.goto(first.tokenUrl)
    await page.getByRole('button', { name: 'Continue', exact: true }).click()
    await page.getByRole('dialog', { name: 'Preview Notice' }).waitFor({ state: 'hidden' })
    const trigger = page.getByTestId('session-connectors-trigger')
    await trigger.waitFor({ timeout: 30_000 })
    const sessionId = await waitFor(() => seenSessionIds[0], 'initial session id')

    await page.getByText('Plugins', { exact: true }).first().click()
    await page.getByRole('tab', { name: 'Connectors', exact: true }).click()

    const row = page.getByTestId(`mine-row-${CONNECTOR_ID}`)
    await row.waitFor()
    await row.getByText('Connected', { exact: true }).waitFor()

    await page.getByRole('button', { name: 'Actions: Mock On-Demand MCP', exact: true }).click()
    await page.getByRole('menuitem', { name: 'Tool permissions', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Tool permissions' })
    await dialog.waitFor()
    await dialog.getByRole('switch', { name: 'Read-only guardrail (block write & destructive tools)', exact: true }).click()
    await dialog.getByRole('switch', { name: 'On-demand tool loading (save context)', exact: true }).click()

    const savePolicy = page.waitForResponse(res => res.url().includes('/api/connector-hub/set-tool-policy'))
    const saveLoading = page.waitForResponse(res => res.url().includes('/api/connector-hub/set-tool-loading'))
    await dialog.getByRole('button', { name: 'Save and apply', exact: true }).click()
    expect((await savePolicy).status()).toBe(200)
    expect((await saveLoading).status()).toBe(200)
    await page.getByText('Tool permissions updated across all sessions.', { exact: true }).waitFor()
    await dialog.waitFor({ state: 'hidden' })

    await row.getByText('On-demand', { exact: true }).waitFor()
    await row.getByText('Read-only', { exact: true }).waitFor()
    await row.getByText('2 blocked', { exact: true }).waitFor()

    await row.getByText('Mock On-Demand MCP', { exact: true }).click()
    const countsText = await row.getByTestId(`tool-counts-${CONNECTOR_ID}`).textContent()
    expect(countsText).toBe('Runtime registered: 1 · Gateway allowed: 2/4')
    await row.getByText(`mcp__${CONNECTOR_ID}__load_tools`, { exact: true }).waitFor()
    await row.getByText(`mcp__${CONNECTOR_ID}__echo`, { exact: true }).waitFor()
    await row.getByText(`mcp__${CONNECTOR_ID}__get_status`, { exact: true }).waitFor()

    const afterOnDemand = (await first.request('/api/connector-hub/connectors')).body[0]
    expect(afterOnDemand).toMatchObject({
      toolLoading: 'on-demand',
      effectiveToolLoading: 'on-demand',
      onDemandSupported: true,
      tools: [`mcp__${CONNECTOR_ID}__load_tools`],
      runtimeToolCount: 1,
      gatewayToolCount: 2,
    })

    // Return to the main session composer view so SessionConnectorsControl mounts in conversation.input.left
    await page.goto(first.tokenUrl)
    await trigger.waitFor({ timeout: 30_000 })
    await trigger.click()
    const sessionDialog = page.getByRole('dialog', { name: 'Session connectors' })
    await sessionDialog.waitFor()
    const sessionRow = sessionDialog.getByTestId(`session-connector-row-${CONNECTOR_ID}`)
    expect(await sessionRow.textContent()).toContain('On-demand')
    expect(await sessionRow.textContent()).toContain('2 tools (on-demand · 1 loader)')

    const toggleOff = page.waitForResponse(res => res.url().includes('/api/connector-hub/set-session-connector'))
    await sessionDialog.getByRole('switch', { name: 'Mock On-Demand MCP', exact: true }).click()
    expect((await toggleOff).status()).toBe(200)
    const deniedSession = await first.request('/api/connector-hub/session-connectors', 'POST', { sessionId })
    expect(deniedSession.body.liveTools).toEqual([])

    const toggleOn = page.waitForResponse(res => res.url().includes('/api/connector-hub/set-session-connector'))
    await sessionDialog.getByRole('switch', { name: 'Mock On-Demand MCP', exact: true }).click()
    expect((await toggleOn).status()).toBe(200)
    const restoredSession = await first.request('/api/connector-hub/session-connectors', 'POST', { sessionId })
    expect(restoredSession.body.liveTools).toEqual([`mcp__${CONNECTOR_ID}__load_tools`])
    await sessionDialog.getByRole('button', { name: 'Close', exact: true }).last().click()
    await sessionDialog.waitFor({ state: 'hidden' })

    // Persist across real DSH Host restart without leaking credentials
    await page.close()
    await web?.stop()
    const configText = await readFile(resolve(home, 'connector-hub/connectors.json'), 'utf8')
    expect(configText).not.toContain(API_KEY)
    expect(JSON.parse(configText).connectors[CONNECTOR_ID]).toMatchObject({
      toolPolicy: { readOnly: true },
      toolLoading: 'on-demand',
    })

    const second = await startWeb()
    const afterRestart = await waitFor(async () => {
      const list = (await second.request('/api/connector-hub/connectors')).body
      return list[0]?.status === 'connected' ? list[0] : undefined
    }, 'restarted on-demand connector to connect')
    expect(afterRestart).toMatchObject({
      toolLoading: 'on-demand',
      effectiveToolLoading: 'on-demand',
      tools: [`mcp__${CONNECTOR_ID}__load_tools`],
      runtimeToolCount: 1,
      gatewayToolCount: 2,
    })

    // Switch back to eager via UI and confirm all allowed tools register
    const page2 = await context.newPage()
    page2.on('pageerror', error => pageErrors.push(error.message))
    await page2.goto(second.tokenUrl)
    await page2.getByText('Plugins', { exact: true }).first().click()
    await page2.getByRole('tab', { name: 'Connectors', exact: true }).click()
    await page2.getByRole('button', { name: 'Actions: Mock On-Demand MCP', exact: true }).click()
    await page2.getByRole('menuitem', { name: 'Tool permissions', exact: true }).click()
    const dialog2 = page2.getByRole('dialog', { name: 'Tool permissions' })
    await dialog2.getByRole('switch', { name: 'On-demand tool loading (save context)', exact: true }).click()
    const saveEager = page2.waitForResponse(res => res.url().includes('/api/connector-hub/set-tool-loading'))
    await dialog2.getByRole('button', { name: 'Save and apply', exact: true }).click()
    expect((await saveEager).status()).toBe(200)
    await dialog2.waitFor({ state: 'hidden' })

    const afterEager = (await second.request('/api/connector-hub/connectors')).body[0]
    expect(afterEager).toMatchObject({
      toolLoading: 'eager',
      effectiveToolLoading: 'eager',
      tools: [`mcp__${CONNECTOR_ID}__echo`, `mcp__${CONNECTOR_ID}__get_status`],
      runtimeToolCount: 2,
      gatewayToolCount: 2,
    })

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

interface OnDemandFixture {
  origin: string
  catalogUrl: string
  toolCalls: string[]
  close(): Promise<void>
}

async function startOnDemandFixture(): Promise<OnDemandFixture> {
  const toolCalls: string[] = []
  let origin = ''
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    if (request.method === 'GET' && url.pathname === '/catalog.json') {
      respondJson(response, 200, {
        schemaVersion: 1,
        revision: 'ondemand-e2e.1',
        connectors: [{
          id: CONNECTOR_ID,
          name: { zh: '模拟按需连接器', en: 'Mock On-Demand MCP' },
          description: { zh: '用于按需加载端到端测试。', en: 'Used for on-demand loading E2E tests.' },
          icon: 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciLz4=',
          homepage: 'https://example.com',
          publisher: 'Connector Hub Tests',
          official: false,
          remote: { type: 'streamable-http', url: `${origin}/mcp` },
          auth: {
            type: 'api-key', in: 'header', name: 'x-api-key',
            label: { zh: '测试 Key', en: 'Test Key' },
            helpUrl: 'https://example.com/key',
          },
        }],
      })
      return
    }
    if (url.pathname !== '/mcp') {
      respondJson(response, 404, { error: 'Not found' })
      return
    }
    if (request.headers['x-api-key'] !== API_KEY) {
      respondJson(response, 401, { error: 'Invalid API Key' })
      return
    }
    if (request.method !== 'POST') {
      response.writeHead(405).end()
      return
    }
    const payload = JSON.parse(await readBody(request)) as { id?: unknown, method?: string, params?: { name?: string } }
    if (payload.method === 'notifications/initialized' || payload.id === undefined) {
      response.writeHead(202).end()
      return
    }
    if (payload.method === 'initialize') {
      respondJson(response, 200, {
        jsonrpc: '2.0',
        id: payload.id,
        result: {
          protocolVersion: '2025-03-26',
          capabilities: { tools: {} },
          serverInfo: { name: 'ondemand-mock-mcp', version: '1.0.0' },
        },
      })
      return
    }
    if (payload.method === 'tools/list') {
      respondJson(response, 200, {
        jsonrpc: '2.0',
        id: payload.id,
        result: {
          tools: [
            {
              name: 'get_status',
              description: 'Check read-only status',
              annotations: { readOnlyHint: true },
              inputSchema: { type: 'object', properties: {} },
            },
            {
              name: 'echo',
              description: 'Echo text safely',
              annotations: { readOnlyHint: true },
              inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
            },
            {
              name: 'delete_record',
              description: 'Delete a record permanently',
              annotations: { destructiveHint: true },
              inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
            },
            {
              name: 'ambiguous_op',
              description: 'Tool without read-only proof',
              inputSchema: { type: 'object', properties: {} },
            },
          ],
        },
      })
      return
    }
    if (payload.method === 'tools/call') {
      toolCalls.push(payload.params?.name ?? '')
      respondJson(response, 200, {
        jsonrpc: '2.0',
        id: payload.id,
        result: { content: [{ type: 'text', text: `called:${payload.params?.name}` }] },
      })
      return
    }
    respondJson(response, 200, { jsonrpc: '2.0', id: payload.id, error: { code: -32601, message: 'Method not found' } })
  })

  await new Promise<void>(resolveStart => {
    server.listen(0, '127.0.0.1', () => resolveStart())
  })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('Mock fixture server failed to bind')
  origin = `http://127.0.0.1:${address.port}`
  return {
    origin,
    catalogUrl: `${origin}/catalog.json`,
    toolCalls,
    close: () => closeHttpServer(server),
  }
}

function respondJson(response: import('node:http').ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json' })
  response.end(JSON.stringify(body))
}

function readBody(request: import('node:http').IncomingMessage): Promise<string> {
  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = []
    request.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
    request.on('end', () => resolveBody(Buffer.concat(chunks).toString('utf8')))
    request.on('error', rejectBody)
  })
}

function closeHttpServer(server: Server): Promise<void> {
  return new Promise((resolveClose, rejectClose) => {
    server.close(error => error ? rejectClose(error) : resolveClose())
    server.closeAllConnections()
  })
}
