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
const CONNECTOR_ID = 'policy-mock'
const API_KEY = 'policy-e2e-secret'

it('enforces read-only guardrails and per-tool filters across real DSH mounts and restarts', { timeout: 180_000 }, async () => {
  const temporary = await mkdtemp(resolve(root, '.connector-hub-policy-e2e-'))
  const home = resolve(temporary, 'home')
  const journal = resolve(temporary, 'keychain-journal.txt')
  const keychainStore = resolve(temporary, 'mock-keychain.json')
  await mkdir(home, { recursive: true })

  let fixture: PolicyFixture | undefined
  let web: DshWebProcess | undefined
  let browser: Browser | undefined
  const pageErrors: string[] = []
  try {
    fixture = await startPolicyFixture()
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
    expect((await fetch(`${first.origin}/api/connector-hub/set-tool-policy`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: CONNECTOR_ID, readOnly: true, disabledTools: [] }),
    })).status).toBe(401)

    const added = await first.request('/api/connector-hub/api-key-connect', 'POST', {
      id: CONNECTOR_ID, key: API_KEY,
    })
    expect(added.status).toBe(200)
    expect(added.body.tools).toEqual([
      `mcp__${CONNECTOR_ID}__ambiguous_op`,
      `mcp__${CONNECTOR_ID}__delete_record`,
      `mcp__${CONNECTOR_ID}__echo`,
      `mcp__${CONNECTOR_ID}__get_status`,
    ])
    expect(added.body.availableTools).toHaveLength(4)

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

    const row = page.getByTestId(`mine-row-${CONNECTOR_ID}`)
    await row.waitFor()
    await row.getByText('Connected', { exact: true }).waitFor()

    // Open Tool permissions via Actions menu and enable Read-only guardrail.
    await page.getByRole('button', { name: 'Actions: Mock Policy MCP', exact: true }).click()
    await page.getByRole('menuitem', { name: 'Tool permissions', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Tool permissions' })
    await dialog.waitFor()
    await dialog.getByRole('switch', { name: 'Read-only guardrail (block write & destructive tools)', exact: true }).click()
    expect(await dialog.getByRole('switch', { name: 'delete_record', exact: true }).isDisabled()).toBe(true)
    expect(await dialog.getByRole('switch', { name: 'ambiguous_op', exact: true }).isDisabled()).toBe(true)

    const saveReadOnly = page.waitForResponse(response => response.url().includes('/api/connector-hub/set-tool-policy'))
    await dialog.getByRole('button', { name: 'Save and apply', exact: true }).click()
    expect((await saveReadOnly).status()).toBe(200)
    await page.getByText('Tool permissions updated across all sessions.', { exact: true }).waitFor()
    await dialog.waitFor({ state: 'hidden' })
    await row.getByText('Read-only', { exact: true }).waitFor()
    await row.getByText('2 blocked', { exact: true }).waitFor()

    const afterReadOnly = (await first.request('/api/connector-hub/connectors')).body[0]
    expect(afterReadOnly.toolPolicy).toEqual({ readOnly: true })
    expect(afterReadOnly.tools).toEqual([
      `mcp__${CONNECTOR_ID}__echo`,
      `mcp__${CONNECTOR_ID}__get_status`,
    ])
    expect(afterReadOnly.availableTools).toHaveLength(4)

    // Disable an individual read-only tool as well (`get_status`).
    await page.getByRole('button', { name: 'Actions: Mock Policy MCP', exact: true }).click()
    await page.getByRole('menuitem', { name: 'Tool permissions', exact: true }).click()
    await dialog.waitFor()
    await dialog.getByRole('switch', { name: 'get_status', exact: true }).click()
    const saveCustom = page.waitForResponse(response => response.url().includes('/api/connector-hub/set-tool-policy'))
    await dialog.getByRole('button', { name: 'Save and apply', exact: true }).click()
    expect((await saveCustom).status()).toBe(200)
    await dialog.waitFor({ state: 'hidden' })
    await row.getByText('3 blocked', { exact: true }).waitFor()

    const afterCustom = (await first.request('/api/connector-hub/connectors')).body[0]
    expect(afterCustom.toolPolicy).toEqual({ readOnly: true, disabledTools: ['get_status'] })
    expect(afterCustom.tools).toEqual([`mcp__${CONNECTOR_ID}__echo`])

    // Rotating the API Key must preserve the user's toolPolicy.
    const rotated = await first.request('/api/connector-hub/api-key-connect', 'POST', {
      id: CONNECTOR_ID, key: API_KEY,
    })
    expect(rotated.status).toBe(200)
    expect(rotated.body.toolPolicy).toEqual({ readOnly: true, disabledTools: ['get_status'] })
    expect(rotated.body.tools).toEqual([`mcp__${CONNECTOR_ID}__echo`])

    // Persist across real DSH Host restart without leaking credentials.
    await page.close()
    await web?.stop()
    const configText = await readFile(resolve(home, 'connector-hub/connectors.json'), 'utf8')
    expect(configText).not.toContain(API_KEY)
    expect(JSON.parse(configText).connectors[CONNECTOR_ID].toolPolicy).toEqual({
      readOnly: true,
      disabledTools: ['get_status'],
    })

    const second = await startWeb()
    const afterRestart = await waitFor(async () => {
      const list = (await second.request('/api/connector-hub/connectors')).body
      return list[0]?.status === 'connected' ? list[0] : undefined
    }, 'restarted connector to connect')
    expect(afterRestart.toolPolicy).toEqual({ readOnly: true, disabledTools: ['get_status'] })
    expect(afterRestart.tools).toEqual([`mcp__${CONNECTOR_ID}__echo`])

    const page2 = await context.newPage()
    page2.on('pageerror', error => pageErrors.push(error.message))
    await page2.goto(second.tokenUrl)
    await page2.getByText('Plugins', { exact: true }).first().click()
    await page2.getByRole('tab', { name: 'Connectors', exact: true }).click()
    const row2 = page2.getByTestId(`mine-row-${CONNECTOR_ID}`)
    await row2.waitFor()
    await row2.getByText('Read-only', { exact: true }).waitFor()
    await row2.getByText('3 blocked', { exact: true }).waitFor()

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

interface PolicyFixture {
  origin: string
  catalogUrl: string
  toolCalls: string[]
  close(): Promise<void>
}

async function startPolicyFixture(): Promise<PolicyFixture> {
  const toolCalls: string[] = []
  let origin = ''
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    if (request.method === 'GET' && url.pathname === '/catalog.json') {
      respondJson(response, 200, {
        schemaVersion: 1,
        revision: 'policy-e2e.1',
        connectors: [{
          id: CONNECTOR_ID,
          name: { zh: '模拟策略连接器', en: 'Mock Policy MCP' },
          description: { zh: '用于工具权限护栏端到端测试。', en: 'Used for tool policy E2E tests.' },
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
          capabilities: { tools: { listChanged: true } },
          serverInfo: { name: 'policy-e2e-server', version: '1.0.0' },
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
              name: 'echo',
              description: 'Echo text safely.',
              annotations: { readOnlyHint: true },
              inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
            },
            {
              name: 'get_status',
              description: 'Read service health status.',
              inputSchema: { type: 'object', properties: {} },
            },
            {
              name: 'delete_record',
              description: 'Permanently delete a record.',
              annotations: { destructiveHint: true },
              inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
            },
            {
              name: 'ambiguous_op',
              description: 'Unclassified operation.',
              inputSchema: { type: 'object', properties: {} },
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
        result: { content: [{ type: 'text', text: 'executed' }] },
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
  if (address === null || typeof address === 'string') throw new Error('Policy fixture failed to bind')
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
