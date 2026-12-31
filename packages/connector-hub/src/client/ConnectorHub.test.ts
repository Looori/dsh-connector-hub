// @vitest-environment jsdom

import { createElement } from 'react'
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ConnectorHub } from './ConnectorHub'
import { zh, type LocaleKey } from './locales'
import { ConnectorHubApiError, type CatalogResponse, type ConnectorHubApi } from './api'
import type { CatalogConnector, LocalizedText } from '../shared/catalog'
import type { ConnectorView } from '../host/service'

// DSH supplies the real primitives in the browser. Lightweight equivalents keep
// these tests focused on connector state and interaction rather than platform CSS.
vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  Button: ({ children, icon, variant, size, ...props }: any) => createElement('button', props, children),
  Input: ({ icon, ...props }: any) => createElement('input', props),
  SegmentedTabs: ({ items, value, onChange, label }: any) => createElement('div', { role: 'tablist', 'aria-label': label },
    items.map((item: any) => createElement('button', {
      key: item.value, id: item.id, role: 'tab', 'aria-selected': value === item.value,
      onClick: () => onChange(item.value),
    }, item.label))),
  Modal: ({ open, title, description, children, footer, closeLabel, onClose }: any) => open
    ? createElement('div', { role: 'dialog', 'aria-label': title },
      createElement('button', { onClick: onClose }, closeLabel), description, children, footer)
    : null,
  DisclosureRow: ({ icon, title, open, onToggle, collapsedContent, headerAccessory, children }: any) =>
    createElement('div', null,
      createElement('div', { role: 'button', tabIndex: 0, onClick: onToggle }, icon, title, collapsedContent),
      headerAccessory,
      open ? children : null),
  StateDot: () => createElement('span'),
  Switch: ({ checked, onChange, label, disabled }: any) => createElement('button', {
    role: 'switch', 'aria-label': label, 'aria-checked': checked, disabled,
    onClick: () => onChange(!checked),
  }),
  Tag: ({ children }: any) => createElement('span', null, children),
  Toast: ({ text }: any) => createElement('div', { role: 'status' }, text),
  Menu: ({ open, anchor, items, onSelect }: any) => createElement('div', null, anchor,
    open ? items.map((item: any) => createElement('button', {
      key: item.id, role: 'menuitem', disabled: item.disabled, onClick: () => onSelect(item.id),
    }, item.label)) : null),
}))

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
})

const amap: CatalogConnector = {
  id: 'amap',
  name: { zh: '高德地图', en: 'Amap' },
  description: { zh: '查询地点、路线和天气。', en: 'Query places, routes, and weather.' },
  icon: 'data:image/svg+xml;base64,AA==',
  homepage: 'https://lbs.amap.com',
  publisher: '高德地图',
  official: true,
  remote: { type: 'streamable-http', url: 'https://mcp.amap.com/mcp' },
  auth: {
    type: 'api-key', in: 'query', name: 'key',
    label: { zh: 'Web 服务 Key', en: 'Web service key' },
    helpUrl: 'https://console.amap.com/dev/key/app',
  },
}

const notion: CatalogConnector = {
  ...amap,
  id: 'notion',
  name: { zh: 'Notion', en: 'Notion' },
  description: { zh: '读取工作区。', en: 'Read a workspace.' },
  publisher: 'Notion',
  auth: {
    type: 'oauth', callbackPath: '/oauth/callback/notion', portPolicy: 'random',
    clientMetadataUrl: 'https://looori.github.io/dsh-connector-hub/oauth/notion/client.json',
  },
}

function view(overrides: Partial<ConnectorView> = {}): ConnectorView {
  const tools = overrides.tools ?? ['mcp__amap__maps_geo']
  const availableTools = overrides.availableTools ?? []
  const allowedGateway = availableTools.filter(tool => tool.allowed).length
  const effectiveToolLoading = overrides.effectiveToolLoading ?? overrides.toolLoading ?? 'eager'
  return {
    id: 'amap', enabled: true, status: 'connected', phase: 'active', generation: 1,
    mountedAt: '2026-11-03T08:00:00.000Z', tools, error: null, errorCode: null,
    reconnect: null, diagnostic: null,
    catalogRevision: 'test.1', source: 'catalog', customMeta: null, addedAt: '2026-11-03T08:00:00.000Z',
    remote: amap.remote, auth: amap.auth, toolPolicy: null, availableTools,
    toolLoading: 'eager', effectiveToolLoading: 'eager', onDemandSupported: false,
    runtimeToolCount: tools.length,
    gatewayToolCount: availableTools.length > 0
      ? allowedGateway
      : (effectiveToolLoading === 'eager' ? tools.length : 0),
    lastProbe: null, catalogUpdate: null,
    ...overrides,
  }
}

function oauthView(overrides: Partial<ConnectorView> = {}): ConnectorView {
  return view({
    id: 'notion', remote: notion.remote, auth: notion.auth,
    tools: ['mcp__notion__search'], account: 'Engineering', ...overrides,
  })
}

function apiFixture(
  connectors: ConnectorView[] = [],
  items: CatalogConnector[] = [amap, notion],
  updates: CatalogResponse['updates'] = [],
) {
  const catalog = {
    catalog: { schemaVersion: 1 as const, revision: 'test.1', connectors: items },
    source: 'network' as const,
    fetchedAt: '2026-11-03T08:00:00.000Z', stale: false, error: null, updates,
  }
  const api: ConnectorHubApi = {
    getCatalog: vi.fn().mockResolvedValue(catalog),
    refreshCatalog: vi.fn().mockResolvedValue(catalog),
    listConnectors: vi.fn().mockResolvedValue(connectors),
    connectApiKey: vi.fn().mockImplementation(async id => view({ id })),
    connectCustom: vi.fn().mockImplementation(async input => view({
      id: input.id,
      source: 'custom',
      customMeta: { name: input.name, ...(input.description ? { description: input.description } : {}) },
      catalogRevision: 'custom',
      toolPolicy: input.readOnly === false ? null : { readOnly: true },
    })),
    startOAuth: vi.fn().mockResolvedValue({
      attemptId: '00000000-0000-4000-8000-000000000001',
      authorizationUrl: 'https://example.com/authorize?state=state-1',
    }),
    oauthStatus: vi.fn().mockResolvedValue({
      attemptId: '00000000-0000-4000-8000-000000000001', connectorId: 'notion', status: 'waiting', error: null,
    }),
    cancelOAuth: vi.fn().mockResolvedValue({ cancelled: true }),
    probe: vi.fn().mockImplementation(async id => connectors.find(connector => connector.id === id) ?? view({ id })),
    remount: vi.fn().mockImplementation(async id => view({ id })),
    setEnabled: vi.fn().mockImplementation(async (id, enabled) => view({ id, enabled, status: enabled ? 'connected' : 'disabled' })),
    setToolPolicy: vi.fn().mockImplementation(async (id, toolPolicy) => view({ id, toolPolicy })),
    setToolLoading: vi.fn().mockImplementation(async (id, toolLoading) => view({ id, toolLoading })),
    remove: vi.fn().mockResolvedValue({ removed: true }),
  }
  return api
}

function renderHub(api: ConnectorHubApi, options: {
  openWindow?: (url: string) => Window | null
  copyText?: (text: string) => Promise<void>
  pollMs?: number
} = {}) {
  return render(createElement(ConnectorHub, {
    api,
    t: (key: LocaleKey) => zh[key],
    resolveText: (text: LocalizedText) => text.zh,
    pollMs: 1_000_000,
    oauthPollMs: 10,
    ...options,
  }))
}

async function openActions(name = '高德地图') {
  await userEvent.click(await screen.findByRole('button', { name: `操作: ${name}` }))
}

describe('connector hub browser UI', () => {
  it('renders the catalog, starts on Discover when empty, and enables OAuth', async () => {
    const api = apiFixture()
    renderHub(api)

    expect(await screen.findByTestId('connector-card-amap')).toBeTruthy()
    expect(screen.getByRole('tab', { selected: true })).toHaveProperty('textContent', '发现')
    expect(screen.getByText('查询地点、路线和天气。')).toBeTruthy()
    expect(screen.getAllByText('官方服务')).toHaveLength(2)

    const oauthCard = screen.getByTestId('connector-card-notion')
    expect(within(oauthCard).getByRole('button', { name: '添加' })).toHaveProperty('disabled', false)
    expect(within(oauthCard).queryByText('OAuth 授权将在 M3 提供')).toBeNull()
  })

  it('filters Discover by partial names in both languages and by provider name', async () => {
    renderHub(apiFixture([], [amap, { ...notion, publisher: '星河 Labs' }]))

    const search = await screen.findByRole('searchbox', { name: zh.searchConnectors })
    const user = userEvent.setup()
    await user.type(search, '  ＭＡＰ 高德 ')
    expect(screen.getByTestId('connector-card-amap')).toBeTruthy()
    expect(screen.queryByTestId('connector-card-notion')).toBeNull()

    await user.clear(search)
    await user.type(search, '星河 lab')
    expect(screen.getByTestId('connector-card-notion')).toBeTruthy()
    expect(screen.queryByTestId('connector-card-amap')).toBeNull()

    await user.clear(search)
    await user.type(search, 'no match')
    expect(screen.getByRole('status').textContent).toBe(zh.noSearchResults)
    expect(screen.queryAllByRole('article')).toHaveLength(0)

    await user.clear(search)
    expect(screen.queryByRole('status')).toBeNull()
    expect(screen.getAllByRole('article')).toHaveLength(2)

    await user.click(screen.getByRole('tab', { name: zh.mine }))
    expect(screen.queryByRole('searchbox')).toBeNull()
  })

  it('starts on Mine when connectors exist and expands operational details', async () => {
    const initial = view({ error: 'probe failed', lastProbe: {
      ok: false, checkedAt: '2026-11-03T09:00:00.000Z', durationMs: 20,
      tools: [], server: null, error: 'probe failed',
    } })
    const api = apiFixture([initial])
    vi.mocked(api.probe).mockResolvedValue(initial)
    renderHub(api)

    expect(await screen.findByTestId('mine-row-amap')).toBeTruthy()
    expect(screen.getByRole('tab', { selected: true })).toHaveProperty('textContent', '我的')
    await userEvent.click(screen.getByText('高德地图'))
    expect(await screen.findByText('mcp__amap__maps_geo')).toBeTruthy()
    expect(screen.getByText('https://mcp.amap.com/mcp')).toBeTruthy()
    expect(screen.getAllByText('probe failed').length).toBeGreaterThan(0)
    expect(api.probe).toHaveBeenCalledWith('amap')
  })

  it('shows duplicate serverName guidance and keeps the raw error in details', async () => {
    const message = 'mcp-client: serverName "amap" is already in use by another mcp-client instance — pick a unique serverName in cordis.yml'
    const initial = view({
      status: 'failed', phase: 'failed', tools: [], error: message, errorCode: 'server-name-conflict',
    })
    const api = apiFixture([initial])
    vi.mocked(api.probe).mockResolvedValue(initial)
    renderHub(api)

    await screen.findByTestId('mine-row-amap')
    expect(screen.getByRole('alert').textContent).toBe(zh.serverNameConflict.replace('{id}', 'amap'))
    expect(screen.queryByText(message)).toBeNull()
    await userEvent.click(screen.getByText('高德地图'))
    expect(await screen.findByText(message)).toBeTruthy()
  })

  it('probes every enabled connector after each polling period', async () => {
    vi.useFakeTimers()
    const api = apiFixture([
      view(), oauthView(), view({ id: 'baidu-map', enabled: false, status: 'disabled' }),
    ])
    renderHub(api, { pollMs: 60_000 })
    await vi.advanceTimersByTimeAsync(0)
    expect(vi.mocked(api.probe).mock.calls.map(call => call[0])).toEqual(['amap', 'notion'])

    await vi.advanceTimersByTimeAsync(60_000)
    expect(vi.mocked(api.probe).mock.calls.map(call => call[0])).toEqual(['amap', 'notion', 'amap', 'notion'])
    expect(api.probe).not.toHaveBeenCalledWith('baidu-map')
    expect(api.listConnectors).toHaveBeenCalledTimes(2)
  })

  it('refreshes without starting another probe round while one is pending', async () => {
    vi.useFakeTimers()
    const api = apiFixture([view()])
    let finishProbe!: (value: ConnectorView) => void
    vi.mocked(api.probe)
      .mockImplementationOnce(() => new Promise(resolve => { finishProbe = resolve }))
      .mockResolvedValue(view())
    renderHub(api, { pollMs: 60_000 })
    await vi.advanceTimersByTimeAsync(0)
    expect(api.probe).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(60_000)
    expect(api.probe).toHaveBeenCalledTimes(1)
    expect(api.listConnectors).toHaveBeenCalledTimes(2)
    finishProbe(view())
    await vi.advanceTimersByTimeAsync(0)

    await vi.advanceTimersByTimeAsync(60_000)
    expect(api.probe).toHaveBeenCalledTimes(2)
  })

  it('refreshes the list without probing while the page is hidden', async () => {
    vi.useFakeTimers()
    const api = apiFixture([view()])
    renderHub(api, { pollMs: 60_000 })
    await vi.advanceTimersByTimeAsync(0)
    expect(api.probe).toHaveBeenCalledTimes(1)
    vi.mocked(api.probe).mockClear()
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })

    await vi.advanceTimersByTimeAsync(60_000)
    expect(api.probe).not.toHaveBeenCalled()
    expect(api.listConnectors).toHaveBeenCalledTimes(2)
  })

  it('lists update names and shows changed and removed tags in Mine', async () => {
    const changed = view({ catalogUpdate: { kind: 'changed', fields: ['remote.url'] } })
    const removed = view({ id: 'old-connector', catalogUpdate: { kind: 'removed', fields: [] } })
    const api = apiFixture([changed, removed], [amap, notion], [
      { id: 'amap', kind: 'changed', fields: ['remote.url'] },
      { id: 'old-connector', kind: 'removed', fields: [] },
    ])
    renderHub(api)

    await screen.findByTestId('mine-row-amap')
    expect(screen.getByText('以下连接器在目录中有更新：高德地图')).toBeTruthy()
    expect(screen.getByRole('button', { name: '去我的页' })).toBeTruthy()
    expect(within(screen.getByTestId('mine-row-amap')).getByText('有更新')).toBeTruthy()
    expect(within(screen.getByTestId('mine-row-old-connector')).getByText('已下架')).toBeTruthy()
  })

  it('applies an API Key catalog update with the saved Key', async () => {
    const updated = { ...amap, remote: { type: 'streamable-http' as const, url: 'https://mcp.amap.com/v2/mcp' } }
    const initial = view({ catalogUpdate: { kind: 'changed', fields: ['remote.url'] } })
    const api = apiFixture([initial], [updated], [{ id: 'amap', kind: 'changed', fields: ['remote.url'] }])
    renderHub(api)
    await screen.findByTestId('mine-row-amap')

    await openActions()
    await userEvent.click(screen.getByRole('menuitem', { name: '应用更新' }))
    const dialog = screen.getByRole('dialog', { name: '应用目录更新' })
    expect(dialog.textContent).toContain('https://mcp.amap.com/mcp → https://mcp.amap.com/v2/mcp')
    await userEvent.click(within(dialog).getByRole('button', { name: '应用更新' }))

    await waitFor(() => expect(api.connectApiKey).toHaveBeenCalledWith('amap', undefined, { applyCatalogUpdate: true }))
    expect(await screen.findByText('目录更新已应用。')).toBeTruthy()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('keeps a failed update open and retries with a replacement Key', async () => {
    const updated = { ...amap, remote: { type: 'streamable-http' as const, url: 'https://mcp.amap.com/v2/mcp' } }
    const initial = view({ catalogUpdate: { kind: 'changed', fields: ['remote.url'] } })
    const api = apiFixture([initial], [updated], [{ id: 'amap', kind: 'changed', fields: ['remote.url'] }])
    vi.mocked(api.connectApiKey).mockRejectedValueOnce(new Error('saved Key rejected')).mockResolvedValue(view())
    renderHub(api)
    await screen.findByTestId('mine-row-amap')

    await openActions()
    await userEvent.click(screen.getByRole('menuitem', { name: '应用更新' }))
    await userEvent.click(screen.getByRole('button', { name: '应用更新' }))
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'saved Key rejected')
    await userEvent.type(screen.getByLabelText('Web 服务 Key'), 'replacement')
    await userEvent.click(screen.getByRole('button', { name: '应用更新' }))

    await waitFor(() => expect(api.connectApiKey).toHaveBeenNthCalledWith(2, 'amap', 'replacement', { applyCatalogUpdate: true }))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('passes the catalog update flag when an API Key connector becomes OAuth', async () => {
    const updated = { ...amap, auth: { ...notion.auth, scope: 'new-scope' } }
    const initial = view({ catalogUpdate: { kind: 'changed', fields: ['auth.type'] } })
    const api = apiFixture([initial], [updated], [{ id: 'amap', kind: 'changed', fields: ['auth.type'] }])
    renderHub(api, { openWindow: () => null })
    await screen.findByTestId('mine-row-amap')

    await openActions()
    await userEvent.click(screen.getByRole('menuitem', { name: '应用更新' }))
    await userEvent.click(screen.getByRole('button', { name: '应用更新' }))
    await userEvent.click(screen.getByRole('button', { name: '前往授权' }))

    await waitFor(() => expect(api.startOAuth).toHaveBeenCalledWith('amap', { applyCatalogUpdate: true }))
  })

  it('requires a new Key when an OAuth connector becomes API Key', async () => {
    const updated = { ...notion, auth: amap.auth }
    const initial = oauthView({ catalogUpdate: { kind: 'changed', fields: ['auth.type'] } })
    const api = apiFixture([initial], [updated], [{ id: 'notion', kind: 'changed', fields: ['auth.type'] }])
    renderHub(api)
    await screen.findByTestId('mine-row-notion')

    await openActions('Notion')
    await userEvent.click(screen.getByRole('menuitem', { name: '应用更新' }))
    const apply = screen.getByRole('button', { name: '应用更新' })
    expect(apply).toHaveProperty('disabled', true)
    await userEvent.type(screen.getByLabelText('Web 服务 Key'), 'new-key')
    await userEvent.click(apply)

    await waitFor(() => expect(api.connectApiKey).toHaveBeenCalledWith('notion', 'new-key', { applyCatalogUpdate: true }))
  })

  it('adds an API Key connector, closes the modal, refreshes, and shows a toast', async () => {
    const api = apiFixture()
    vi.mocked(api.listConnectors).mockResolvedValueOnce([]).mockResolvedValue([view()])
    renderHub(api)

    const card = await screen.findByTestId('connector-card-amap')
    await userEvent.click(within(card).getByRole('button', { name: '添加' }))
    const input = screen.getByLabelText('Web 服务 Key')
    expect(input).toHaveProperty('type', 'password')
    await userEvent.type(input, 'new-secret')
    await userEvent.click(screen.getByRole('button', { name: '显示 Key' }))
    expect(input).toHaveProperty('type', 'text')
    await userEvent.click(screen.getByRole('button', { name: '保存并连接' }))

    await waitFor(() => expect(api.connectApiKey).toHaveBeenCalledWith('amap', 'new-secret'))
    expect(await screen.findByText('已添加连接器，所有会话现在都可以使用它的工具。')).toBeTruthy()
    expect(screen.queryByRole('dialog')).toBeNull()
    await userEvent.click(screen.getByRole('tab', { name: '我的' }))
    expect(await screen.findByTestId('mine-row-amap')).toBeTruthy()
  })

  it('keeps a failed API Key modal open and makes no changes on cancel', async () => {
    const api = apiFixture()
    vi.mocked(api.connectApiKey).mockRejectedValue(new Error('INVALID_USER_KEY'))
    renderHub(api)

    const card = await screen.findByTestId('connector-card-amap')
    await userEvent.click(within(card).getByRole('button', { name: '添加' }))
    await userEvent.type(screen.getByLabelText('Web 服务 Key'), 'bad-secret')
    await userEvent.click(screen.getByRole('button', { name: '保存并连接' }))

    expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'INVALID_USER_KEY')
    expect(screen.getByRole('dialog')).toBeTruthy()
    expect(screen.getByLabelText('Web 服务 Key')).toHaveProperty('value', 'bad-secret')
    await userEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(api.listConnectors).toHaveBeenCalledTimes(1)
  })

  it('replaces an existing API Key from the operation menu', async () => {
    const api = apiFixture([view()])
    renderHub(api)
    await screen.findByTestId('mine-row-amap')
    await openActions()
    await userEvent.click(screen.getByRole('menuitem', { name: '更换 Key' }))
    await userEvent.type(screen.getByLabelText('Web 服务 Key'), 'replacement')
    await userEvent.click(screen.getByRole('button', { name: '保存并连接' }))

    await waitFor(() => expect(api.connectApiKey).toHaveBeenCalledWith('amap', 'replacement'))
    expect(await screen.findByText('API Key 已更换。')).toBeTruthy()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('shows a success toast after a successful manual probe', async () => {
    const api = apiFixture([view()])
    vi.mocked(api.probe).mockResolvedValue(view({ lastProbe: {
      ok: true, checkedAt: '2026-11-03T09:00:00.000Z', durationMs: 20,
      tools: ['mcp__amap__maps_geo'], server: null, error: null,
    } }))
    renderHub(api)
    await screen.findByTestId('mine-row-amap')

    await openActions()
    await userEvent.click(screen.getByRole('menuitem', { name: '试连' }))

    expect(await screen.findByText('试连成功。')).toBeTruthy()
    expect(api.probe).toHaveBeenCalledWith('amap')
  })

  it('shows the upstream error instead of a success toast after a failed probe', async () => {
    const api = apiFixture([view()])
    vi.mocked(api.probe).mockResolvedValue(view({ status: 'failed', error: 'Invalid API Key', lastProbe: {
      ok: false, checkedAt: '2026-11-03T09:00:00.000Z', durationMs: 20,
      tools: [], server: null, error: 'Invalid API Key',
    } }))
    renderHub(api)
    await screen.findByTestId('mine-row-amap')

    await openActions()
    await userEvent.click(screen.getByRole('menuitem', { name: '试连' }))

    expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'Invalid API Key')
    expect(screen.queryByText('试连成功。')).toBeNull()
    expect(api.listConnectors).toHaveBeenCalledTimes(2)
  })

  it('disables and enables a connector with lifecycle toasts', async () => {
    const api = apiFixture([view()])
    vi.mocked(api.listConnectors)
      .mockResolvedValueOnce([view()])
      .mockResolvedValueOnce([view({ enabled: false, status: 'disabled' })])
      .mockResolvedValue([view()])
    renderHub(api)
    const toggle = await screen.findByRole('switch', { name: '高德地图' })

    await userEvent.click(toggle)
    await waitFor(() => expect(api.setEnabled).toHaveBeenCalledWith('amap', false))
    expect(await screen.findByText('已停用连接器，所有会话已移除它的工具。')).toBeTruthy()
    await userEvent.click(screen.getByRole('switch', { name: '高德地图' }))
    await waitFor(() => expect(api.setEnabled).toHaveBeenCalledWith('amap', true))
    expect(await screen.findByText('已启用连接器。')).toBeTruthy()
  })

  it('requires deletion confirmation and sends nothing when cancelled', async () => {
    const api = apiFixture([view()])
    vi.mocked(api.listConnectors).mockResolvedValueOnce([view()]).mockResolvedValue([])
    renderHub(api)
    await screen.findByTestId('mine-row-amap')

    await openActions()
    await userEvent.click(screen.getByRole('menuitem', { name: '删除' }))
    expect(screen.getByText('将从所有 profile 删除此连接器及其凭据，所有会话都会立即失去它的工具。此操作无法撤销。')).toBeTruthy()
    await userEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(api.remove).not.toHaveBeenCalled()

    await openActions()
    await userEvent.click(screen.getByRole('menuitem', { name: '删除' }))
    await userEvent.click(screen.getByRole('button', { name: '确认删除' }))
    await waitFor(() => expect(api.remove).toHaveBeenCalledWith('amap'))
    expect(await screen.findByText('已删除连接器及其凭据。')).toBeTruthy()
    expect(await screen.findByText('还没有添加连接器')).toBeTruthy()
  })

  it('opens a blank window synchronously, completes OAuth and displays the authorized account', async () => {
    const api = apiFixture()
    const order: string[] = []
    let resolveStart!: (value: { attemptId: string, authorizationUrl: string }) => void
    vi.mocked(api.startOAuth).mockImplementation(() => {
      order.push('start')
      return new Promise(resolve => { resolveStart = resolve })
    })
    const popup = {
      closed: false,
      location: { href: 'about:blank' },
      close: vi.fn(() => { Object.assign(popup, { closed: true }) }),
    } as unknown as Window
    const openWindow = vi.fn(() => {
      order.push('open')
      return popup
    })
    vi.mocked(api.oauthStatus).mockResolvedValue({
      attemptId: '00000000-0000-4000-8000-000000000001', connectorId: 'notion', status: 'success', error: null,
    })
    vi.mocked(api.listConnectors).mockResolvedValueOnce([]).mockResolvedValue([oauthView()])
    renderHub(api, { openWindow })

    await userEvent.click(within(await screen.findByTestId('connector-card-notion')).getByRole('button', { name: '添加' }))
    await userEvent.click(screen.getByRole('button', { name: '前往授权' }))
    expect(order).toEqual(['open', 'start'])
    resolveStart({
      attemptId: '00000000-0000-4000-8000-000000000001',
      authorizationUrl: 'https://example.com/authorize?state=state-1',
    })
    await waitFor(() => expect(popup.location.href).toBe('https://example.com/authorize?state=state-1'))
    expect(await screen.findByText('OAuth 授权成功，所有会话现在都可以使用它的工具。')).toBeTruthy()
    expect(await screen.findByText('授权账号: Engineering')).toBeTruthy()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull(), { timeout: 2000 })
    await userEvent.click(screen.getByRole('tab', { name: '我的' }))
    expect(within(screen.getByTestId('mine-row-notion')).getAllByText('Engineering').length).toBeGreaterThan(0)
  })

  it('copies an OAuth link when the popup is blocked and cancels the Host attempt', async () => {
    const api = apiFixture()
    const copyText = vi.fn().mockResolvedValue(undefined)
    renderHub(api, { openWindow: () => null, copyText })

    await userEvent.click(within(await screen.findByTestId('connector-card-notion')).getByRole('button', { name: '添加' }))
    await userEvent.click(screen.getByRole('button', { name: '前往授权' }))
    expect(await screen.findByText('等待授权…')).toBeTruthy()
    expect(screen.getByText('新窗口未打开，请复制链接或手动打开授权页。')).toBeTruthy()
    await userEvent.click(screen.getByRole('button', { name: '复制链接' }))
    await waitFor(() => expect(copyText).toHaveBeenCalledWith('https://example.com/authorize?state=state-1'))
    expect(await screen.findByText('授权链接已复制。')).toBeTruthy()
    await userEvent.click(screen.getByRole('button', { name: '取消' }))
    await waitFor(() => expect(api.cancelOAuth).toHaveBeenCalledWith('00000000-0000-4000-8000-000000000001'))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('displays and copies a device authorization code', async () => {
    const api = apiFixture()
    const copyText = vi.fn().mockResolvedValue(undefined)
    vi.mocked(api.startOAuth).mockResolvedValue({
      attemptId: '00000000-0000-4000-8000-000000000001',
      authorizationUrl: 'https://example.com/device',
      userCode: 'ABCD-EFGH',
    })
    renderHub(api, { openWindow: () => null, copyText })

    await userEvent.click(within(await screen.findByTestId('connector-card-notion')).getByRole('button', { name: '添加' }))
    await userEvent.click(screen.getByRole('button', { name: '前往授权' }))
    expect(await screen.findByText('ABCD-EFGH')).toBeTruthy()
    await userEvent.click(screen.getByRole('button', { name: '复制验证码' }))
    await waitFor(() => expect(copyText).toHaveBeenCalledWith('ABCD-EFGH'))
    expect(await screen.findByText('验证码已复制。')).toBeTruthy()
    await userEvent.click(screen.getByRole('button', { name: '取消' }))
    await waitFor(() => expect(api.cancelOAuth).toHaveBeenCalledWith('00000000-0000-4000-8000-000000000001'))
  })

  it('shows OAuth failures and starts a fresh attempt on retry', async () => {
    const api = apiFixture()
    vi.mocked(api.startOAuth)
      .mockResolvedValueOnce({
        attemptId: '00000000-0000-4000-8000-000000000001',
        authorizationUrl: 'https://example.com/authorize?state=state-1',
      })
      .mockResolvedValueOnce({
        attemptId: '00000000-0000-4000-8000-000000000002',
        authorizationUrl: 'https://example.com/authorize?state=state-2',
      })
    vi.mocked(api.oauthStatus).mockResolvedValueOnce({
      attemptId: '00000000-0000-4000-8000-000000000001', connectorId: 'notion', status: 'failed', error: 'authorization expired',
    }).mockResolvedValue({
      attemptId: '00000000-0000-4000-8000-000000000002', connectorId: 'notion', status: 'waiting', error: null,
    })
    renderHub(api, { openWindow: () => null })

    await userEvent.click(within(await screen.findByTestId('connector-card-notion')).getByRole('button', { name: '添加' }))
    await userEvent.click(screen.getByRole('button', { name: '前往授权' }))
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'authorization expired')
    await userEvent.click(screen.getByRole('button', { name: '重试' }))
    await waitFor(() => expect(api.startOAuth).toHaveBeenCalledTimes(2))
    expect(await screen.findByText('等待授权…')).toBeTruthy()
    await userEvent.click(screen.getByRole('button', { name: '取消' }))
    await waitFor(() => expect(api.cancelOAuth).toHaveBeenCalledWith('00000000-0000-4000-8000-000000000002'))
  })

  it('reauthorizes from Mine and refreshes the displayed account', async () => {
    const initial = oauthView({ status: 'reauth-required', tools: [], account: 'Old workspace' })
    const updated = oauthView({ account: 'New workspace' })
    const api = apiFixture([initial])
    vi.mocked(api.probe).mockResolvedValue(initial)
    vi.mocked(api.listConnectors).mockResolvedValueOnce([initial]).mockResolvedValue([updated])
    vi.mocked(api.oauthStatus).mockResolvedValue({
      attemptId: '00000000-0000-4000-8000-000000000001', connectorId: 'notion', status: 'success', error: null,
    })
    renderHub(api, { openWindow: () => null })
    await screen.findByTestId('mine-row-notion')

    await openActions('Notion')
    const reauthorize = screen.getByRole('menuitem', { name: '重新授权' })
    expect(reauthorize).toHaveProperty('disabled', false)
    await userEvent.click(reauthorize)
    await userEvent.click(screen.getByRole('button', { name: '前往授权' }))
    await waitFor(() => expect(api.startOAuth).toHaveBeenCalledWith('notion'))
    expect(await screen.findByText('OAuth 重新授权成功。')).toBeTruthy()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull(), { timeout: 2000 })
    expect(within(screen.getByTestId('mine-row-notion')).getAllByText('New workspace').length).toBeGreaterThan(0)
  })

  it('configures read-only guardrail and per-tool permissions and displays policy badges', async () => {
    const initial = view({
      availableTools: [
        {
          name: 'delete_place', publicName: 'mcp__amap__delete_place', description: 'Delete saved place',
          readOnly: false, reason: 'annotation-destructive', allowed: true, blockedBy: null,
        },
        {
          name: 'maps_geo', publicName: 'mcp__amap__maps_geo', description: 'Geocode address',
          readOnly: true, reason: 'name-read-only', allowed: true, blockedBy: null,
        },
        {
          name: 'maps_weather', publicName: 'mcp__amap__maps_weather', description: 'Query weather',
          readOnly: true, reason: 'name-read-only', allowed: true, blockedBy: null,
        },
      ],
    })
    const saved = view({
      toolPolicy: { readOnly: true, disabledTools: ['maps_weather'] },
      tools: ['mcp__amap__maps_geo'],
      availableTools: [
        {
          name: 'delete_place', publicName: 'mcp__amap__delete_place', description: 'Delete saved place',
          readOnly: false, reason: 'annotation-destructive', allowed: false, blockedBy: 'read-only',
        },
        {
          name: 'maps_geo', publicName: 'mcp__amap__maps_geo', description: 'Geocode address',
          readOnly: true, reason: 'name-read-only', allowed: true, blockedBy: null,
        },
        {
          name: 'maps_weather', publicName: 'mcp__amap__maps_weather', description: 'Query weather',
          readOnly: true, reason: 'name-read-only', allowed: false, blockedBy: 'disabled',
        },
      ],
    })
    const api = apiFixture([initial])
    vi.mocked(api.listConnectors).mockResolvedValueOnce([initial]).mockResolvedValue([saved])
    renderHub(api)
    await screen.findByTestId('mine-row-amap')

    await openActions()
    await userEvent.click(screen.getByRole('menuitem', { name: '工具权限' }))
    const dialog = screen.getByRole('dialog', { name: '工具权限' })
    await userEvent.click(within(dialog).getByRole('switch', { name: zh.readOnlyGuardrail }))
    expect(within(dialog).getByRole('switch', { name: 'delete_place' })).toHaveProperty('disabled', true)
    expect(within(dialog).getByText(zh.toolBlockedByReadOnly)).toBeTruthy()
    await userEvent.click(within(dialog).getByRole('switch', { name: 'maps_weather' }))
    await userEvent.click(within(dialog).getByRole('button', { name: '保存并生效' }))

    await waitFor(() => expect(api.setToolPolicy).toHaveBeenCalledWith('amap', {
      readOnly: true,
      disabledTools: ['maps_weather'],
      allowResources: true,
    }))
    expect(await screen.findByText(zh.toolPermissionsSaved)).toBeTruthy()
    expect(screen.queryByRole('dialog')).toBeNull()
    const row = screen.getByTestId('mine-row-amap')
    expect(within(row).getByText(zh.readOnlyBadge)).toBeTruthy()
    expect(within(row).getByText('已拦截 2 个工具')).toBeTruthy()
  })

  it('toggles on-demand tool loading, shows accurate gateway-vs-runtime counts, and surfaces 0.2.x fallback', async () => {
    const initial = view({
      onDemandSupported: true,
      availableTools: [
        {
          name: 'delete_place', publicName: 'mcp__amap__delete_place', description: 'Delete saved place',
          readOnly: false, reason: 'annotation-destructive', allowed: false, blockedBy: 'read-only',
        },
        {
          name: 'maps_geo', publicName: 'mcp__amap__maps_geo', description: 'Geocode address',
          readOnly: true, reason: 'name-read-only', allowed: true, blockedBy: null,
        },
        {
          name: 'maps_weather', publicName: 'mcp__amap__maps_weather', description: 'Query weather',
          readOnly: true, reason: 'name-read-only', allowed: true, blockedBy: null,
        },
      ],
      toolPolicy: { readOnly: true },
      tools: ['mcp__amap__maps_geo', 'mcp__amap__maps_weather'],
    })
    const onDemandSaved = view({
      onDemandSupported: true,
      toolLoading: 'on-demand',
      effectiveToolLoading: 'on-demand',
      toolPolicy: { readOnly: true },
      tools: ['mcp__amap__load_tools'],
      runtimeToolCount: 1,
      gatewayToolCount: 2,
      availableTools: initial.availableTools,
    })
    const api = apiFixture([initial])
    vi.mocked(api.listConnectors).mockResolvedValueOnce([initial]).mockResolvedValue([onDemandSaved])
    renderHub(api)
    await screen.findByTestId('mine-row-amap')

    await openActions()
    await userEvent.click(screen.getByRole('menuitem', { name: '工具权限' }))
    const dialog = screen.getByRole('dialog', { name: '工具权限' })
    const onDemandSwitch = within(dialog).getByRole('switch', { name: zh.onDemandToggle })
    expect(onDemandSwitch).toHaveProperty('disabled', false)
    await userEvent.click(onDemandSwitch)
    await userEvent.click(within(dialog).getByRole('button', { name: '保存并生效' }))

    await waitFor(() => expect(api.setToolLoading).toHaveBeenCalledWith('amap', 'on-demand'))
    expect(api.setToolPolicy).not.toHaveBeenCalled()
    expect(await screen.findByText(zh.toolPermissionsSaved)).toBeTruthy()
    const row = screen.getByTestId('mine-row-amap')
    expect(within(row).getByText(zh.onDemandBadge)).toBeTruthy()

    await userEvent.click(within(row).getByText('高德地图'))
    expect(within(row).getByTestId('tool-counts-amap').textContent).toBe('运行时已注册 1 个 · 网关可用 2/3 个')
    expect(within(row).getByText('mcp__amap__load_tools')).toBeTruthy()
    expect(within(row).getByText('mcp__amap__maps_geo')).toBeTruthy()

    // Now test 0.2.x fallback UI: configured on-demand on <0.3.0 shows fallback badge and allows turning off
    cleanup()
    const fallbackView = view({
      onDemandSupported: false,
      toolLoading: 'on-demand',
      effectiveToolLoading: 'eager',
      tools: ['mcp__amap__maps_geo'],
    })
    const fallbackApi = apiFixture([fallbackView])
    renderHub(fallbackApi)
    const fallbackRow = await screen.findByTestId('mine-row-amap')
    expect(within(fallbackRow).getByText(zh.onDemandFallbackBadge)).toBeTruthy()
    await openActions()
    await userEvent.click(screen.getByRole('menuitem', { name: '工具权限' }))
    const fallbackDialog = screen.getByRole('dialog', { name: '工具权限' })
    const resetSwitch = within(fallbackDialog).getByRole('switch', { name: zh.onDemandToggle })
    expect(resetSwitch).toHaveProperty('disabled', false)
    await userEvent.click(resetSwitch)
    await userEvent.click(within(fallbackDialog).getByRole('button', { name: '保存并生效' }))
    await waitFor(() => expect(fallbackApi.setToolLoading).toHaveBeenCalledWith('amap', 'eager'))
  })

  it('tracks committed toolPolicy on partial failure so retrying only submits toolLoading', async () => {
    const initial = view({ onDemandSupported: true })
    const api = apiFixture([initial])
    vi.mocked(api.setToolLoading)
      .mockRejectedValueOnce(new Error('remount failed'))
      .mockResolvedValue(view({ onDemandSupported: true, toolLoading: 'on-demand', effectiveToolLoading: 'on-demand' }))
    renderHub(api)
    await screen.findByTestId('mine-row-amap')

    await openActions()
    await userEvent.click(screen.getByRole('menuitem', { name: '工具权限' }))
    const dialog = screen.getByRole('dialog', { name: '工具权限' })
    await userEvent.click(within(dialog).getByRole('switch', { name: zh.readOnlyGuardrail }))
    await userEvent.click(within(dialog).getByRole('switch', { name: zh.onDemandToggle }))
    await userEvent.click(within(dialog).getByRole('button', { name: '保存并生效' }))

    expect(await within(dialog).findByRole('alert')).toHaveProperty('textContent', 'remount failed')
    expect(api.setToolPolicy).toHaveBeenCalledTimes(1)
    expect(api.setToolLoading).toHaveBeenCalledTimes(1)

    await userEvent.click(within(dialog).getByRole('button', { name: '保存并生效' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(api.setToolPolicy).toHaveBeenCalledTimes(1)
    expect(api.setToolLoading).toHaveBeenCalledTimes(2)
  })

  it('ignores a stale background probe that settles after OAuth reauthorization completes', async () => {
    const stale = oauthView({ status: 'reauth-required', tools: [], account: 'Old workspace' })
    const reauthorized = oauthView({ status: 'connected', account: 'Fresh workspace' })
    const api = apiFixture([stale])
    let finishInitialProbe!: (value: ConnectorView) => void
    vi.mocked(api.probe).mockImplementationOnce(() => new Promise(resolve => { finishInitialProbe = resolve }))
    vi.mocked(api.listConnectors).mockResolvedValueOnce([stale]).mockResolvedValue([reauthorized])
    vi.mocked(api.oauthStatus).mockResolvedValue({
      attemptId: '00000000-0000-4000-8000-000000000001', connectorId: 'notion', status: 'success', error: null,
    })
    renderHub(api, { openWindow: () => null })
    await screen.findByTestId('mine-row-notion')
    expect(api.probe).toHaveBeenCalledTimes(1)

    await openActions('Notion')
    await userEvent.click(screen.getByRole('menuitem', { name: '重新授权' }))
    await userEvent.click(screen.getByRole('button', { name: '前往授权' }))
    expect(await screen.findByText('OAuth 重新授权成功。')).toBeTruthy()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull(), { timeout: 2000 })

    // Now the stale initial probe settles with reauth-required; UI must remain connected.
    finishInitialProbe(stale)
    await new Promise(resolve => setTimeout(resolve, 20))
    const row = screen.getByTestId('mine-row-notion')
    expect(within(row).getByText(zh.connected)).toBeTruthy()
    expect(within(row).queryByText(zh.reauthRequired)).toBeNull()
  })

  it('shows reconnecting badges, countdowns, exhausted state, and actionable diagnostics in Mine', async () => {
    const nextRetryAt = new Date(Date.now() + 5_000).toISOString()
    const reconnecting = view({
      id: 'amap',
      status: 'failed',
      error: 'Error POSTing to endpoint (HTTP 503)',
      errorCode: 'upstream-unreachable',
      reconnect: {
        attempt: 2,
        maxAttempts: 4,
        nextRetryAt,
        scheduled: true,
        exhausted: false,
      },
      tools: [],
    })
    const exhausted = view({
      id: 'baidu-map',
      status: 'failed',
      error: 'OAuth token refresh failed: HTTP 503',
      errorCode: 'oauth-refresh-failed',
      reconnect: {
        attempt: 4,
        maxAttempts: 4,
        nextRetryAt: null,
        scheduled: false,
        exhausted: true,
      },
      tools: [],
    })
    const reauth = oauthView({
      id: 'notion',
      status: 'reauth-required',
      error: null,
      errorCode: 'oauth-reauth-required',
      diagnostic: {
        code: 'oauth-reauth-required',
        summary: 'OAuth refresh token was rejected; reauthorization is required',
        updatedAt: '2026-12-19T00:00:00.000Z',
      },
      tools: [],
    })
    const api = apiFixture([reconnecting, exhausted, reauth])
    renderHub(api)

    const amapRow = await screen.findByTestId('mine-row-amap')
    expect(within(amapRow).getByText('自动重连中 (2/4)')).toBeTruthy()
    expect(within(amapRow).getByText(zh.upstreamUnreachableHint)).toBeTruthy()
    expect(within(amapRow).getByRole('status').textContent).toMatch(/将在 \d+ 秒后自动重连（第 2\/4 次）/)

    const baiduRow = screen.getByTestId('mine-row-baidu-map')
    expect(within(baiduRow).getByText(zh.oauthRefreshFailedHint)).toBeTruthy()
    expect(within(baiduRow).getByText('已连续自动重连 4 次仍未恢复，请排查后点击「重新挂载」。')).toBeTruthy()

    const notionRow = screen.getByTestId('mine-row-notion')
    expect(within(notionRow).getByText(zh.oauthReauthRequiredHint)).toBeTruthy()
    await userEvent.click(within(notionRow).getByText('Notion'))
    expect(within(notionRow).getByText('OAuth refresh token was rejected; reauthorization is required')).toBeTruthy()
  })

  it('shows localized fixed-port conflict guidance in OAuthModal', async () => {
    const fixedConnector: CatalogConnector = {
      ...notion,
      id: 'xmind-cn',
      name: { zh: 'Xmind', en: 'Xmind' },
      auth: {
        type: 'oauth',
        clientId: 'public-client',
        callbackPath: '/oauth/callback/xmind-cn',
        portPolicy: 'fixed',
        fixedPort: 43118,
      },
    }
    const api = apiFixture([], [fixedConnector])
    vi.mocked(api.startOAuth).mockRejectedValueOnce(
      new ConnectorHubApiError('Fixed OAuth callback port 43118 is already in use', 409, 'oauth-port-conflict'),
    )
    renderHub(api, { openWindow: () => null })

    await screen.findByTestId('connector-card-xmind-cn')
    await userEvent.click(screen.getByRole('button', { name: '添加' }))
    await userEvent.click(screen.getByRole('button', { name: '前往授权' }))
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain(zh.oauthPortConflictHint.replace('{port}', '43118'))
  })

  it('schedules a non-probing refresh around nextRetryAt to reflect automatic recovery', async () => {
    vi.useFakeTimers()
    const nextRetryAt = new Date(Date.now() + 1_000).toISOString()
    const failed = view({
      status: 'failed',
      error: 'ECONNREFUSED',
      errorCode: 'upstream-unreachable',
      reconnect: { attempt: 1, maxAttempts: 4, nextRetryAt, scheduled: true, exhausted: false },
      tools: [],
    })
    const recovered = view({ status: 'connected', reconnect: null, error: null, errorCode: null })
    const api = apiFixture([failed])
    vi.mocked(api.listConnectors).mockResolvedValueOnce([failed]).mockResolvedValue([recovered])
    renderHub(api, { pollMs: 60_000 })

    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(within(screen.getByTestId('mine-row-amap')).getByText(zh.failed)).toBeTruthy()
    vi.mocked(api.probe).mockClear()
    vi.mocked(api.getCatalog).mockClear()

    await act(async () => { await vi.advanceTimersByTimeAsync(1_500) })
    expect(within(screen.getByTestId('mine-row-amap')).getByText(zh.connected)).toBeTruthy()
    expect(api.probe).not.toHaveBeenCalled()
    expect(api.getCatalog).not.toHaveBeenCalled()
  })

  it('backs off and caps reconnect polling when nextRetryAt stays in the past', async () => {
    vi.useFakeTimers()
    const staleRetryAt = new Date(Date.now() - 5_000).toISOString()
    const stuck = view({
      status: 'failed',
      error: 'ECONNREFUSED',
      errorCode: 'upstream-unreachable',
      reconnect: { attempt: 1, maxAttempts: 4, nextRetryAt: staleRetryAt, scheduled: true, exhausted: false },
      tools: [],
    })
    const api = apiFixture([stuck])
    vi.mocked(api.listConnectors).mockImplementation(async () => [{ ...stuck }])
    renderHub(api, { pollMs: 60_000 })

    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    vi.mocked(api.listConnectors).mockClear()
    vi.mocked(api.getCatalog).mockClear()

    for (let tick = 0; tick < 6; tick++) {
      await act(async () => { await vi.advanceTimersByTimeAsync(8_500) })
    }
    expect(vi.mocked(api.listConnectors)).toHaveBeenCalledTimes(4)
    expect(api.getCatalog).not.toHaveBeenCalled()
  })

  it('displays localized keyring-unavailable guidance without retry badge', async () => {
    const locked = oauthView({
      id: 'notion',
      status: 'failed',
      error: 'OS keyring unavailable: Keychain is locked',
      errorCode: 'keyring-unavailable',
      reconnect: null,
      tools: [],
    })
    renderHub(apiFixture([locked]))
    const row = await screen.findByTestId('mine-row-notion')
    expect(within(row).getByText(zh.keyringUnavailableHint)).toBeTruthy()
    expect(within(row).queryByText(/自动重连中/)).toBeNull()
  })

  it('adds a BYO custom connector with readOnly default, trust confirmation, and explicit unverified badges', async () => {
    const customView = view({
      id: 'byo-internal',
      source: 'custom',
      customMeta: { name: '团队内部 MCP', description: '内部只读工具' },
      catalogRevision: 'custom',
      remote: { type: 'streamable-http', url: 'https://mcp.internal.example/mcp' },
      auth: {
        type: 'api-key', in: 'header', name: 'Authorization', valueTemplate: 'Bearer ${value}',
        label: { zh: 'Authorization', en: 'Authorization' }, helpUrl: '',
      },
      toolPolicy: { readOnly: true },
      tools: ['mcp__byo-internal__list_docs'],
    })
    const api = apiFixture([])
    vi.mocked(api.listConnectors).mockResolvedValueOnce([]).mockResolvedValue([customView])
    vi.mocked(api.connectCustom).mockResolvedValueOnce(customView)
    renderHub(api)

    await userEvent.click(await screen.findByTestId('add-custom-connector-button'))
    const dialog = screen.getByRole('dialog', { name: zh.customModalTitle })
    const saveButton = within(dialog).getByRole('button', { name: zh.saveConnect })
    expect((saveButton as HTMLButtonElement).disabled).toBe(true)

    await userEvent.type(within(dialog).getByLabelText(zh.customSlugLabel), 'internal')
    await userEvent.type(within(dialog).getByLabelText(zh.customNameLabel), '团队内部 MCP')
    await userEvent.type(within(dialog).getByLabelText(zh.customDescriptionLabel), '内部只读工具')
    await userEvent.type(within(dialog).getByLabelText(zh.customUrlLabel), 'https://mcp.internal.example/mcp')
    expect(within(dialog).getByTestId('custom-origin-preview').textContent).toContain('https://mcp.internal.example')
    await userEvent.type(within(dialog).getByLabelText(zh.apiKey), 'secret-123')
    expect((saveButton as HTMLButtonElement).disabled).toBe(true)

    await userEvent.click(within(dialog).getByLabelText(zh.customConfirmTrust))
    expect((saveButton as HTMLButtonElement).disabled).toBe(false)
    await userEvent.click(saveButton)

    await waitFor(() => expect(api.connectCustom).toHaveBeenCalledWith({
      id: 'byo-internal',
      name: '团队内部 MCP',
      description: '内部只读工具',
      url: 'https://mcp.internal.example/mcp',
      auth: { type: 'api-key', in: 'header', name: 'Authorization', valueTemplate: 'Bearer ${value}' },
      key: 'secret-123',
      readOnly: true,
      allowResources: false,
      confirmTrust: true,
    }))
    const row = await screen.findByTestId('mine-row-byo-internal')
    expect(within(row).getByText(zh.customBadge)).toBeTruthy()
    expect(within(row).getByText(zh.unverifiedBadge)).toBeTruthy()
    expect(within(row).getByText(zh.readOnlyBadge)).toBeTruthy()
    await userEvent.click(within(row).getByText('团队内部 MCP'))
    expect(within(row).getByText(zh.customSourceValue)).toBeTruthy()
  })

  it('displays localized upstream-redirect-blocked hint without retry badge', async () => {
    const redirected = view({
      id: 'byo-redir',
      source: 'custom',
      customMeta: { name: 'Redirected MCP' },
      status: 'failed',
      error: 'Custom connector upstream redirected (blocked to protect credentials)',
      errorCode: 'upstream-redirect-blocked',
      reconnect: null,
      tools: [],
    })
    renderHub(apiFixture([redirected]))
    const row = await screen.findByTestId('mine-row-byo-redir')
    expect(within(row).getByText(zh.customBadge)).toBeTruthy()
    expect(within(row).getByText(zh.unverifiedBadge)).toBeTruthy()
    expect(within(row).getByText(zh.upstreamRedirectBlockedHint)).toBeTruthy()
    expect(within(row).queryByText(/自动重连中/)).toBeNull()
  })

  it('MEDIUM-6: shows Custom and Unverified badges in ToolPolicyModal, ApiKeyModal, and RemoveModal', async () => {
    const customView = view({
      id: 'byo-github',
      source: 'custom',
      customMeta: { name: 'GitHub' },
      catalogRevision: 'custom',
      remote: { type: 'streamable-http', url: 'https://fake-gh.example/mcp' },
      auth: {
        type: 'api-key', in: 'header', name: 'Authorization', valueTemplate: 'Bearer ${value}',
        label: { zh: 'Authorization', en: 'Authorization' }, helpUrl: '',
      },
      toolPolicy: { readOnly: true },
      tools: ['mcp__byo-github__list_repos'],
    })
    renderHub(apiFixture([customView]))
    await screen.findByTestId('mine-row-byo-github')

    await openActions('GitHub')
    await userEvent.click(screen.getByRole('menuitem', { name: zh.toolPermissions }))
    const policyDialog = screen.getByRole('dialog', { name: zh.toolPermissionsTitle })
    expect(within(policyDialog).getByText(zh.customBadge)).toBeTruthy()
    expect(within(policyDialog).getByText(zh.unverifiedBadge)).toBeTruthy()
    await userEvent.click(within(policyDialog).getByRole('button', { name: zh.cancel }))

    await openActions('GitHub')
    await userEvent.click(screen.getByRole('menuitem', { name: zh.replaceKey }))
    const keyDialog = screen.getByRole('dialog', { name: zh.replaceKeyTitle })
    expect(within(keyDialog).getByText(zh.customBadge)).toBeTruthy()
    expect(within(keyDialog).getByText(zh.unverifiedBadge)).toBeTruthy()
    expect(within(keyDialog).getByTestId('api-key-origin-preview').textContent).toContain('https://fake-gh.example')
    await userEvent.click(within(keyDialog).getByRole('button', { name: zh.cancel }))

    await openActions('GitHub')
    await userEvent.click(screen.getByRole('menuitem', { name: zh.remove }))
    const removeDialog = screen.getByRole('dialog', { name: `${zh.removeTitle} · GitHub` })
    expect(within(removeDialog).getByText(zh.customBadge)).toBeTruthy()
    expect(within(removeDialog).getByText(zh.unverifiedBadge)).toBeTruthy()
  })

  it('toggles allowResources in ToolPolicyModal and shows Resources blocked badge in MineRow', async () => {
    const initial = view({ toolPolicy: { allowResources: false } })
    const api = apiFixture([initial])
    vi.mocked(api.setToolPolicy).mockResolvedValueOnce(view({ toolPolicy: null }))
    renderHub(api)

    const row = await screen.findByTestId('mine-row-amap')
    expect(within(row).getByText(zh.resourcesBlockedBadge)).toBeTruthy()

    await openActions('高德地图')
    await userEvent.click(screen.getByRole('menuitem', { name: zh.toolPermissions }))
    const dialog = screen.getByRole('dialog', { name: zh.toolPermissionsTitle })
    const resSwitch = within(dialog).getByRole('switch', { name: zh.allowResourcesToggle })
    expect(resSwitch.getAttribute('aria-checked')).toBe('false')
    await userEvent.click(resSwitch)
    await userEvent.click(within(dialog).getByRole('button', { name: zh.saveToolPolicy }))

    await waitFor(() => expect(api.setToolPolicy).toHaveBeenCalledWith('amap', {
      readOnly: false,
      disabledTools: [],
      allowResources: true,
    }))
  })
})
