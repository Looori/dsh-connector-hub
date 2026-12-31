// @vitest-environment jsdom

import { createElement } from 'react'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionConnectorsControl } from './SessionConnectorsControl'
import { en, type LocaleKey } from './locales'
import type { CatalogResponse, ConnectorHubApi, SessionConnectorsApi } from './api'
import type { SessionConnectorsResponse } from '../shared/session-policy'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  Button: ({ children, variant, size, ...props }: any) => createElement('button', props, children),
  Modal: ({ open, title, description, children, footer, closeLabel, onClose }: any) => open
    ? createElement('div', { role: 'dialog', 'aria-label': title },
      createElement('button', { onClick: onClose }, closeLabel), description, children, footer)
    : null,
  StateDot: () => createElement('span'),
  Switch: ({ checked, onChange, label, disabled }: any) => createElement('button', {
    role: 'switch', 'aria-label': label, 'aria-checked': checked, disabled,
    onClick: () => onChange(!checked),
  }),
  Tag: ({ children }: any) => createElement('span', null, children),
}))

afterEach(() => {
  cleanup()
})

const t = (key: LocaleKey) => en[key]

function createMockApi(initial: SessionConnectorsResponse) {
  let state = structuredClone(initial)
  const catalog: CatalogResponse = {
    catalog: {
      schemaVersion: 1,
      revision: 'test.1',
      connectors: [
        {
          id: 'amap',
          name: { zh: '高德地图', en: 'Amap' },
          description: { zh: '地图', en: 'Maps' },
          icon: 'data:image/svg+xml;base64,AA==',
          homepage: 'https://lbs.amap.com',
          publisher: 'Amap',
          official: true,
          remote: { type: 'streamable-http', url: 'https://mcp.amap.com/mcp' },
          auth: {
            type: 'api-key', in: 'query', name: 'key',
            label: { zh: 'Key', en: 'Key' }, helpUrl: 'https://lbs.amap.com',
          },
        },
        {
          id: 'github',
          name: { zh: 'GitHub', en: 'GitHub' },
          description: { zh: '代码', en: 'Code' },
          icon: 'data:image/svg+xml;base64,AA==',
          homepage: 'https://github.com',
          publisher: 'GitHub',
          official: true,
          remote: { type: 'streamable-http', url: 'https://api.githubcopilot.com/mcp/' },
          auth: {
            type: 'api-key', in: 'header', name: 'Authorization',
            label: { zh: 'PAT', en: 'PAT' }, helpUrl: 'https://github.com',
          },
        },
      ],
    },
    source: 'network',
    fetchedAt: '2026-12-12T00:00:00.000Z',
    stale: false,
    error: null,
    updates: [],
  }

  const api: Pick<ConnectorHubApi, 'getCatalog'> & SessionConnectorsApi = {
    getCatalog: vi.fn().mockResolvedValue(catalog),
    getSessionConnectors: vi.fn().mockImplementation(async () => structuredClone(state)),
    setSessionConnector: vi.fn().mockImplementation(async (_sessionId, id, enabled) => {
      state = {
        ...state,
        inheritedFrom: null,
        connectors: state.connectors.map(item => (
          item.id === id ? { ...item, enabledInSession: enabled } : item
        )),
      }
      return structuredClone(state)
    }),
  }
  return api
}

describe('SessionConnectorsControl', () => {
  it('stays hidden when no connectors are added', async () => {
    const api = createMockApi({ sessionId: 's1', inheritedFrom: null, connectors: [], liveTools: null })
    const { container } = render(createElement(SessionConnectorsControl, { sessionId: 's1', t, api }))
    await waitFor(() => expect(api.getSessionConnectors).toHaveBeenCalledWith('s1'))
    expect(container.firstChild).toBeNull()
  })

  it('displays session count and toggles individual connectors with inherited/global states', async () => {
    const user = userEvent.setup()
    const api = createMockApi({
      sessionId: 's1',
      inheritedFrom: 'parent-1',
      liveTools: ['mcp__amap__weather'],
      connectors: [
        {
          id: 'amap',
          enabledInSession: true,
          globallyEnabled: true,
          status: 'connected',
          toolPolicy: { readOnly: true },
          tools: ['mcp__amap__weather'],
          availableToolCount: 1,
        },
        {
          id: 'github',
          enabledInSession: true,
          globallyEnabled: false,
          status: 'disabled',
          toolPolicy: null,
          tools: [],
          availableToolCount: 0,
        },
      ],
    })

    render(createElement(SessionConnectorsControl, {
      sessionId: 's1', t, api, resolveText: text => text.en,
    }))

    const trigger = await screen.findByTestId('session-connectors-trigger')
    expect(trigger.textContent).toContain('Connectors 1/1')

    await user.click(trigger)
    const dialog = screen.getByRole('dialog', { name: 'Session connectors' })
    expect(dialog.textContent).toContain('Inherited from parent session parent-1')
    expect(dialog.textContent).toContain('Disabled globally')
    expect(dialog.textContent).toContain('Read-only')

    const githubSwitch = screen.getByRole('switch', { name: 'GitHub' })
    expect((githubSwitch as HTMLButtonElement).disabled).toBe(true)

    const amapSwitch = screen.getByRole('switch', { name: 'Amap' })
    await user.click(amapSwitch)
    expect(api.setSessionConnector).toHaveBeenCalledWith('s1', 'amap', false)
    await waitFor(() => expect(trigger.textContent).toContain('Connectors 0/1'))
    expect(screen.getByText('Disabled “Amap” in this session.')).toBeTruthy()
  })

  it('surfaces errors without crashing when toggling fails', async () => {
    const user = userEvent.setup()
    const api = createMockApi({
      sessionId: 's1',
      inheritedFrom: null,
      liveTools: null,
      connectors: [{
        id: 'amap',
        enabledInSession: true,
        globallyEnabled: true,
        status: 'connected',
        toolPolicy: null,
        tools: ['mcp__amap__weather'],
        availableToolCount: 1,
      }],
    })
    ;(api.setSessionConnector as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('save failed'))

    render(createElement(SessionConnectorsControl, {
      sessionId: 's1', t, api, resolveText: text => text.en,
    }))

    await user.click(await screen.findByTestId('session-connectors-trigger'))
    await user.click(screen.getByRole('switch', { name: 'Amap' }))
    expect((await screen.findByRole('alert')).textContent).toBe('save failed')
  })

  it('ignores in-flight toggles and stale reloads across rapid session switches', async () => {
    const user = userEvent.setup()
    let resolveS1Toggle!: (value: SessionConnectorsResponse) => void
    let resolveStaleFocusReload!: (value: SessionConnectorsResponse) => void
    let s1LoadCount = 0

    const s1Response: SessionConnectorsResponse = {
      sessionId: 's1',
      inheritedFrom: null,
      liveTools: ['mcp__amap__weather'],
      connectors: [{
        id: 'amap',
        enabledInSession: true,
        globallyEnabled: true,
        status: 'connected',
        toolPolicy: null,
        tools: ['mcp__amap__weather'],
        availableToolCount: 1,
      }],
    }
    const s2Response: SessionConnectorsResponse = {
      sessionId: 's2',
      inheritedFrom: null,
      liveTools: ['mcp__github__list_issues'],
      connectors: [{
        id: 'github',
        enabledInSession: true,
        globallyEnabled: true,
        status: 'connected',
        toolPolicy: null,
        tools: ['mcp__github__list_issues'],
        availableToolCount: 1,
      }],
    }

    const base = createMockApi(s1Response)
    const api: Pick<ConnectorHubApi, 'getCatalog'> & SessionConnectorsApi = {
      getCatalog: base.getCatalog,
      getSessionConnectors: vi.fn().mockImplementation(async (id: string) => {
        if (id === 's2') return structuredClone(s2Response)
        s1LoadCount += 1
        if (s1LoadCount === 3) {
          return await new Promise<SessionConnectorsResponse>(resolve => {
            resolveStaleFocusReload = resolve
          })
        }
        return structuredClone(s1Response)
      }),
      setSessionConnector: vi.fn().mockImplementation(async () => {
        return await new Promise<SessionConnectorsResponse>(resolve => {
          resolveS1Toggle = resolve
        })
      }),
    }

    const { rerender } = render(createElement(SessionConnectorsControl, {
      sessionId: 's1', t, api, resolveText: text => text.en,
    }))
    await user.click(await screen.findByTestId('session-connectors-trigger'))

    // Trigger a slow background reload (seq = 2 on focus) then immediately toggle in s1
    window.dispatchEvent(new Event('focus'))
    await user.click(screen.getByRole('switch', { name: 'Amap' }))

    // Switch to s2 before either s1 call settles
    rerender(createElement(SessionConnectorsControl, {
      sessionId: 's2', t, api, resolveText: text => text.en,
    }))
    await waitFor(() => expect(screen.getByTestId('session-connectors-trigger').textContent).toContain('Connectors 1/1'))

    // Resolve stale s1 promises out of order — s2 view must stay intact and clean
    resolveStaleFocusReload(structuredClone(s1Response))
    resolveS1Toggle({
      ...s1Response,
      connectors: [{ ...s1Response.connectors[0], enabledInSession: false }],
    })

    await user.click(screen.getByTestId('session-connectors-trigger'))
    expect(screen.getByTestId('session-connector-row-github')).toBeTruthy()
    expect(screen.queryByTestId('session-connector-row-amap')).toBeNull()
  })

  it('keeps activeMutation and busyId isolated across A->B focus reload and A->B->A re-entry', async () => {
    const user = userEvent.setup()
    const resolvers: Array<(value: SessionConnectorsResponse) => void> = []

    const makeState = (id: 's1' | 's2', enabled = true): SessionConnectorsResponse => ({
      sessionId: id,
      inheritedFrom: null,
      liveTools: ['mcp__amap__weather'],
      connectors: [{
        id: 'amap',
        enabledInSession: enabled,
        globallyEnabled: true,
        status: 'connected',
        toolPolicy: null,
        tools: ['mcp__amap__weather'],
        availableToolCount: 1,
      }],
    })

    const base = createMockApi(makeState('s1'))
    const getMock = vi.fn().mockImplementation(async (id: string) => makeState(id as 's1' | 's2'))
    const setMock = vi.fn().mockImplementation(async () => await new Promise<SessionConnectorsResponse>(resolve => {
      resolvers.push(resolve)
    }))
    const api: Pick<ConnectorHubApi, 'getCatalog'> & SessionConnectorsApi = {
      getCatalog: base.getCatalog,
      getSessionConnectors: getMock,
      setSessionConnector: setMock,
    }

    const { rerender } = render(createElement(SessionConnectorsControl, {
      sessionId: 's1', t, api, resolveText: text => text.en,
    }))
    await user.click(await screen.findByTestId('session-connectors-trigger'))
    await user.click(screen.getByRole('switch', { name: 'Amap' })) // resolvers[0]: abandoned s1 toggle

    // Switch to s2, start a second toggle in s2, then let abandoned s1 settle
    rerender(createElement(SessionConnectorsControl, {
      sessionId: 's2', t, api, resolveText: text => text.en,
    }))
    await user.click(await screen.findByTestId('session-connectors-trigger'))
    await user.click(screen.getByRole('switch', { name: 'Amap' })) // resolvers[1]: active s2 toggle

    const getCallsBefore = getMock.mock.calls.length
    resolvers[0](makeState('s1', false)) // abandoned s1 finally MUST NOT clear activeMutation for s2
    await Promise.resolve()

    // A focus event during active s2 mutation must still be suppressed rather than bumping loadSeq
    window.dispatchEvent(new Event('focus'))
    expect(getMock.mock.calls.length).toBe(getCallsBefore)

    // Resolving active s2 toggle succeeds cleanly without being dropped
    resolvers[1](makeState('s2', false))
    await waitFor(() => expect(screen.getByText('Disabled “Amap” in this session.')).toBeTruthy())

    // Now test A -> B -> A busyId isolation
    await user.click(screen.getByRole('switch', { name: 'Amap' })) // resolvers[2]: abandoned s2 toggle
    rerender(createElement(SessionConnectorsControl, {
      sessionId: 's1', t, api, resolveText: text => text.en,
    }))
    rerender(createElement(SessionConnectorsControl, {
      sessionId: 's2', t, api, resolveText: text => text.en,
    }))
    await user.click(await screen.findByTestId('session-connectors-trigger'))
    await user.click(screen.getByRole('switch', { name: 'Amap' })) // resolvers[3]: new active s2 toggle
    const s2Switch = screen.getByRole('switch', { name: 'Amap' }) as HTMLButtonElement
    expect(s2Switch.disabled).toBe(true)

    // Abandoned resolvers[2] from same sessionId 's2' settles -> new toggle MUST stay busy until resolvers[3]
    resolvers[2](makeState('s2', true))
    await Promise.resolve()
    expect((screen.getByRole('switch', { name: 'Amap' }) as HTMLButtonElement).disabled).toBe(true)

    resolvers[3](makeState('s2', false))
    await waitFor(() => expect((screen.getByRole('switch', { name: 'Amap' }) as HTMLButtonElement).disabled).toBe(false))
  })

  it('shows On-demand tag and accurate gateway-vs-runtime tool counts', async () => {
    const user = userEvent.setup()
    const api = createMockApi({
      sessionId: 's-od',
      inheritedFrom: null,
      liveTools: ['mcp__amap__load_tools'],
      connectors: [{
        id: 'amap',
        enabledInSession: true,
        globallyEnabled: true,
        status: 'connected',
        toolPolicy: { readOnly: true },
        toolLoading: 'on-demand',
        effectiveToolLoading: 'on-demand',
        tools: ['mcp__amap__load_tools'],
        availableToolCount: 12,
        runtimeToolCount: 1,
        gatewayToolCount: 12,
      }],
    })
    render(createElement(SessionConnectorsControl, {
      sessionId: 's-od', t, api, resolveText: text => text.en,
    }))
    await user.click(await screen.findByTestId('session-connectors-trigger'))
    const row = screen.getByTestId('session-connector-row-amap')
    expect(row.textContent).toContain('On-demand')
    expect(row.textContent).toContain('12 tools (on-demand · 1 loader)')
  })

  it('shows Custom and Unverified trust badges for BYO connectors', async () => {
    const user = userEvent.setup()
    const api = createMockApi({
      sessionId: 's-byo',
      inheritedFrom: null,
      liveTools: ['mcp__byo-team__list_docs'],
      connectors: [{
        id: 'byo-team',
        source: 'custom',
        customName: 'Team Internal MCP',
        enabledInSession: true,
        globallyEnabled: true,
        status: 'connected',
        toolPolicy: { readOnly: true, allowResources: false },
        tools: ['mcp__byo-team__list_docs'],
        availableToolCount: 1,
      }],
    })
    render(createElement(SessionConnectorsControl, {
      sessionId: 's-byo', t, api, resolveText: text => text.en,
    }))
    await user.click(await screen.findByTestId('session-connectors-trigger'))
    const row = screen.getByTestId('session-connector-row-byo-team')
    expect(row.textContent).toContain('Team Internal MCP')
    expect(row.textContent).toContain('Custom')
    expect(row.textContent).toContain('Unverified')
    expect(row.textContent).toContain('Read-only')
    expect(row.textContent).toContain('Resources blocked')
  })
})
