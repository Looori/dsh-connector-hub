import type { CSSProperties, ReactNode } from 'react'
import { StateDot, Tag, type StateDotState, type TagTone } from '@deepseek-ai/dsh-client-ui-primitives'
import type { CatalogConnector, LocalizedText } from '../shared/catalog'
import type { ConnectorStatus } from '../shared/status'
import type { LocaleKey, Translate } from './locales'

export const rowIconSize = 'calc(16px + var(--dsh-content-font-delta, 0px))'

export function ConnectorStatusTag({ status, t }: { status: ConnectorStatus, t: Translate }): ReactNode {
  const states: Record<ConnectorStatus, StateDotState> = {
    connected: 'done', connecting: 'ongoing', failed: 'error', 'reauth-required': 'warning', disabled: 'idle',
  }
  const tones: Record<ConnectorStatus, TagTone> = {
    connected: 'success', connecting: 'warning', failed: 'danger', 'reauth-required': 'warning', disabled: 'neutral',
  }
  const keys: Record<ConnectorStatus, LocaleKey> = {
    connected: 'connected', connecting: 'connecting', failed: 'failed', 'reauth-required': 'reauthRequired', disabled: 'disabled',
  }
  return <Tag tone={tones[status]}><StateDot state={states[status]} /> {t(keys[status])}</Tag>
}

export function ConnectorListIcon({ catalogItem, name }: { catalogItem?: CatalogConnector, name: string }): ReactNode {
  return catalogItem
    ? <img src={catalogItem.icon} alt="" style={sharedUiStyles.rowIcon} />
    : <span style={sharedUiStyles.fallbackIcon} aria-hidden="true">{name.slice(0, 1).toUpperCase()}</span>
}

export function defaultResolveText(text: LocalizedText): string {
  return typeof navigator !== 'undefined' && navigator.language.toLowerCase().startsWith('zh') ? text.zh : text.en
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export const sharedUiStyles = {
  grow: { flex: 1, minWidth: 0 },
  hint: { color: 'var(--dsw-alias-label-tertiary)', fontSize: 12 },
  muted: { color: 'var(--dsw-alias-label-secondary)', margin: 0 },
  error: { color: 'var(--dsw-alias-state-error-primary)', whiteSpace: 'pre-wrap' },
  rowIcon: { width: rowIconSize, height: rowIconSize, display: 'block', objectFit: 'contain' },
  fallbackIcon: {
    width: rowIconSize, height: rowIconSize, boxSizing: 'border-box',
    display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
    border: '1px solid var(--dsw-alias-border-l4)', borderRadius: 4,
    fontSize: 'var(--dsh-content-font-size-secondary, 13px)', lineHeight: 1,
  },
} satisfies Record<string, CSSProperties>
