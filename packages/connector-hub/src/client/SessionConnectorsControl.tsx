import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { Button, Modal, Switch, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import type { LocalizedText } from '../shared/catalog'
import type { SessionConnectorsResponse } from '../shared/session-policy'
import { createConnectorHubApi, type CatalogResponse, type ConnectorHubApi, type SessionConnectorsApi } from './api'
import { ConnectorHubIcon } from './EntryPlacement'
import type { Translate } from './locales'
import {
  ConnectorListIcon,
  ConnectorStatusTag,
  defaultResolveText,
  errorMessage,
  sharedUiStyles,
} from './shared-ui'

export interface SessionConnectorsControlProps {
  sessionId: string
  t: Translate
  api?: Pick<ConnectorHubApi, 'getCatalog'> & SessionConnectorsApi
  resolveText?: (text: LocalizedText) => string
}

/** Session-scoped connector toggles contributed to the DSH composer toolbar (`conversation.input.left`). */
export function SessionConnectorsControl({
  sessionId,
  t,
  api: providedApi,
  resolveText = defaultResolveText,
}: SessionConnectorsControlProps): ReactNode {
  const api = useMemo(() => providedApi ?? createConnectorHubApi(), [providedApi])
  const [open, setOpen] = useState(false)
  const [catalog, setCatalog] = useState<CatalogResponse | null>(null)
  const [state, setState] = useState<SessionConnectorsResponse | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [statusMessage, setStatusMessage] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const loadSeq = useRef(0)
  const latestSessionId = useRef(sessionId)
  const mutationSeq = useRef(0)
  const activeMutation = useRef(0)
  latestSessionId.current = sessionId

  const reload = useCallback(async () => {
    const targetSessionId = sessionId
    const seq = ++loadSeq.current
    try {
      const [nextCatalog, nextState] = await Promise.all([
        api.getCatalog(),
        api.getSessionConnectors(targetSessionId),
      ])
      if (seq !== loadSeq.current || latestSessionId.current !== targetSessionId) return
      setCatalog(nextCatalog)
      setState(nextState)
      setError(null)
    } catch (cause) {
      if (seq !== loadSeq.current || latestSessionId.current !== targetSessionId) return
      setError(errorMessage(cause))
    }
  }, [api, sessionId])

  useEffect(() => {
    loadSeq.current += 1
    mutationSeq.current += 1
    activeMutation.current = 0
    setOpen(false)
    setState(null)
    setBusyId(null)
    setStatusMessage(null)
    setError(null)
    void reload()
  }, [reload])

  useEffect(() => {
    if (open) void reload()
  }, [open, reload])

  useEffect(() => {
    if (typeof window === 'undefined') return
    const handleFocus = () => {
      if (activeMutation.current === 0) void reload()
    }
    window.addEventListener('focus', handleFocus)
    return () => window.removeEventListener('focus', handleFocus)
  }, [reload])

  if (state === null || state.sessionId !== sessionId || state.connectors.length === 0) return null

  const globallyEnabled = state.connectors.filter(item => item.globallyEnabled)
  const activeCount = globallyEnabled.filter(item => item.enabledInSession).length
  const totalCount = globallyEnabled.length
  const hasSelectiveMute = totalCount > 0 && activeCount < totalCount
  const label = t('sessionConnectorsCount')
    .replace('{active}', String(activeCount))
    .replace('{total}', String(totalCount))

  async function toggleConnector(id: string, displayName: string, enabled: boolean): Promise<void> {
    const targetSessionId = sessionId
    const seq = ++loadSeq.current
    const myMutation = ++mutationSeq.current
    activeMutation.current = myMutation
    setBusyId(id)
    setError(null)
    setStatusMessage(null)
    try {
      const next = await api.setSessionConnector(targetSessionId, id, enabled)
      if (latestSessionId.current !== targetSessionId || seq !== loadSeq.current) return
      setState(next)
      setStatusMessage(t(enabled ? 'sessionConnectorToggledOn' : 'sessionConnectorToggledOff')
        .replace('{name}', displayName))
    } catch (cause) {
      if (latestSessionId.current !== targetSessionId || seq !== loadSeq.current) return
      setError(errorMessage(cause))
    } finally {
      if (activeMutation.current === myMutation) {
        activeMutation.current = 0
        if (latestSessionId.current === targetSessionId) setBusyId(null)
      }
    }
  }

  return (
    <>
      <button
        type="button"
        data-testid="session-connectors-trigger"
        aria-label={label}
        aria-haspopup="dialog"
        aria-expanded={open}
        style={{
          ...styles.trigger,
          ...(hasSelectiveMute ? styles.triggerFiltered : {}),
        }}
        onClick={() => setOpen(true)}
      >
        <ConnectorHubIcon size={14} />
        <span>{label}</span>
      </button>

      {open && (
        <Modal
          open
          onClose={() => { if (busyId === null) setOpen(false) }}
          title={t('sessionConnectorsTitle')}
          description={t('sessionConnectorsDescription')}
          closeLabel={t('close')}
          footer={(
            <div style={styles.footer}>
              <Button variant="primary" disabled={busyId !== null} onClick={() => setOpen(false)}>
                {t('close')}
              </Button>
            </div>
          )}
        >
          <div style={styles.body}>
            {state.inheritedFrom && (
              <div role="status" style={styles.notice}>
                {t('sessionConnectorsInherited').replace('{id}', state.inheritedFrom)}
              </div>
            )}
            {statusMessage && (
              <div role="status" style={styles.notice}>{statusMessage}</div>
            )}
            {error && (
              <div role="alert" style={sharedUiStyles.error}>{error}</div>
            )}
            {state.connectors.length === 0 ? (
              <p style={sharedUiStyles.muted}>{t('sessionConnectorsEmpty')}</p>
            ) : (
              <div style={styles.list}>
                {state.connectors.map(item => {
                  const isCustom = item.source === 'custom'
                  const catalogItem = isCustom ? undefined : catalog?.catalog.connectors.find(c => c.id === item.id)
                  const name = isCustom
                    ? (item.customName ?? item.id)
                    : (catalogItem ? resolveText(catalogItem.name) : item.id)
                  const runtimeCount = item.runtimeToolCount ?? item.tools.length
                  const gatewayCount = item.gatewayToolCount ?? item.availableToolCount
                  const isOnDemand = item.effectiveToolLoading === 'on-demand'
                  const toolCountLabel = !item.globallyEnabled
                    ? t('sessionConnectorGloballyDisabled')
                    : isOnDemand
                      ? t(gatewayCount === 1 ? 'sessionConnectorOnDemandOne' : 'sessionConnectorOnDemandCount')
                        .replace('{gateway}', String(gatewayCount))
                        .replace('{runtime}', String(runtimeCount))
                      : gatewayCount === 1
                        ? t('sessionConnectorToolOne')
                        : t('sessionConnectorToolsCount').replace('{count}', String(gatewayCount))
                  return (
                    <div
                      key={item.id}
                      style={styles.row}
                      data-testid={`session-connector-row-${item.id}`}
                    >
                      <ConnectorListIcon catalogItem={catalogItem} name={name} />
                      <div style={sharedUiStyles.grow}>
                        <div style={styles.rowTitle}>
                          <strong>{name}</strong>
                          <ConnectorStatusTag status={item.status} t={t} />
                          {isCustom && <Tag tone="warning">{t('customBadge')}</Tag>}
                          {isCustom && <Tag tone="danger">{t('unverifiedBadge')}</Tag>}
                          {isOnDemand && <Tag tone="info">{t('onDemandBadge')}</Tag>}
                          {item.toolPolicy?.readOnly && <Tag tone="info">{t('readOnlyBadge')}</Tag>}
                          {item.toolPolicy?.allowResources === false && <Tag tone="neutral">{t('resourcesBlockedBadge')}</Tag>}
                        </div>
                        <div style={sharedUiStyles.hint}>{toolCountLabel}</div>
                      </div>
                      <Switch
                        checked={item.globallyEnabled && item.enabledInSession}
                        disabled={busyId !== null || !item.globallyEnabled}
                        label={name}
                        onChange={enabled => { void toggleConnector(item.id, name, enabled) }}
                      />
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        </Modal>
      )}
    </>
  )
}

const styles = {
  trigger: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 5,
    height: 28,
    padding: '0 8px',
    border: 'none',
    borderRadius: 'var(--dsw-radius-sm, 6px)',
    background: 'transparent',
    color: 'var(--dsw-alias-label-secondary)',
    fontSize: 13,
    fontWeight: 500,
    lineHeight: '20px',
    cursor: 'pointer',
    whiteSpace: 'nowrap',
  },
  triggerFiltered: {
    background: 'var(--dsw-alias-state-business-tertiary)',
    color: 'var(--dsw-alias-state-business-primary)',
  },
  body: {
    display: 'flex',
    flexDirection: 'column',
    gap: 10,
  },
  notice: {
    padding: '8px 10px',
    border: '1px solid var(--dsw-alias-border-l3)',
    borderRadius: 8,
    color: 'var(--dsw-alias-label-secondary)',
    fontSize: 13,
  },
  list: {
    display: 'flex',
    flexDirection: 'column',
    gap: 8,
    maxHeight: 340,
    overflowY: 'auto',
  },
  row: {
    display: 'flex',
    alignItems: 'center',
    gap: 10,
    padding: '8px 10px',
    border: '1px solid var(--dsw-alias-border-l3)',
    borderRadius: 8,
  },
  rowTitle: {
    display: 'flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 6,
  },
  footer: {
    display: 'flex',
    justifyContent: 'flex-end',
    gap: 8,
  },
} satisfies Record<string, CSSProperties>
