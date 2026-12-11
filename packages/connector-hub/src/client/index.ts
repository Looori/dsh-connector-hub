import type { Context } from '@deepseek-ai/cordis'
import { createElement, type ReactNode } from 'react'
import type { LocalizedText } from '../shared/catalog'
import { DEFAULT_ENTRY_PLACEMENT, type EntryPlacement } from '../shared/entry-placement'
import { createConnectorHubApi } from './api'
import { ConnectorHub } from './ConnectorHub'
import { ConnectorHubIcon, ConnectorHubPanel, EntryPlacementSettings, type EntryPlacementState } from './EntryPlacement'
import { en, zh, type Translate } from './locales'
import { SessionConnectorsControl } from './SessionConnectorsControl'

const NS = 'connectorHub'
const ID = 'connector-hub'
const PACKAGE_NAME = 'dsh-connector-hub'

interface ClientContext {
  effect(execute: () => unknown, label?: string): unknown
  locale: {
    register(ns: string, dicts: Record<string, Record<string, string>>): () => void
    bind(ns: string): Translate
    resolveText(text: LocalizedText): string
  }
  slots: {
    inject(name: string, register: () => () => void): () => void
    register<P>(spec: Record<string, unknown>, component: (props: P) => ReactNode): () => void
  }
}

export const inject = ['slots', 'locale']

export function apply(ctx: Context): void {
  const client = ctx as unknown as ClientContext
  client.effect(() => client.locale.register(NS, { zh, en }), 'connector-hub: dictionaries')
  const t = client.locale.bind(NS)
  const api = createConnectorHubApi()
  const resolveText = (text: LocalizedText) => client.locale.resolveText(text)
  const label = () => t('title')
  let state: EntryPlacementState = { placement: null, saving: false }
  let unregisterEntry: (() => void) | undefined
  let disposed = false
  const listeners = new Set<() => void>()
  const getSnapshot = () => state
  const subscribe = (listener: () => void) => {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  }

  function updateState(next: EntryPlacementState): void {
    state = next
    for (const listener of listeners) listener()
  }

  function activate(placement: EntryPlacement): void {
    if (disposed || placement === state.placement) return
    unregisterEntry?.()

    if (placement === 'sidebar') {
      const removePanel = client.slots.inject('main', () => client.slots.register(
        { name: 'main', key: ID, locale: NS },
        (props: { t: Translate }) => createElement(ConnectorHubPanel, { t: props.t, api, resolveText }),
      ))
      const removeButton = client.slots.inject('sidebar.panellist', () => client.slots.register(
        { name: 'sidebar.panellist', id: ID, order: 5, label, locale: NS },
        ConnectorHubIcon,
      ))
      unregisterEntry = () => { removeButton(); removePanel() }
    } else {
      unregisterEntry = client.slots.inject('plugins.tab', () => client.slots.register(
        { name: 'plugins.tab', id: ID, label, locale: NS },
        (props: { t: Translate }) => createElement(ConnectorHub, { t: props.t, api, resolveText }),
      ))
    }

    updateState({ ...state, placement })
  }

  async function save(placement: EntryPlacement): Promise<void> {
    if (state.saving || placement === state.placement) return
    updateState({ ...state, saving: true })
    try {
      const saved = await api.saveEntryPlacement(placement)
      activate(saved.placement)
    } finally {
      if (!disposed) updateState({ ...state, saving: false })
    }
  }

  client.effect(() => client.slots.inject('plugins.bundle.config', () => client.slots.register(
    { name: 'plugins.bundle.config', key: PACKAGE_NAME, locale: NS },
    (props: { t: Translate }) => createElement(EntryPlacementSettings, {
      t: props.t, getSnapshot, subscribe, save,
    }),
  )), 'connector-hub: entry-placement')

  client.effect(() => client.slots.inject('conversation.input.left', () => client.slots.register(
    { name: 'conversation.input.left', id: ID, locale: NS },
    (props: { t: Translate, sessionId?: string }) => props.sessionId
      ? createElement(SessionConnectorsControl, {
        sessionId: props.sessionId,
        t: props.t,
        api,
        resolveText,
      })
      : null,
  )), 'connector-hub: session-connectors')

  client.effect(() => {
    const controller = new AbortController()
    void api.getEntryPlacement(controller.signal).then(
      result => activate(result.placement),
      () => activate(DEFAULT_ENTRY_PLACEMENT),
    )
    return () => {
      disposed = true
      controller.abort()
      unregisterEntry?.()
    }
  }, 'connector-hub: navigation')
}
