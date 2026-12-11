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
const ALPHA_ID = 'conn-a'
const BETA_ID = 'conn-b'
const API_KEY = 'session-e2e-secret'

it('enforces per-session connector toggles across real DSH sessions and Host restarts', { timeout: 180_000 }, async () => {
  const temporary = await mkdtemp(resolve(root, '.connector-hub-session-e2e-'))
  const home = resolve(temporary, 'home')
  const docsDir = resolve(temporary, 'docs')
  const ws2Dir = resolve(temporary, 'ws2')
  const journal = resolve(temporary, 'keychain-journal.txt')
  const keychainStore = resolve(temporary, 'mock-keychain.json')
  await mkdir(home, { recursive: true })
  await mkdir(docsDir, { recursive: true })
  await mkdir(ws2Dir, { recursive: true })

  let fixture: SessionFixture | undefined
  let web: DshWebProcess | undefined
  let browser: Browser | undefined
  const pageErrors: string[] = []
  try {
    fixture = await startSessionFixture()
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
      '- id: directory-picker',
      '  disabled: true',
      '- insert:',
      '    - id: directory-picker-browse',
      "      name: '@deepseek-ai/dsh-host-directory-picker-browse'",
      '    - id: ui-directory-picker-browse',
      "      name: '@deepseek-ai/dsh-client-ui-directory-picker-browse'",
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
    expect((await fetch(`${first.origin}/api/connector-hub/session-connectors`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'unauth-probe' }),
    })).status).toBe(401)

    const addedA = await first.request('/api/connector-hub/api-key-connect', 'POST', {
      id: ALPHA_ID, key: API_KEY,
    })
    const addedB = await first.request('/api/connector-hub/api-key-connect', 'POST', {
      id: BETA_ID, key: API_KEY,
    })
    expect(addedA.status).toBe(200)
    expect(addedB.status).toBe(200)
    expect(addedA.body.tools).toEqual([`mcp__${ALPHA_ID}__echo`, `mcp__${ALPHA_ID}__ping`])
    expect(addedB.body.tools).toEqual([`mcp__${BETA_ID}__search`])

    browser = await chromium.launch({
      headless: true,
      ...(existsSync(chromePath) ? { executablePath: chromePath } : {}),
    })
    const context = await browser.newContext({ locale: 'en-US' })
    const page = await context.newPage()
    page.on('pageerror', error => pageErrors.push(error.message))

    const seenSessionIds: string[] = []
    page.on('request', req => {
      if (req.url().includes('/api/connector-hub/session-connectors') && req.method() === 'POST') {
        try {
          const payload = req.postDataJSON() as { sessionId?: string }
          if (payload?.sessionId && !seenSessionIds.includes(payload.sessionId)) {
            seenSessionIds.push(payload.sessionId)
          }
        } catch { /* ignore malformed */ }
      }
    })

    await page.goto(first.tokenUrl)
    await page.getByRole('button', { name: 'Continue', exact: true }).click()
    await page.getByRole('dialog', { name: 'Preview Notice' }).waitFor({ state: 'hidden' })

    const trigger = page.getByTestId('session-connectors-trigger')
    await trigger.waitFor({ timeout: 30_000 })
    await waitFor(() => trigger.textContent().then(text => text?.includes('Connectors 2/2')), 'Connectors 2/2 on Session 1')
    expect(seenSessionIds.length).toBeGreaterThanOrEqual(1)
    const session1Id = seenSessionIds[0]

    // Toggle Mock Alpha OFF in Session 1 via real composer toolbar control
    await trigger.click()
    const dialog = page.getByRole('dialog', { name: 'Session connectors' })
    await dialog.waitFor()
    await dialog.getByTestId(`session-connector-row-${ALPHA_ID}`).waitFor()
    await dialog.getByTestId(`session-connector-row-${BETA_ID}`).waitFor()

    const saveToggle = page.waitForResponse(res => res.url().includes('/api/connector-hub/set-session-connector'))
    await dialog.getByRole('switch', { name: 'Mock Alpha', exact: true }).click()
    expect((await saveToggle).status()).toBe(200)
    await dialog.getByText('Disabled “Mock Alpha” in this session.', { exact: true }).waitFor()
    await dialog.getByRole('button', { name: 'Close', exact: true }).last().click()
    await dialog.waitFor({ state: 'hidden' })

    await waitFor(() => trigger.textContent().then(text => text?.includes('Connectors 1/2')), 'Connectors 1/2 after toggle')

    const s1Host = await first.request('/api/connector-hub/session-connectors', 'POST', { sessionId: session1Id })
    expect(s1Host.status).toBe(200)
    expect(s1Host.body.liveTools).toEqual([`mcp__${BETA_ID}__search`])

    // Create Session 2 by adding a second isolated workspace via the real DSH directory browser
    await page.getByRole('button', { name: 'Add workspace', exact: true }).click()
    const dirDialog = page.getByRole('dialog', { name: 'Select Workspace Directory' })
    await dirDialog.waitFor()
    await dirDialog.getByRole('button', { name: 'Edit path', exact: true }).click()
    const pathInput = dirDialog.locator('input[aria-label="Edit path"]')
    await pathInput.fill(ws2Dir)
    await page.keyboard.press('Enter')
    await pathInput.waitFor({ state: 'detached', timeout: 10_000 })
    await dirDialog.getByRole('button', { name: 'Edit path', exact: true }).waitFor()
    const openBtn = dirDialog.getByRole('button', { name: 'Open', exact: true })
    await openBtn.click()
    await dirDialog.waitFor({ state: 'hidden' })

    await waitFor(() => seenSessionIds.length >= 2, 'Session 2 activation')
    const session2Id = seenSessionIds.find(id => id !== session1Id)!
    expect(session2Id).toBeTruthy()
    await waitFor(() => trigger.textContent().then(text => text?.includes('Connectors 2/2')), 'Connectors 2/2 on Session 2')

    const s2Host = await first.request('/api/connector-hub/session-connectors', 'POST', { sessionId: session2Id })
    expect(s2Host.status).toBe(200)
    expect(s2Host.body.liveTools).toEqual([
      `mcp__${ALPHA_ID}__echo`,
      `mcp__${ALPHA_ID}__ping`,
      `mcp__${BETA_ID}__search`,
    ])

    // Restart DSH Host and verify Session 1 restriction persists cleanly without leaking credentials
    await page.close()
    await web?.stop()

    const policyText = await readFile(resolve(home, 'connector-hub/session-policies.json'), 'utf8')
    expect(policyText).not.toContain(API_KEY)
    expect(JSON.parse(policyText).sessions[session1Id].disabledConnectors).toEqual([ALPHA_ID])

    const second = await startWeb()
    await waitFor(async () => {
      const list = (await second.request('/api/connector-hub/connectors')).body
      return list.length === 2 && list.every((item: any) => item.status === 'connected')
    }, 'both connectors to reconnect after Host restart')

    const page2 = await context.newPage()
    page2.on('pageerror', error => pageErrors.push(error.message))
    await page2.goto(second.tokenUrl)
    const trigger2 = page2.getByTestId('session-connectors-trigger')
    await trigger2.waitFor({ timeout: 30_000 })
    // Switch back to Session 1 by selecting Default Workspace's blank session in the sidebar
    const defaultWsRow = page2.getByRole('treeitem').filter({ hasText: 'Default Workspace' }).first()
    await defaultWsRow.waitFor({ timeout: 30_000 })
    const newSessionBtn = page2.getByRole('button', { name: /New session in Default Workspace/i })
    await waitFor(async () => {
      await defaultWsRow.hover()
      if (!(await newSessionBtn.isVisible().catch(() => false))) return false
      try {
        await newSessionBtn.click({ timeout: 2_000 })
        return true
      } catch {
        return false
      }
    }, 'click New session in Default Workspace')
    await waitFor(() => trigger2.textContent().then(text => text?.includes('Connectors 1/2')), 'Connectors 1/2 after Host restart')

    const s1AfterRestart = await waitFor(async () => {
      const res = await second.request('/api/connector-hub/session-connectors', 'POST', { sessionId: session1Id })
      return Array.isArray(res.body.liveTools) ? res.body : undefined
    }, 'resumed Session 1 live agent tools')
    expect(s1AfterRestart.liveTools).toEqual([`mcp__${BETA_ID}__search`])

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

interface SessionFixture {
  catalogUrl: string
  toolCalls: string[]
  close(): Promise<void>
}

async function startSessionFixture(): Promise<SessionFixture> {
  const toolCalls: string[] = []
  let origin = ''
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    if (request.method === 'GET' && url.pathname === '/catalog.json') {
      respondJson(response, 200, {
        schemaVersion: 1,
        revision: 'session-e2e.1',
        connectors: [
          {
            id: ALPHA_ID,
            name: { zh: '模拟 Alpha', en: 'Mock Alpha' },
            description: { zh: 'Alpha 测试连接器。', en: 'Alpha test connector.' },
            icon: 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciLz4=',
            homepage: 'https://example.com',
            publisher: 'Connector Hub Tests',
            official: false,
            remote: { type: 'streamable-http', url: `${origin}/mcp-alpha` },
            auth: {
              type: 'api-key', in: 'header', name: 'x-api-key',
              label: { zh: 'Key', en: 'Key' }, helpUrl: 'https://example.com/key',
            },
          },
          {
            id: BETA_ID,
            name: { zh: '模拟 Beta', en: 'Mock Beta' },
            description: { zh: 'Beta 测试连接器。', en: 'Beta test connector.' },
            icon: 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciLz4=',
            homepage: 'https://example.com',
            publisher: 'Connector Hub Tests',
            official: false,
            remote: { type: 'streamable-http', url: `${origin}/mcp-beta` },
            auth: {
              type: 'api-key', in: 'header', name: 'x-api-key',
              label: { zh: 'Key', en: 'Key' }, helpUrl: 'https://example.com/key',
            },
          },
        ],
      })
      return
    }
    if (url.pathname !== '/mcp-alpha' && url.pathname !== '/mcp-beta') {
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
          serverInfo: { name: url.pathname === '/mcp-alpha' ? 'alpha-mcp' : 'beta-mcp', version: '1.0.0' },
        },
      })
      return
    }
    if (payload.method === 'tools/list') {
      const tools = url.pathname === '/mcp-alpha'
        ? [
          { name: 'ping', description: 'Ping alpha', inputSchema: { type: 'object', properties: {} } },
          { name: 'echo', description: 'Echo alpha', inputSchema: { type: 'object', properties: {} } },
        ]
        : [
          { name: 'search', description: 'Search beta', inputSchema: { type: 'object', properties: {} } },
        ]
      respondJson(response, 200, { jsonrpc: '2.0', id: payload.id, result: { tools } })
      return
    }
    if (payload.method === 'tools/call') {
      toolCalls.push(`${url.pathname}:${payload.params?.name ?? ''}`)
      respondJson(response, 200, { jsonrpc: '2.0', id: payload.id, result: { content: [{ type: 'text', text: 'ok' }] } })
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
