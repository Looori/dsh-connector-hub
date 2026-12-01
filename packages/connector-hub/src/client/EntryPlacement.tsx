import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import { useState, useSyncExternalStore, type ReactNode } from 'react'
import type { EntryPlacement } from '../shared/entry-placement'
import { ConnectorHub, type ConnectorHubProps } from './ConnectorHub'
import type { Translate } from './locales'

export interface EntryPlacementState {
  placement: EntryPlacement | null
  saving: boolean
}

interface EntryPlacementSettingsProps {
  t: Translate
  getSnapshot: () => EntryPlacementState
  subscribe: (listener: () => void) => () => void
  save: (placement: EntryPlacement) => Promise<void>
}

export function EntryPlacementSettings({ t, getSnapshot, subscribe, save }: EntryPlacementSettingsProps): ReactNode {
  const { placement, saving } = useSyncExternalStore(subscribe, getSnapshot)
  const [draft, setDraft] = useState<EntryPlacement | null>(null)
  const [result, setResult] = useState<'saved' | 'error' | null>(null)
  const selected = draft ?? placement

  async function submit(): Promise<void> {
    if (selected === null || selected === placement || saving) return
    setResult(null)
    try {
      await save(selected)
      setDraft(null)
      setResult('saved')
    } catch {
      setResult('error')
    }
  }

  return (
    <form onSubmit={event => { event.preventDefault(); void submit() }}
      style={{ display: 'grid', gap: 12, justifyItems: 'start' }}>
      <fieldset disabled={placement === null || saving} style={{ border: 0, padding: 0, margin: 0 }}>
        <legend style={{ fontWeight: 600, marginBottom: 8, padding: 0 }}>{t('entryPlacement')}</legend>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 16 }}>
          {(['plugins', 'sidebar'] as const).map(option => (
            <label key={option} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <input
                type="radio"
                name="connector-hub-entry-placement"
                checked={selected === option}
                onChange={() => { setDraft(option); setResult(null) }}
              />
              {t(option === 'plugins' ? 'entryPlugins' : 'entrySidebar')}
            </label>
          ))}
        </div>
      </fieldset>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
        <Button type="submit" size="sm" variant="primary" disabled={selected === placement || saving}>
          {t(saving ? 'entrySaving' : 'entrySave')}
        </Button>
        {result === 'saved' && <span role="status">{t('entrySaved')}</span>}
        {result === 'error' && <span role="alert">{t('entrySaveError')}</span>}
      </div>
    </form>
  )
}

export function ConnectorHubPanel(props: ConnectorHubProps): ReactNode {
  return (
    <div style={{ flex: 1, minHeight: 0, overflow: 'auto' }}>
      <div style={{ maxWidth: 960, margin: '0 auto', padding: '0 clamp(0px, 2vw, 28px) 28px' }}>
        <h1 style={{
          margin: 0,
          padding: 'calc(28px + var(--dsh-frame-top-clearance, 0px)) 20px 0',
          color: 'var(--dsw-alias-label-primary)',
          fontSize: 20,
          lineHeight: '28px',
          fontWeight: 500,
        }}>{props.t('title')}</h1>
        <ConnectorHub {...props} />
      </div>
    </div>
  )
}

export function ConnectorHubIcon({ size }: { size: number }): ReactNode {
  return (
    <svg aria-hidden="true" viewBox="0 0 16 16" width={size} height={size} fill="none" stroke="currentColor"
      strokeWidth="1.3" strokeLinecap="round">
      <path d="m4 4 2.5 2.5m3 0L12 4m0 8L9.5 9.5m-3 0L4 12" />
      <circle cx="8" cy="8" r="2.1" />
      <circle cx="3" cy="3" r="1.4" />
      <circle cx="13" cy="3" r="1.4" />
      <circle cx="3" cy="13" r="1.4" />
      <circle cx="13" cy="13" r="1.4" />
    </svg>
  )
}
