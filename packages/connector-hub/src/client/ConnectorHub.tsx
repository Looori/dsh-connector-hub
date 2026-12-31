import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import {
  Button,
  DisclosureRow,
  Input,
  Menu,
  Modal,
  SegmentedTabs,
  Switch,
  Tag,
  Toast,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { ApiKeyAuth, CatalogConnector, LocalizedText } from '../shared/catalog'
import type { ToolLoadingMode } from '../shared/config'
import {
  CUSTOM_CONNECTOR_PREFIX,
  isSafeHttpsUrl,
  isValidCustomConnectorId,
  previewOrigin,
  type ConnectorSource,
  type CustomConnectorAuthInput,
} from '../shared/custom-connector'
import type { ConnectorView } from '../host/service'
import { ConnectorHubApiError, createConnectorHubApi, type CatalogResponse, type ConnectorHubApi } from './api'
import type { LocaleKey, Translate } from './locales'
import {
  ConnectorListIcon,
  ConnectorStatusTag,
  defaultResolveText,
  errorMessage,
  sharedUiStyles,
} from './shared-ui'

const DEFAULT_POLL_MS = 60_000
const OAUTH_POLL_MS = 500
const OAUTH_SUCCESS_CLOSE_MS = 900
const ISSUES_URL = 'https://github.com/Looori/dsh-connector-hub/issues'

type Page = 'mine' | 'discover'
type KeyMode = 'add' | 'replace'

interface AuthorizationTarget {
  connector: CatalogConnector
  mode: KeyMode
  source?: ConnectorSource
  origin?: string | null
  applyCatalogUpdate?: boolean
}

interface CatalogUpdateTarget {
  connector: ConnectorView
  catalogItem: CatalogConnector
}

export interface ConnectorHubProps {
  t: Translate
  api?: ConnectorHubApi
  resolveText?: (text: LocalizedText) => string
  pollMs?: number
  oauthPollMs?: number
  openWindow?: (url: string, target?: string, features?: string) => Window | null
  copyText?: (text: string) => Promise<void>
}

/** The two-page connector UI. Credentials are passed to Host and never retained by this component. */
export function ConnectorHub({
  t,
  api: providedApi,
  resolveText = defaultResolveText,
  pollMs = DEFAULT_POLL_MS,
  oauthPollMs = OAUTH_POLL_MS,
  openWindow,
  copyText,
}: ConnectorHubProps): ReactNode {
  const api = useMemo(() => providedApi ?? createConnectorHubApi(), [providedApi])
  const [catalog, setCatalog] = useState<CatalogResponse | null>(null)
  const [connectors, setConnectors] = useState<ConnectorView[] | null>(null)
  const [page, setPage] = useState<Page | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [catalogBusy, setCatalogBusy] = useState(false)
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set())
  const [menuId, setMenuId] = useState<string | null>(null)
  const [keyTarget, setKeyTarget] = useState<AuthorizationTarget | null>(null)
  const [customModalOpen, setCustomModalOpen] = useState(false)
  const [oauthTarget, setOauthTarget] = useState<AuthorizationTarget | null>(null)
  const [catalogUpdateTarget, setCatalogUpdateTarget] = useState<CatalogUpdateTarget | null>(null)
  const [toolPolicyTarget, setToolPolicyTarget] = useState<{ connector: ConnectorView, name: string } | null>(null)
  const [removeTarget, setRemoveTarget] = useState<{ connector: CatalogConnector, source: ConnectorSource } | null>(null)
  const [toast, setToast] = useState<{ id: number, text: string } | null>(null)
  const toastSequence = useRef(0)
  const refreshSequence = useRef(0)
  const probeInProgress = useRef(false)
  const reconnectPollRef = useRef<{ key: string | null, staleAttempts: number }>({ key: null, staleAttempts: 0 })
  const busyIdRef = useRef<string | null>(null)
  const modalOpenRef = useRef(false)
  modalOpenRef.current = keyTarget !== null || customModalOpen || oauthTarget !== null
    || catalogUpdateTarget !== null || toolPolicyTarget !== null || removeTarget !== null

  const showToast = useCallback((text: string) => {
    setToast({ id: ++toastSequence.current, text })
  }, [])

  const refresh = useCallback(async (probeRequested = false): Promise<ConnectorView[] | null> => {
    const sequence = ++refreshSequence.current
    const shouldProbe = probeRequested && !probeInProgress.current && !modalOpenRef.current
    if (shouldProbe) probeInProgress.current = true
    try {
      const [nextCatalog, nextConnectors] = await Promise.all([api.getCatalog(), api.listConnectors()])
      if (sequence !== refreshSequence.current) return null
      setCatalog(nextCatalog)
      setConnectors(nextConnectors)
      setPage(current => current ?? (nextConnectors.length > 0 ? 'mine' : 'discover'))
      setLoadError(null)
      setLoading(false)

      if (shouldProbe) {
        const probes = await Promise.all(nextConnectors
          .filter(item => item.enabled && item.id !== busyIdRef.current)
          .map(async item => {
            try { return await api.probe(item.id) } catch { return null }
          }))
        if (sequence !== refreshSequence.current || modalOpenRef.current) return null
        const byId = new Map(probes.filter(item => item !== null).map(item => [item.id, item]))
        const probed = nextConnectors.map(item => byId.get(item.id) ?? item)
        setConnectors(probed)
        return probed
      }
      return nextConnectors
    } catch (error) {
      if (sequence !== refreshSequence.current) return null
      setLoadError(errorMessage(error))
      setLoading(false)
      return null
    } finally {
      if (shouldProbe) probeInProgress.current = false
    }
  }, [api])

  useEffect(() => {
    void refresh(true)
    const timer = setInterval(() => {
      const hidden = typeof document !== 'undefined' && document.visibilityState === 'hidden'
      void refresh(!hidden)
    }, pollMs)
    return () => clearInterval(timer)
  }, [pollMs, refresh])

  useEffect(() => {
    if (!connectors) return
    let earliest: number | null = null
    let earliestKey: string | null = null
    for (const item of connectors) {
      if (!item.reconnect?.scheduled || !item.reconnect.nextRetryAt) continue
      const at = Date.parse(item.reconnect.nextRetryAt)
      if (Number.isFinite(at) && (earliest === null || at < earliest)) {
        earliest = at
        earliestKey = `${item.id}:${item.reconnect.attempt}:${item.reconnect.nextRetryAt}`
      }
    }
    if (earliest === null || earliestKey === null) {
      reconnectPollRef.current = { key: null, staleAttempts: 0 }
      return
    }
    if (reconnectPollRef.current.key !== earliestKey) {
      reconnectPollRef.current = { key: earliestKey, staleAttempts: 0 }
    }
    const delta = earliest - Date.now()
    if (delta <= 0 && reconnectPollRef.current.staleAttempts >= 4) return
    const waitMs = delta > 0
      ? Math.max(500, Math.min(30_000, delta + 250))
      : Math.min(8_000, 1_000 * (2 ** reconnectPollRef.current.staleAttempts))
    const timer = setTimeout(() => {
      const hidden = typeof document !== 'undefined' && document.visibilityState === 'hidden'
      if (hidden || modalOpenRef.current) return
      if (delta <= 0) reconnectPollRef.current.staleAttempts += 1
      const sequence = ++refreshSequence.current
      void api.listConnectors()
        .then(nextConnectors => {
          if (sequence === refreshSequence.current) setConnectors(nextConnectors)
        })
        .catch(() => {})
    }, waitMs)
    return () => clearTimeout(timer)
  }, [api, connectors])

  async function runAction(id: string, action: () => Promise<unknown>, success?: LocaleKey): Promise<void> {
    busyIdRef.current = id
    setBusyId(id)
    setActionError(null)
    try {
      await action()
      if (success) showToast(t(success))
      await refresh()
    } catch (error) {
      setActionError(errorMessage(error))
    } finally {
      busyIdRef.current = null
      setBusyId(null)
    }
  }

  async function refreshCatalog(): Promise<void> {
    setCatalogBusy(true)
    setActionError(null)
    try {
      setCatalog(await api.refreshCatalog())
    } catch (error) {
      setActionError(errorMessage(error))
    } finally {
      setCatalogBusy(false)
    }
  }

  async function saveKey(key: string): Promise<void> {
    if (!keyTarget) return
    await api.connectApiKey(keyTarget.connector.id, key)
    showToast(t(keyTarget.mode === 'add' ? 'addedToast' : 'replacedToast'))
    await refresh()
  }

  async function completeOAuth(target: AuthorizationTarget): Promise<string | null> {
    const next = await refresh()
    showToast(t(target.mode === 'add' ? 'authorizedToast' : 'reauthorizedToast'))
    return next?.find(item => item.id === target.connector.id)?.account ?? null
  }

  function toggleExpanded(id: string): void {
    setExpanded(current => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const currentPage = page ?? 'discover'
  const changedCatalogUpdates = catalog?.updates.filter(update => update.kind === 'changed') ?? []
  const tabItems: [
    { value: 'mine', label: string, id: string, panelId: string },
    { value: 'discover', label: string, id: string, panelId: string },
  ] = [
    { value: 'mine', label: t('mine'), id: 'connector-hub-mine-tab', panelId: 'connector-hub-mine-panel' },
    { value: 'discover', label: t('discover'), id: 'connector-hub-discover-tab', panelId: 'connector-hub-discover-panel' },
  ]

  return (
    <div id="connector-hub-top" tabIndex={-1} style={styles.page}>
      <SegmentedTabs items={tabItems} value={currentPage} onChange={setPage} label={t('tabsLabel')} />

      {catalog?.stale && (
        <div style={styles.banner} role="status">
          <span>{t('catalogStale')}</span>
          <Button size="sm" variant="outline" disabled={catalogBusy} onClick={() => { void refreshCatalog() }}>
            {t('refreshCatalog')}
          </Button>
        </div>
      )}
      {changedCatalogUpdates.length > 0 && (
        <div style={styles.banner} role="status">
          <span>{t('catalogUpdates').replace('{names}', changedCatalogUpdates.map(update => {
            const item = catalog?.catalog.connectors.find(connector => connector.id === update.id)
            return item ? resolveText(item.name) : update.id
          }).join(', '))}</span>
          <Button size="sm" variant="outline" onClick={() => setPage('mine')}>{t('goMine')}</Button>
        </div>
      )}
      {actionError !== null && <div role="alert" style={styles.error}>{actionError}</div>}

      {loading && <p style={styles.muted}>{t('loading')}</p>}
      {!loading && loadError !== null && catalog === null && (
        <div style={styles.empty}>
          <strong>{t('loadFailed')}</strong>
          <span style={styles.error}>{loadError}</span>
          <Button variant="outline" onClick={() => { setLoading(true); void refresh() }}>{t('retry')}</Button>
        </div>
      )}

      {currentPage === 'discover' && (
        <section id="connector-hub-discover-panel" role="tabpanel" aria-labelledby="connector-hub-discover-tab">
          {!loading && catalog !== null && connectors !== null && (
            <DiscoverPage
              t={t}
              catalog={catalog}
              connectors={connectors}
              resolveText={resolveText}
              onAddCustom={() => setCustomModalOpen(true)}
              onAdd={connector => {
                const target = { connector, mode: 'add' as const }
                if (connector.auth.type === 'oauth') setOauthTarget(target)
                else setKeyTarget(target)
              }}
            />
          )}
          <footer style={styles.discoverFooter}>
            <a href={ISSUES_URL} target="_blank" rel="noreferrer" style={styles.footerLink}>
              {t('feedback')} <span aria-hidden="true">↗</span>
            </a>
            <a href="#connector-hub-top" style={styles.footerLink}>{t('backToTop')}</a>
          </footer>
        </section>
      )}

      {!loading && currentPage === 'mine' && connectors !== null && (
        <section id="connector-hub-mine-panel" role="tabpanel" aria-labelledby="connector-hub-mine-tab">
          {connectors.length === 0 ? (
            <div style={styles.empty}>
              <span>{t('emptyMine')}</span>
              <div style={styles.emptyActions}>
                <Button variant="primary" onClick={() => setPage('discover')}>{t('goDiscover')}</Button>
                <Button variant="outline" onClick={() => setCustomModalOpen(true)}>{t('addCustomConnector')}</Button>
              </div>
            </div>
          ) : (
            <div style={styles.list}>
              <div style={styles.mineToolbar}>
                <Button size="sm" variant="outline" onClick={() => setCustomModalOpen(true)}>
                  {t('addCustomConnector')}
                </Button>
              </div>
              {connectors.map(connector => {
                const isCustom = connector.source === 'custom'
                const catalogItem = isCustom ? undefined : catalog?.catalog.connectors.find(item => item.id === connector.id)
                const displayName = isCustom
                  ? (connector.customMeta?.name ?? connector.id)
                  : (catalogItem ? resolveText(catalogItem.name) : connector.id)
                return (
                  <MineRow
                    key={connector.id}
                    t={t}
                    connector={connector}
                    catalogItem={catalogItem}
                    resolveText={resolveText}
                    open={expanded.has(connector.id)}
                    busy={busyId === connector.id}
                    menuOpen={menuId === connector.id}
                    onToggle={() => toggleExpanded(connector.id)}
                    onMenuChange={open => setMenuId(open ? connector.id : null)}
                    onProbe={() => { void runAction(connector.id, async () => {
                      const result = await api.probe(connector.id)
                      if (!result.lastProbe?.ok) {
                        await refresh()
                        throw new Error(result.lastProbe?.error || t('probeFailed'))
                      }
                    }, 'probeSucceeded') }}
                    onRemount={() => { void runAction(connector.id, () => api.remount(connector.id)) }}
                    onSetEnabled={enabled => { void runAction(
                      connector.id,
                      () => api.setEnabled(connector.id, enabled),
                      enabled ? 'enabledToast' : 'disabledToast',
                    ) }}
                    onApplyCatalogUpdate={() => {
                      if (catalogItem && connector.catalogUpdate?.kind === 'changed') {
                        setCatalogUpdateTarget({ connector, catalogItem })
                      }
                    }}
                    onReplaceKey={() => setKeyTarget({
                      connector: catalogItemFromView(connector),
                      mode: 'replace',
                      source: connector.source,
                      origin: previewOrigin(connector.remote.url),
                    })}
                    onReauthorize={() => setOauthTarget({ connector: catalogItemFromView(connector), mode: 'replace' })}
                    onToolPermissions={() => setToolPolicyTarget({ connector, name: displayName })}
                    onRemove={() => setRemoveTarget({
                      connector: catalogItem ?? catalogItemFromView(connector),
                      source: connector.source,
                    })}
                  />
                )
              })}
            </div>
          )}
        </section>
      )}

      {catalogUpdateTarget !== null && (
        <CatalogUpdateModal
          t={t}
          target={catalogUpdateTarget}
          resolveText={resolveText}
          api={api}
          onClose={() => setCatalogUpdateTarget(null)}
          onApplyOAuth={() => {
            setCatalogUpdateTarget(null)
            setOauthTarget({
              connector: catalogUpdateTarget.catalogItem,
              mode: 'replace',
              applyCatalogUpdate: true,
            })
          }}
          onApplied={async () => {
            setCatalogUpdateTarget(null)
            showToast(t('catalogUpdateApplied'))
            await refresh()
          }}
        />
      )}
      {customModalOpen && (
        <CustomConnectorModal
          t={t}
          api={api}
          onClose={() => setCustomModalOpen(false)}
          onAdded={async () => {
            setCustomModalOpen(false)
            setPage('mine')
            showToast(t('customAddedToast'))
            await refresh()
          }}
        />
      )}
      {keyTarget !== null && (
        <ApiKeyModal
          key={`${keyTarget.connector.id}:${keyTarget.mode}`}
          t={t}
          connector={keyTarget.connector}
          mode={keyTarget.mode}
          source={keyTarget.source}
          origin={keyTarget.origin}
          resolveText={resolveText}
          onClose={() => setKeyTarget(null)}
          onSave={saveKey}
        />
      )}
      {oauthTarget !== null && (
        <OAuthModal
          key={`${oauthTarget.connector.id}:${oauthTarget.mode}`}
          t={t}
          connector={oauthTarget.connector}
          mode={oauthTarget.mode}
          resolveText={resolveText}
          api={api}
          pollMs={oauthPollMs}
          openWindow={openWindow}
          copyText={copyText}
          applyCatalogUpdate={oauthTarget.applyCatalogUpdate}
          onClose={() => setOauthTarget(null)}
          onAuthorized={() => completeOAuth(oauthTarget)}
        />
      )}
      {toolPolicyTarget !== null && (
        <ToolPolicyModal
          key={toolPolicyTarget.connector.id}
          t={t}
          connector={toolPolicyTarget.connector}
          name={toolPolicyTarget.name}
          api={api}
          onClose={dirty => {
            setToolPolicyTarget(null)
            if (dirty) void refresh()
          }}
          onSaved={async () => {
            setToolPolicyTarget(null)
            showToast(t('toolPermissionsSaved'))
            await refresh()
          }}
        />
      )}
      {removeTarget !== null && (
        <RemoveModal
          t={t}
          connector={removeTarget.connector}
          source={removeTarget.source}
          resolveText={resolveText}
          api={api}
          onClose={() => setRemoveTarget(null)}
          onRemoved={async () => {
            setRemoveTarget(null)
            showToast(t('removedToast'))
            await refresh()
          }}
        />
      )}
      {toast !== null && (
        <Toast key={toast.id} text={toast.text} tone="success" onDone={() => setToast(null)} />
      )}
    </div>
  )
}

interface DiscoverPageProps {
  t: Translate
  catalog: CatalogResponse
  connectors: ConnectorView[]
  resolveText: (text: LocalizedText) => string
  onAdd: (connector: CatalogConnector) => void
  onAddCustom: () => void
}

function DiscoverPage({ t, catalog, connectors, resolveText, onAdd, onAddCustom }: DiscoverPageProps): ReactNode {
  const [search, setSearch] = useState('')
  const searchTerms = normalizeSearchText(search).split(/\s+/).filter(Boolean)
  const items = catalog.catalog.connectors
  const results = searchTerms.length === 0 ? items : items.filter(({ name, publisher }) => {
    const names = [name.zh, name.en, publisher].map(normalizeSearchText)
    return searchTerms.every(term => names.some(name => name.includes(term)))
  })
  const added = new Set(connectors.map(item => item.id))
  return (
    <div style={styles.discoverContent}>
      <div style={styles.discoverToolbar}>
        <div style={styles.grow}>
          <Input
            type="search"
            aria-label={t('searchConnectors')}
            placeholder={t('searchConnectors')}
            autoComplete="off"
            spellCheck={false}
            value={search}
            onChange={event => setSearch(event.target.value)}
          />
        </div>
        <Button variant="outline" onClick={onAddCustom} data-testid="add-custom-connector-button">
          {t('addCustomConnector')}
        </Button>
      </div>
      {results.length === 0 ? (
        <div role="status" style={styles.empty}>{t('noSearchResults')}</div>
      ) : (
        <div style={styles.grid}>
          {results.map(connector => {
            const isAdded = added.has(connector.id)
            return (
              <article key={connector.id} style={styles.card} data-testid={`connector-card-${connector.id}`}>
                <div style={styles.cardHead}>
                  <ConnectorIcon connector={connector} resolveText={resolveText} size={44} />
                  <div style={styles.grow}>
                    <strong>{resolveText(connector.name)}</strong>
                    <div style={styles.muted}>{connector.publisher}</div>
                  </div>
                  <Button
                    size="sm"
                    variant={isAdded ? 'outline' : 'primary'}
                    disabled={isAdded || connector.auth.type === 'none'}
                    onClick={() => onAdd(connector)}
                  >
                    {isAdded ? t('added') : t('add')}
                  </Button>
                </div>
                <p style={styles.description}>{resolveText(connector.description)}</p>
                <div style={styles.tags}>
                  <Tag tone="neutral">{authLabel(connector.auth.type, t)}</Tag>
                  {connector.official && <Tag tone="info">{t('official')}</Tag>}
                </div>
              </article>
            )
          })}
        </div>
      )}
    </div>
  )
}

function normalizeSearchText(text: string): string {
  return text.normalize('NFKC').toLowerCase()
}

interface MineRowProps {
  t: Translate
  connector: ConnectorView
  catalogItem?: CatalogConnector
  resolveText: (text: LocalizedText) => string
  open: boolean
  busy: boolean
  menuOpen: boolean
  onToggle: () => void
  onMenuChange: (open: boolean) => void
  onProbe: () => void
  onRemount: () => void
  onSetEnabled: (enabled: boolean) => void
  onApplyCatalogUpdate: () => void
  onReplaceKey: () => void
  onReauthorize: () => void
  onToolPermissions: () => void
  onRemove: () => void
}

function MineRow(props: MineRowProps): ReactNode {
  const { t, connector, catalogItem, resolveText } = props
  const isCustom = connector.source === 'custom'
  const name = isCustom
    ? (connector.customMeta?.name ?? connector.id)
    : (catalogItem ? resolveText(catalogItem.name) : connector.id)
  const apiKey = connector.auth.type === 'api-key'
  const oauth = connector.auth.type === 'oauth'
  const hasCatalogUpdate = !isCustom && connector.catalogUpdate?.kind === 'changed'
  const availableTools = connector.availableTools ?? []
  const allowedGatewayTools = availableTools.filter(tool => tool.allowed)
  const configuredToolLoading = connector.toolLoading ?? 'eager'
  const effectiveToolLoading = connector.effectiveToolLoading ?? configuredToolLoading
  const runtimeToolCount = connector.runtimeToolCount ?? connector.tools.length
  const gatewayToolCount = connector.gatewayToolCount ?? (
    availableTools.length > 0
      ? allowedGatewayTools.length
      : (effectiveToolLoading === 'eager' ? runtimeToolCount : 0)
  )
  const totalGatewayTools = availableTools.length > 0 ? availableTools.length : gatewayToolCount
  const blockedCount = availableTools.length > 0
    ? availableTools.filter(tool => !tool.allowed).length
    : (connector.toolPolicy?.disabledTools?.length ?? 0)
  const reconnect = connector.reconnect ?? null
  const reconnectSummary = formatReconnectHint(reconnect, t)
  const actionableHint = connectorActionableHint(connector, t)
  const lastErrorText = connector.error ?? connector.diagnostic?.summary ?? null
  const menuItems = [
    { id: 'probe', label: t('probe'), disabled: props.busy || !connector.enabled },
    { id: 'remount', label: t('remount'), disabled: props.busy || !connector.enabled },
    { id: 'tool-permissions', label: t('toolPermissions'), disabled: props.busy },
    ...(hasCatalogUpdate ? [{ id: 'apply-catalog-update', label: t('applyCatalogUpdate'), disabled: props.busy }] : []),
    ...(apiKey ? [{ id: 'replace-key', label: t('replaceKey'), disabled: props.busy }] : []),
    ...(oauth ? [{ id: 'reauthorize', label: t('reauthorize'), disabled: props.busy }] : []),
    { id: 'remove', label: t('remove'), danger: true, disabled: props.busy },
  ]

  return (
    <article style={styles.row} data-testid={`mine-row-${connector.id}`}>
      <DisclosureRow
        icon={<ConnectorListIcon catalogItem={catalogItem} name={name} />}
        title={name}
        open={props.open}
        expandable
        expandOnRowClick
        onToggle={props.onToggle}
        collapsedContent={(
          <span style={styles.rowSummary}>
            <ConnectorStatusTag status={connector.status} t={t} />
            {isCustom && <Tag tone="warning">{t('customBadge')}</Tag>}
            {isCustom && <Tag tone="danger">{t('unverifiedBadge')}</Tag>}
            {reconnect?.scheduled && (
              <Tag tone="warning">
                {t('reconnectingBadge')
                  .replace('{attempt}', String(reconnect.attempt))
                  .replace('{max}', String(reconnect.maxAttempts))}
              </Tag>
            )}
            {effectiveToolLoading === 'on-demand' && <Tag tone="info">{t('onDemandBadge')}</Tag>}
            {configuredToolLoading === 'on-demand' && effectiveToolLoading !== 'on-demand' && (
              <Tag tone="warning">{t('onDemandFallbackBadge')}</Tag>
            )}
            {connector.toolPolicy?.readOnly && <Tag tone="info">{t('readOnlyBadge')}</Tag>}
            {connector.toolPolicy?.allowResources === false && <Tag tone="neutral">{t('resourcesBlockedBadge')}</Tag>}
            {blockedCount > 0 && (
              <Tag tone="neutral">{t('toolsBlockedBadge').replace('{count}', String(blockedCount))}</Tag>
            )}
            {!isCustom && connector.catalogUpdate?.kind === 'changed' && <Tag tone="warning">{t('catalogUpdateAvailable')}</Tag>}
            {!isCustom && connector.catalogUpdate?.kind === 'removed' && <Tag tone="neutral">{t('catalogRemoved')}</Tag>}
            {connector.account && <span style={styles.muted}>{connector.account}</span>}
            {connector.status === 'failed' && connector.enabled && (
              <Button size="sm" variant="outline" disabled={props.busy} onClick={event => {
                event.stopPropagation()
                props.onRemount()
              }}>{t('remount')}</Button>
            )}
          </span>
        )}
        headerAccessory={(
          <span style={styles.rowActions}>
            <Switch
              checked={connector.enabled}
              disabled={props.busy}
              label={name}
              onChange={props.onSetEnabled}
            />
            <Menu
              open={props.menuOpen}
              onClose={() => props.onMenuChange(false)}
              onSelect={id => {
                props.onMenuChange(false)
                if (id === 'probe') props.onProbe()
                if (id === 'remount') props.onRemount()
                if (id === 'tool-permissions') props.onToolPermissions()
                if (id === 'apply-catalog-update') props.onApplyCatalogUpdate()
                if (id === 'replace-key') props.onReplaceKey()
                if (id === 'reauthorize') props.onReauthorize()
                if (id === 'remove') props.onRemove()
              }}
              items={menuItems}
              align="end"
              portal
              anchor={(
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label={`${t('actions')}: ${name}`}
                  disabled={props.busy}
                  onClick={() => props.onMenuChange(!props.menuOpen)}
                >…</Button>
              )}
            />
          </span>
        )}
      >
        <dl style={styles.details}>
          {isCustom && (
            <>
              <dt>{t('customSourceLabel')}</dt>
              <dd>{t('customSourceValue')}</dd>
            </>
          )}
          {isCustom && connector.customMeta?.description && (
            <>
              <dt>{t('customDescriptionLabel')}</dt>
              <dd>{connector.customMeta.description}</dd>
            </>
          )}
          <dt>{t('toolLoadingLabel')}</dt>
          <dd>
            {effectiveToolLoading === 'on-demand'
              ? t('toolLoadingOnDemandValue')
              : configuredToolLoading === 'on-demand'
                ? t('toolLoadingFallbackValue')
                : t('toolLoadingEagerValue')}
          </dd>
          <dt>{t('tools')}</dt>
          <dd>
            <div style={styles.toolsDetail}>
              {(effectiveToolLoading === 'on-demand' || availableTools.length > 0) && (
                <div style={styles.hint} data-testid={`tool-counts-${connector.id}`}>
                  {t('toolCountsSummary')
                    .replace('{runtime}', String(runtimeToolCount))
                    .replace('{gateway}', String(gatewayToolCount))
                    .replace('{total}', String(totalGatewayTools))}
                </div>
              )}
              {effectiveToolLoading === 'on-demand' ? (
                <>
                  <div>
                    <span style={styles.hint}>{t('runtimeToolsHeading')}: </span>
                    {connector.tools.length > 0 ? connector.tools.map(tool => <code key={tool} style={styles.tool}>{tool}</code>) : t('noTools')}
                  </div>
                  <div>
                    <span style={styles.hint}>{t('gatewayToolsHeading')}: </span>
                    {allowedGatewayTools.length > 0
                      ? allowedGatewayTools.map(tool => <code key={tool.publicName} style={styles.tool}>{tool.publicName}</code>)
                      : t('noTools')}
                  </div>
                </>
              ) : (
                <div>
                  {connector.tools.length > 0 ? connector.tools.map(tool => <code key={tool} style={styles.tool}>{tool}</code>) : t('noTools')}
                </div>
              )}
              <Button size="sm" variant="outline" disabled={props.busy} onClick={props.onToolPermissions}>
                {t('toolPermissions')}
              </Button>
            </div>
          </dd>
          {connector.account && (
            <>
              <dt>{t('account')}</dt>
              <dd>{connector.account}</dd>
            </>
          )}
          <dt>{t('serviceAddress')}</dt>
          <dd><code>{connector.remote.url}</code></dd>
          <dt>{t('lastProbe')}</dt>
          <dd>{connector.lastProbe ? formatTime(connector.lastProbe.checkedAt) : t('neverProbed')}</dd>
          {reconnectSummary !== null && (
            <>
              <dt>{t('reconnectLabel')}</dt>
              <dd>{reconnectSummary}</dd>
            </>
          )}
          {lastErrorText !== null && (
            <>
              <dt>{t('lastError')}</dt>
              <dd style={styles.error}>{lastErrorText}</dd>
            </>
          )}
        </dl>
      </DisclosureRow>
      {actionableHint !== null && (
        <div role="alert" style={styles.error}>{actionableHint}</div>
      )}
      {reconnect?.scheduled && reconnectSummary !== null && (
        <div role="status" style={styles.hint}>{reconnectSummary}</div>
      )}
      {reconnect?.exhausted && reconnectSummary !== null && (
        <div role="status" style={styles.hint}>{reconnectSummary}</div>
      )}
    </article>
  )
}

interface CatalogUpdateModalProps {
  t: Translate
  target: CatalogUpdateTarget
  resolveText: (text: LocalizedText) => string
  api: ConnectorHubApi
  onClose: () => void
  onApplyOAuth: () => void
  onApplied: () => Promise<void>
}

function CatalogUpdateModal({
  t, target, resolveText, api, onClose, onApplyOAuth, onApplied,
}: CatalogUpdateModalProps): ReactNode {
  const [key, setKey] = useState('')
  const { connector, catalogItem } = target
  const [keyRequired, setKeyRequired] = useState(catalogItem.auth.type === 'api-key' && connector.auth.type !== 'api-key')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const fields = connector.catalogUpdate?.fields ?? []
  const apiKeyAuth = catalogItem.auth.type === 'api-key' ? catalogItem.auth : null

  async function apply(): Promise<void> {
    if (catalogItem.auth.type === 'oauth') {
      onApplyOAuth()
      return
    }
    setBusy(true)
    setError(null)
    try {
      await api.connectApiKey(connector.id, keyRequired ? key : undefined, { applyCatalogUpdate: true })
      await onApplied()
    } catch (cause) {
      setKeyRequired(true)
      setError(errorMessage(cause))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      open
      onClose={() => { if (!busy) onClose() }}
      title={t('applyCatalogUpdateTitle')}
      description={resolveText(catalogItem.name)}
      closeLabel={t('close')}
      footer={(
        <div style={styles.modalFooter}>
          <Button variant="ghost" disabled={busy} onClick={onClose}>{t('cancel')}</Button>
          <Button variant="primary" disabled={busy || apiKeyAuth !== null && keyRequired && key.length === 0} onClick={() => { void apply() }}>
            {busy ? t('applyingCatalogUpdate') : t('applyCatalogUpdate')}
          </Button>
        </div>
      )}
    >
      <div style={styles.form}>
        <dl style={styles.details}>
          {fields.map(field => (
            <div key={field} style={styles.updateField}>
              <dt>{catalogFieldLabel(field, t)}</dt>
              <dd>
                {formatCatalogValue(catalogFieldValue(connector, field))}
                {' → '}
                {formatCatalogValue(catalogFieldValue(catalogItem, field))}
              </dd>
            </div>
          ))}
        </dl>
        {keyRequired && apiKeyAuth && (
          <>
            <label htmlFor="connector-hub-update-api-key" style={styles.label}>{resolveText(apiKeyAuth.label)}</label>
            <Input
              id="connector-hub-update-api-key"
              data-modal-autofocus
              type="password"
              value={key}
              disabled={busy}
              autoComplete="off"
              spellCheck={false}
              placeholder={t('keyPlaceholder')}
              onChange={event => setKey(event.target.value)}
            />
            <a href={apiKeyAuth.helpUrl} target="_blank" rel="noreferrer">{t('howToGet')}</a>
          </>
        )}
        {error !== null && <div role="alert" style={styles.error}>{error}</div>}
      </div>
    </Modal>
  )
}

function catalogFieldValue(source: ConnectorView | CatalogConnector, field: string): unknown {
  return field.split('.').reduce<unknown>((value, key) => (
    value !== null && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined
  ), source)
}

function formatCatalogValue(value: unknown): string {
  if (value === undefined) return '—'
  if (typeof value === 'string') return value
  return JSON.stringify(value) ?? String(value)
}

function catalogFieldLabel(field: string, t: Translate): string {
  const labels: Record<string, LocaleKey> = {
    'remote.type': 'remoteType',
    'remote.url': 'serviceAddress',
    'auth.type': 'authType',
    'auth.in': 'authLocation',
    'auth.name': 'authParameterName',
    'auth.helpUrl': 'howToGet',
    'auth.flow': 'oauthFlow',
    'auth.scope': 'oauthScope',
    'auth.clientId': 'oauthClientIdentity',
    'auth.clientMetadataUrl': 'oauthClientIdentity',
    'auth.callbackPath': 'oauthCallbackPath',
    'auth.portPolicy': 'oauthPortPolicy',
    'auth.fixedPort': 'oauthFixedPort',
    'auth.authorizationParams': 'oauthAuthorizationParams',
  }
  const key = labels[field]
  return key ? t(key) : field
}

type OAuthPhase = 'idle' | 'starting' | 'waiting' | 'cancelling' | 'failed' | 'success'

interface OAuthModalProps {
  t: Translate
  connector: CatalogConnector
  mode: KeyMode
  resolveText: (text: LocalizedText) => string
  api: ConnectorHubApi
  pollMs: number
  openWindow?: (url: string, target?: string, features?: string) => Window | null
  copyText?: (text: string) => Promise<void>
  applyCatalogUpdate?: boolean
  onClose: () => void
  onAuthorized: () => Promise<string | null>
}

function OAuthModal({
  t, connector, mode, resolveText, api, pollMs, openWindow, copyText, applyCatalogUpdate, onClose, onAuthorized,
}: OAuthModalProps): ReactNode {
  const [phase, setPhase] = useState<OAuthPhase>('idle')
  const [attemptId, setAttemptId] = useState<string | null>(null)
  const [authorizationUrl, setAuthorizationUrl] = useState<string | null>(null)
  const [userCode, setUserCode] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const [codeCopied, setCodeCopied] = useState(false)
  const [account, setAccount] = useState<string | null>(null)
  const popup = useRef<Window | null>(null)
  const authorized = useRef(onAuthorized)
  authorized.current = onAuthorized
  const closeRef = useRef(onClose)
  closeRef.current = onClose

  useEffect(() => {
    if (phase !== 'waiting' || attemptId === null) return
    let active = true
    let checking = false
    const check = async () => {
      if (checking) return
      checking = true
      try {
        const result = await api.oauthStatus(attemptId)
        if (!active) return
        if (result.status === 'failed') {
          setError(result.error ?? t('oauthIntro'))
          setPhase('failed')
        } else if (result.status === 'success') {
          const name = await authorized.current()
          if (!active) return
          setAccount(name)
          setError(null)
          setPhase('success')
        } else {
          setError(null)
        }
      } catch (cause) {
        if (active) setError(errorMessage(cause))
      } finally {
        checking = false
      }
    }
    void check()
    const timer = setInterval(() => { void check() }, pollMs)
    return () => {
      active = false
      clearInterval(timer)
    }
  }, [api, attemptId, phase, pollMs, t])

  useEffect(() => {
    if (phase !== 'success') return
    const timer = setTimeout(() => {
      popup.current?.close()
      closeRef.current()
    }, OAUTH_SUCCESS_CLOSE_MS)
    return () => clearTimeout(timer)
  }, [phase])

  async function start(): Promise<void> {
    setError(null)
    setCopied(false)
    setCodeCopied(false)
    setAccount(null)
    setAttemptId(null)
    setAuthorizationUrl(null)
    setUserCode(null)
    setPhase('starting')
    try {
      popup.current = openWindow
        ? openWindow('about:blank', '_blank')
        : window.open('about:blank', '_blank')
    } catch {
      popup.current = null
    }
    try {
      const started = applyCatalogUpdate
        ? await api.startOAuth(connector.id, { applyCatalogUpdate: true })
        : await api.startOAuth(connector.id)
      setAttemptId(started.attemptId)
      setAuthorizationUrl(started.authorizationUrl)
      setUserCode(started.userCode ?? null)
      if (popup.current && !popup.current.closed) {
        try { popup.current.location.href = started.authorizationUrl } catch { /* Manual link remains available. */ }
      }
      setPhase('waiting')
    } catch (cause) {
      popup.current?.close()
      popup.current = null
      if (cause instanceof ConnectorHubApiError && cause.errorCode === 'oauth-port-conflict') {
        const port = connector.auth.type === 'oauth' && connector.auth.portPolicy === 'fixed'
          ? String(connector.auth.fixedPort)
          : '?'
        setError(`${t('oauthPortConflictHint').replace('{port}', port)} (${errorMessage(cause)})`)
      } else {
        setError(errorMessage(cause))
      }
      setPhase('failed')
    }
  }

  async function copyLink(): Promise<void> {
    if (!authorizationUrl) return
    try {
      if (copyText) await copyText(authorizationUrl)
      else await navigator.clipboard.writeText(authorizationUrl)
      setCopied(true)
      setError(null)
    } catch (cause) {
      setCopied(false)
      setError(`${t('authorizationCopyFailed')} ${errorMessage(cause)}`)
    }
  }

  async function copyDeviceCode(): Promise<void> {
    if (!userCode) return
    try {
      if (copyText) await copyText(userCode)
      else await navigator.clipboard.writeText(userCode)
      setCodeCopied(true)
      setError(null)
    } catch (cause) {
      setCodeCopied(false)
      setError(`${t('deviceCodeCopyFailed')} ${errorMessage(cause)}`)
    }
  }

  async function cancel(): Promise<void> {
    if (attemptId === null) {
      onClose()
      return
    }
    setPhase('cancelling')
    try {
      await api.cancelOAuth(attemptId)
      popup.current?.close()
      onClose()
    } catch (cause) {
      setError(errorMessage(cause))
      setPhase('waiting')
    }
  }

  function close(): void {
    if (phase === 'waiting') void cancel()
    else if (phase !== 'starting' && phase !== 'cancelling') {
      popup.current?.close()
      onClose()
    }
  }

  return (
    <Modal
      open
      onClose={close}
      title={t(mode === 'add' ? 'addOauthTitle' : 'reauthorizeOauthTitle')}
      description={resolveText(connector.name)}
      closeLabel={t('close')}
      footer={(
        <div style={styles.modalFooter}>
          {phase !== 'success' && (
            <Button variant="ghost" disabled={phase === 'starting' || phase === 'cancelling'} onClick={close}>
              {t('cancel')}
            </Button>
          )}
          {(phase === 'idle' || phase === 'failed') && (
            <Button variant="primary" onClick={() => { void start() }}>
              {phase === 'failed' ? t('retry') : t('goAuthorize')}
            </Button>
          )}
          {phase === 'waiting' && (userCode
            ? <Button variant="primary" onClick={() => { void copyDeviceCode() }}>{t('copyDeviceCode')}</Button>
            : <Button variant="primary" onClick={() => { void copyLink() }}>{t('copyAuthorizationLink')}</Button>
          )}
          {phase === 'success' && <Button variant="primary" onClick={close}>{t('close')}</Button>}
        </div>
      )}
    >
      <div style={styles.form}>
        {phase === 'idle' && <p style={styles.muted}>{t('oauthIntro')}</p>}
        {phase === 'starting' && <p style={styles.muted}>{t('startingOauth')}</p>}
        {phase === 'cancelling' && <p style={styles.muted}>{t('cancellingOauth')}</p>}
        {phase === 'waiting' && (
          <>
            <p style={styles.muted}>{t('waitingOauth')}</p>
            {userCode && <p style={styles.muted}>{t('deviceCodePrompt')} <strong>{userCode}</strong></p>}
            {popup.current === null && <p style={styles.hint}>{t('popupBlocked')}</p>}
            {codeCopied && <p role="status" style={styles.muted}>{t('deviceCodeCopied')}</p>}
            {copied && <p role="status" style={styles.muted}>{t('authorizationLinkCopied')}</p>}
            {authorizationUrl && <a href={authorizationUrl} target="_blank" rel="noreferrer">{t('openAuthorizationPage')}</a>}
          </>
        )}
        {phase === 'success' && (
          <div role="status">
            <strong>{t('oauthSucceeded')}</strong>
            {account && <div style={styles.muted}>{t('account')}: {account}</div>}
          </div>
        )}
        {error !== null && <div role="alert" style={styles.error}>{error}</div>}
      </div>
    </Modal>
  )
}

interface ApiKeyModalProps {
  t: Translate
  connector: CatalogConnector
  mode: KeyMode
  source?: ConnectorSource
  origin?: string | null
  resolveText: (text: LocalizedText) => string
  onClose: () => void
  onSave: (key: string) => Promise<void>
}

function ApiKeyModal({ t, connector, mode, source, origin, resolveText, onClose, onSave }: ApiKeyModalProps): ReactNode {
  const [key, setKey] = useState('')
  const [visible, setVisible] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const auth = connector.auth as ApiKeyAuth

  async function save(): Promise<void> {
    setBusy(true)
    setError(null)
    try {
      await onSave(key)
      onClose()
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      open
      onClose={() => { if (!busy) onClose() }}
      title={t(mode === 'add' ? 'addKeyTitle' : 'replaceKeyTitle')}
      description={resolveText(connector.name)}
      closeLabel={t('close')}
      footer={(
        <div style={styles.modalFooter}>
          <Button variant="ghost" disabled={busy} onClick={onClose}>{t('cancel')}</Button>
          <Button variant="primary" disabled={busy || key.length === 0} onClick={() => { void save() }}>
            {busy ? t('saving') : t('saveConnect')}
          </Button>
        </div>
      )}
    >
      <form onSubmit={event => { event.preventDefault(); if (key && !busy) void save() }} style={styles.form}>
        {source === 'custom' && (
          <div role="note" style={styles.warningBox}>
            <div style={styles.tags}>
              <Tag tone="warning">{t('customBadge')}</Tag>
              <Tag tone="danger">{t('unverifiedBadge')}</Tag>
            </div>
            {origin && (
              <strong data-testid="api-key-origin-preview">
                {t('customTargetOrigin').replace('{origin}', origin)}
              </strong>
            )}
          </div>
        )}
        <label htmlFor="connector-hub-api-key" style={styles.label}>{resolveText(auth.label)}</label>
        <div style={styles.keyInput}>
          <Input
            id="connector-hub-api-key"
            data-modal-autofocus
            type={visible ? 'text' : 'password'}
            value={key}
            disabled={busy}
            autoComplete="off"
            spellCheck={false}
            placeholder={t('keyPlaceholder')}
            onChange={event => setKey(event.target.value)}
          />
          <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => setVisible(value => !value)}>
            {visible ? t('hideKey') : t('showKey')}
          </Button>
        </div>
        {isSafeHttpsUrl(auth.helpUrl) && (
          <a href={auth.helpUrl} target="_blank" rel="noreferrer">{t('howToGet')}</a>
        )}
        {error !== null && <div role="alert" style={styles.error}>{error}</div>}
      </form>
    </Modal>
  )
}

interface ToolPolicyModalProps {
  t: Translate
  connector: ConnectorView
  name: string
  api: ConnectorHubApi
  onClose: (dirty?: boolean) => void
  onSaved: () => Promise<void>
}

function samePolicyState(
  left: { readOnly: boolean, disabledTools: string[], allowResources: boolean },
  right: { readOnly: boolean, disabledTools: string[], allowResources: boolean },
): boolean {
  return left.readOnly === right.readOnly
    && left.allowResources === right.allowResources
    && left.disabledTools.length === right.disabledTools.length
    && left.disabledTools.every((item, idx) => item === right.disabledTools[idx])
}

function ToolPolicyModal({ t, connector, name, api, onClose, onSaved }: ToolPolicyModalProps): ReactNode {
  const initialPolicy = {
    readOnly: connector.toolPolicy?.readOnly === true,
    disabledTools: [...(connector.toolPolicy?.disabledTools ?? [])].sort(),
    allowResources: connector.toolPolicy?.allowResources !== false,
  }
  const initialLoading: ToolLoadingMode = connector.toolLoading ?? 'eager'
  const [readOnly, setReadOnly] = useState(initialPolicy.readOnly)
  const [disabledTools, setDisabledTools] = useState<string[]>(() => initialPolicy.disabledTools)
  const [allowResources, setAllowResources] = useState(initialPolicy.allowResources)
  const [toolLoading, setToolLoading] = useState<ToolLoadingMode>(initialLoading)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const committedPolicyRef = useRef(initialPolicy)
  const committedLoadingRef = useRef<ToolLoadingMode>(initialLoading)
  const anyCommittedRef = useRef(false)
  const disabledSet = useMemo(() => new Set(disabledTools), [disabledTools])
  const availableTools = connector.availableTools ?? []
  const onDemandSupported = connector.onDemandSupported ?? false

  function toggleTool(toolName: string, enabled: boolean): void {
    setDisabledTools(current => {
      const next = new Set(current)
      if (enabled) next.delete(toolName)
      else next.add(toolName)
      return [...next].sort()
    })
  }

  async function save(): Promise<void> {
    setBusy(true)
    setError(null)
    try {
      const desiredPolicy = { readOnly, disabledTools: [...disabledTools].sort(), allowResources }
      if (!samePolicyState(desiredPolicy, committedPolicyRef.current)) {
        await api.setToolPolicy(connector.id, desiredPolicy)
        committedPolicyRef.current = desiredPolicy
        anyCommittedRef.current = true
      }
      if (toolLoading !== committedLoadingRef.current) {
        await api.setToolLoading(connector.id, toolLoading)
        committedLoadingRef.current = toolLoading
        anyCommittedRef.current = true
      }
      await onSaved()
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setBusy(false)
    }
  }

  function closeModal(): void {
    if (!busy) onClose(anyCommittedRef.current)
  }

  return (
    <Modal
      open
      onClose={closeModal}
      title={t('toolPermissionsTitle')}
      description={name}
      closeLabel={t('close')}
      footer={(
        <div style={styles.modalFooter}>
          <Button variant="ghost" disabled={busy} onClick={closeModal}>{t('cancel')}</Button>
          <Button variant="primary" disabled={busy} onClick={() => { void save() }}>
            {busy ? t('savingToolPolicy') : t('saveToolPolicy')}
          </Button>
        </div>
      )}
    >
      <div style={styles.customForm}>
        {connector.source === 'custom' && (
          <div role="note" style={styles.warningBox}>
            <div style={styles.tags}>
              <Tag tone="warning">{t('customBadge')}</Tag>
              <Tag tone="danger">{t('unverifiedBadge')}</Tag>
            </div>
            <div>{t('customSourceValue')}</div>
          </div>
        )}
        <div style={styles.policyToggleRow}>
          <div style={styles.grow}>
            <div><strong>{t('readOnlyGuardrail')}</strong></div>
            <div style={styles.hint}>{t('readOnlyGuardrailHint')}</div>
          </div>
          <Switch
            checked={readOnly}
            disabled={busy}
            label={t('readOnlyGuardrail')}
            onChange={setReadOnly}
          />
        </div>
        <div style={styles.policyToggleRow}>
          <div style={styles.grow}>
            <div><strong>{t('onDemandToggle')}</strong></div>
            <div style={styles.hint}>
              {onDemandSupported ? t('onDemandToggleHint') : t('onDemandUnsupportedHint')}
            </div>
          </div>
          <Switch
            checked={toolLoading === 'on-demand'}
            disabled={busy || (!onDemandSupported && toolLoading === 'eager')}
            label={t('onDemandToggle')}
            onChange={enabled => setToolLoading(enabled ? 'on-demand' : 'eager')}
          />
        </div>
        <div style={styles.policyToggleRow}>
          <div style={styles.grow}>
            <div><strong>{t('allowResourcesToggle')}</strong></div>
            <div style={styles.hint}>{t('allowResourcesHint')}</div>
          </div>
          <Switch
            checked={allowResources}
            disabled={busy}
            label={t('allowResourcesToggle')}
            onChange={setAllowResources}
          />
        </div>
        {availableTools.length === 0 ? (
          <p style={styles.muted}>{t('toolListUnavailable')}</p>
        ) : (
          <div style={styles.toolPolicySection}>
            <strong style={styles.label}>{t('toolListHeading')}</strong>
            <div style={styles.toolPolicyList}>
              {availableTools.map(tool => {
                const blockedByReadOnly = readOnly && !tool.readOnly
                const checked = !blockedByReadOnly && !disabledSet.has(tool.name)
                return (
                  <div key={tool.name} style={styles.toolPolicyItem} data-testid={`tool-policy-item-${tool.name}`}>
                    <div style={styles.grow}>
                      <div style={styles.toolPolicyHead}>
                        <code>{tool.name}</code>
                        <Tag tone={tool.readOnly ? 'success' : 'warning'}>
                          {t(tool.readOnly ? 'toolReadOnlyTag' : 'toolWriteTag')}
                        </Tag>
                        {blockedByReadOnly && <span style={styles.hint}>{t('toolBlockedByReadOnly')}</span>}
                      </div>
                      {tool.description && <div style={styles.hint}>{tool.description}</div>}
                    </div>
                    <Switch
                      checked={checked}
                      disabled={busy || blockedByReadOnly}
                      label={tool.name}
                      onChange={enabled => toggleTool(tool.name, enabled)}
                    />
                  </div>
                )
              })}
            </div>
          </div>
        )}
        {error !== null && <div role="alert" style={styles.error}>{error}</div>}
      </div>
    </Modal>
  )
}

interface RemoveModalProps {
  t: Translate
  connector: CatalogConnector
  source?: ConnectorSource
  resolveText: (text: LocalizedText) => string
  api: ConnectorHubApi
  onClose: () => void
  onRemoved: () => Promise<void>
}

function RemoveModal({ t, connector, source, resolveText, api, onClose, onRemoved }: RemoveModalProps): ReactNode {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function remove(): Promise<void> {
    setBusy(true)
    setError(null)
    try {
      await api.remove(connector.id)
      await onRemoved()
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      open
      onClose={() => { if (!busy) onClose() }}
      title={`${t('removeTitle')} · ${resolveText(connector.name)}`}
      description={t('removeDescription')}
      closeLabel={t('close')}
      footer={(
        <div style={styles.modalFooter}>
          <Button variant="ghost" disabled={busy} onClick={onClose}>{t('cancel')}</Button>
          <Button variant="primary" disabled={busy} onClick={() => { void remove() }}>{t('confirmRemove')}</Button>
        </div>
      )}
    >
      {source === 'custom' && (
        <div style={styles.tags}>
          <Tag tone="warning">{t('customBadge')}</Tag>
          <Tag tone="danger">{t('unverifiedBadge')}</Tag>
        </div>
      )}
      {error !== null && <div role="alert" style={styles.error}>{error}</div>}
    </Modal>
  )
}

type CustomAuthMode = 'bearer' | 'header' | 'query' | 'none'

interface CustomConnectorModalProps {
  t: Translate
  api: ConnectorHubApi
  onClose: () => void
  onAdded: () => Promise<void>
}

function CustomConnectorModal({ t, api, onClose, onAdded }: CustomConnectorModalProps): ReactNode {
  const [slug, setSlug] = useState('')
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [url, setUrl] = useState('')
  const [authMode, setAuthMode] = useState<CustomAuthMode>('bearer')
  const [authParamName, setAuthParamName] = useState('Authorization')
  const [key, setKey] = useState('')
  const [showKey, setShowKey] = useState(false)
  const [readOnly, setReadOnly] = useState(true)
  const [allowResources, setAllowResources] = useState(false)
  const [confirmTrust, setConfirmTrust] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const normalizedId = `${CUSTOM_CONNECTOR_PREFIX}${slug.trim().toLowerCase()}`
  const idValid = isValidCustomConnectorId(normalizedId)
  const originPreview = previewOrigin(url)
  const needsKey = authMode !== 'none'
  const canSubmit = !busy
    && idValid
    && name.trim().length > 0
    && originPreview !== null
    && (authMode === 'none' || authMode === 'bearer' || authParamName.trim().length > 0)
    && (!needsKey || key.length > 0)
    && confirmTrust

  function changeAuthMode(next: CustomAuthMode): void {
    setAuthMode(next)
    if (next === 'bearer') setAuthParamName('Authorization')
    else if (next === 'header') setAuthParamName('X-API-Key')
    else if (next === 'query') setAuthParamName('key')
    else setKey('')
  }

  async function save(): Promise<void> {
    if (!canSubmit) return
    setBusy(true)
    setError(null)
    let auth: CustomConnectorAuthInput
    if (authMode === 'none') {
      auth = { type: 'none' }
    } else if (authMode === 'bearer') {
      auth = { type: 'api-key', in: 'header', name: 'Authorization', valueTemplate: 'Bearer ${value}' }
    } else if (authMode === 'header') {
      auth = { type: 'api-key', in: 'header', name: authParamName.trim() }
    } else {
      auth = { type: 'api-key', in: 'query', name: authParamName.trim() }
    }
    try {
      await api.connectCustom({
        id: normalizedId,
        name: name.trim(),
        ...(description.trim().length > 0 ? { description: description.trim() } : {}),
        url: url.trim(),
        auth,
        ...(needsKey ? { key } : {}),
        readOnly,
        allowResources,
        confirmTrust: true,
      })
      setKey('')
      await onAdded()
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      open
      onClose={() => { if (!busy) onClose() }}
      title={t('customModalTitle')}
      description={t('customModalDescription')}
      closeLabel={t('close')}
      footer={(
        <div style={styles.modalFooter}>
          <Button variant="ghost" disabled={busy} onClick={onClose}>{t('cancel')}</Button>
          <Button variant="primary" disabled={!canSubmit} onClick={() => { void save() }}>
            {busy ? t('saving') : t('saveConnect')}
          </Button>
        </div>
      )}
    >
      <form onSubmit={event => { event.preventDefault(); void save() }} style={styles.customForm}>
        <div role="note" style={styles.warningBox}>
          <div>{t('customTrustWarning')}</div>
          {originPreview !== null && (
            <strong data-testid="custom-origin-preview">
              {t('customTargetOrigin').replace('{origin}', originPreview)}
            </strong>
          )}
        </div>

        <label htmlFor="connector-hub-custom-slug" style={styles.label}>{t('customSlugLabel')}</label>
        <div style={styles.slugRow}>
          <code style={styles.slugPrefix}>{CUSTOM_CONNECTOR_PREFIX}</code>
          <Input
            id="connector-hub-custom-slug"
            data-modal-autofocus
            value={slug}
            disabled={busy}
            autoComplete="off"
            spellCheck={false}
            placeholder={t('customSlugPlaceholder')}
            onChange={event => setSlug(event.target.value)}
          />
        </div>
        <div style={styles.hint}>
          {t('customToolPrefixHint').replace('{prefix}', `mcp__${idValid ? normalizedId : `${CUSTOM_CONNECTOR_PREFIX}<slug>`}__*`)}
        </div>

        <label htmlFor="connector-hub-custom-name" style={styles.label}>{t('customNameLabel')}</label>
        <Input
          id="connector-hub-custom-name"
          value={name}
          disabled={busy}
          autoComplete="off"
          placeholder={t('customNamePlaceholder')}
          onChange={event => setName(event.target.value)}
        />

        <label htmlFor="connector-hub-custom-description" style={styles.label}>{t('customDescriptionLabel')}</label>
        <Input
          id="connector-hub-custom-description"
          value={description}
          disabled={busy}
          autoComplete="off"
          placeholder={t('customDescriptionPlaceholder')}
          onChange={event => setDescription(event.target.value)}
        />

        <label htmlFor="connector-hub-custom-url" style={styles.label}>{t('customUrlLabel')}</label>
        <Input
          id="connector-hub-custom-url"
          value={url}
          disabled={busy}
          autoComplete="off"
          spellCheck={false}
          placeholder={t('customUrlPlaceholder')}
          onChange={event => setUrl(event.target.value)}
        />
        <div style={styles.hint}>{t('customUrlHint')}</div>

        <label htmlFor="connector-hub-custom-auth-mode" style={styles.label}>{t('customAuthModeLabel')}</label>
        <select
          id="connector-hub-custom-auth-mode"
          value={authMode}
          disabled={busy}
          style={styles.select}
          onChange={event => changeAuthMode(event.target.value as CustomAuthMode)}
        >
          <option value="bearer">{t('customAuthBearer')}</option>
          <option value="header">{t('customAuthHeader')}</option>
          <option value="query">{t('customAuthQuery')}</option>
          <option value="none">{t('customAuthNone')}</option>
        </select>

        {(authMode === 'header' || authMode === 'query') && (
          <>
            <label htmlFor="connector-hub-custom-auth-name" style={styles.label}>
              {t(authMode === 'header' ? 'customAuthNameHeaderLabel' : 'customAuthNameQueryLabel')}
            </label>
            <Input
              id="connector-hub-custom-auth-name"
              value={authParamName}
              disabled={busy}
              autoComplete="off"
              spellCheck={false}
              onChange={event => setAuthParamName(event.target.value)}
            />
          </>
        )}

        {needsKey && (
          <>
            <label htmlFor="connector-hub-custom-api-key" style={styles.label}>{t('apiKey')}</label>
            <div style={styles.keyInput}>
              <Input
                id="connector-hub-custom-api-key"
                type={showKey ? 'text' : 'password'}
                value={key}
                disabled={busy}
                autoComplete="off"
                spellCheck={false}
                placeholder={t('keyPlaceholder')}
                onChange={event => setKey(event.target.value)}
              />
              <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => setShowKey(value => !value)}>
                {showKey ? t('hideKey') : t('showKey')}
              </Button>
            </div>
          </>
        )}

        <div style={styles.policyToggleRow}>
          <div style={styles.grow}>
            <div><strong>{t('customReadOnlyLabel')}</strong></div>
            <div style={styles.hint}>{t('customReadOnlyHint')}</div>
          </div>
          <Switch
            checked={readOnly}
            disabled={busy}
            label={t('customReadOnlyLabel')}
            onChange={setReadOnly}
          />
        </div>

        <div style={styles.policyToggleRow}>
          <div style={styles.grow}>
            <div><strong>{t('customAllowResourcesLabel')}</strong></div>
            <div style={styles.hint}>{t('customAllowResourcesHint')}</div>
          </div>
          <Switch
            checked={allowResources}
            disabled={busy}
            label={t('customAllowResourcesLabel')}
            onChange={setAllowResources}
          />
        </div>

        <label style={styles.confirmRow}>
          <input
            type="checkbox"
            checked={confirmTrust}
            disabled={busy}
            onChange={event => setConfirmTrust(event.target.checked)}
          />
          <span>{t('customConfirmTrust')}</span>
        </label>

        {error !== null && <div role="alert" style={styles.error}>{error}</div>}
      </form>
    </Modal>
  )
}

function ConnectorIcon({ connector, resolveText, size }: {
  connector: CatalogConnector
  resolveText: (text: LocalizedText) => string
  size: number
}): ReactNode {
  return <img src={connector.icon} alt={resolveText(connector.name)} width={size} height={size} style={styles.icon} />
}

function authLabel(type: CatalogConnector['auth']['type'], t: Translate): string {
  return t(type === 'api-key' ? 'apiKey' : type === 'oauth' ? 'oauth' : 'none')
}

function catalogItemFromView(view: ConnectorView): CatalogConnector {
  const displayName = view.customMeta?.name ?? view.id
  const description = view.customMeta?.description ?? ''
  return {
    id: view.id,
    name: { zh: displayName, en: displayName },
    description: { zh: description, en: description },
    icon: '',
    homepage: '',
    publisher: view.source === 'custom' ? 'BYO' : '',
    official: false,
    remote: view.remote,
    auth: view.auth,
  }
}

function formatReconnectHint(reconnect: ConnectorView['reconnect'], t: Translate): string | null {
  if (!reconnect) return null
  if (reconnect.exhausted) {
    return t('reconnectExhaustedHint').replace('{max}', String(reconnect.maxAttempts))
  }
  if (reconnect.scheduled && reconnect.nextRetryAt) {
    const remainingMs = Date.parse(reconnect.nextRetryAt) - Date.now()
    const seconds = Number.isFinite(remainingMs) ? Math.max(1, Math.ceil(remainingMs / 1000)) : 1
    return t('reconnectScheduledHint')
      .replace('{seconds}', String(seconds))
      .replace('{attempt}', String(reconnect.attempt))
      .replace('{max}', String(reconnect.maxAttempts))
  }
  if (reconnect.attempt > 0) {
    return t('reconnectAttemptHint')
      .replace('{attempt}', String(reconnect.attempt))
      .replace('{max}', String(reconnect.maxAttempts))
  }
  return null
}

function connectorActionableHint(connector: ConnectorView, t: Translate): string | null {
  if (!connector.enabled || connector.status === 'connected' || connector.status === 'connecting') return null
  switch (connector.errorCode) {
    case 'server-name-conflict':
      return t('serverNameConflict').replace('{id}', connector.id)
    case 'oauth-port-conflict': {
      const port = connector.auth.type === 'oauth' && connector.auth.portPolicy === 'fixed'
        ? String(connector.auth.fixedPort)
        : '?'
      return t('oauthPortConflictHint').replace('{port}', port)
    }
    case 'oauth-refresh-failed':
      return t('oauthRefreshFailedHint')
    case 'oauth-reauth-required':
      return t('oauthReauthRequiredHint')
    case 'credential-missing':
      return t('credentialMissingHint')
    case 'keyring-unavailable':
      return t('keyringUnavailableHint')
    case 'upstream-auth-failed':
      return t('upstreamAuthFailedHint')
    case 'upstream-redirect-blocked':
      return t('upstreamRedirectBlockedHint')
    case 'upstream-unreachable':
      return t('upstreamUnreachableHint')
    case 'upstream-timeout':
      return t('upstreamTimeoutHint')
    default:
      return null
  }
}

function formatTime(value: string): string {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString()
}

const styles = {
  page: { padding: 20, display: 'flex', flexDirection: 'column', gap: 16, color: 'var(--dsw-alias-label-primary)' },
  banner: { border: '1px solid var(--dsw-alias-border-l3)', borderRadius: 10, padding: '10px 12px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, color: 'var(--dsw-alias-label-secondary)' },
  discoverContent: { display: 'flex', flexDirection: 'column', gap: 12 },
  discoverToolbar: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' },
  mineToolbar: { display: 'flex', justifyContent: 'flex-end' },
  emptyActions: { display: 'flex', gap: 10, flexWrap: 'wrap', justifyContent: 'center' },
  grid: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 260px), 1fr))', gap: 16 },
  discoverFooter: {
    display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', gap: 12,
    marginTop: 16, paddingTop: 12, borderTop: '1px solid var(--dsw-alias-border-l3)', fontSize: 13,
  },
  footerLink: { color: 'var(--dsw-alias-link)', textDecoration: 'underline', textUnderlineOffset: 3 },
  card: { border: '1px solid var(--dsw-alias-border-l3)', borderRadius: 12, padding: 16, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 12 },
  cardHead: { display: 'flex', alignItems: 'center', gap: 10 },
  grow: sharedUiStyles.grow,
  icon: { borderRadius: 10, objectFit: 'cover', flexShrink: 0 },
  description: { margin: 0, color: 'var(--dsw-alias-label-secondary)', lineHeight: 1.6, minHeight: 44 },
  tags: { display: 'flex', gap: 6, flexWrap: 'wrap' },
  hint: sharedUiStyles.hint,
  list: { display: 'flex', flexDirection: 'column', gap: 10 },
  row: { border: '1px solid var(--dsw-alias-border-l3)', borderRadius: 10, padding: '4px 10px' },
  rowSummary: { display: 'inline-flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' },
  rowActions: { display: 'inline-flex', alignItems: 'center', gap: 6 },
  details: { margin: '8px 0 12px', display: 'grid', gridTemplateColumns: 'max-content minmax(0, 1fr)', gap: '8px 16px', color: 'var(--dsw-alias-label-secondary)', overflowWrap: 'anywhere' },
  toolsDetail: { display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 8 },
  policyToggleRow: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, padding: '10px 12px', border: '1px solid var(--dsw-alias-border-l3)', borderRadius: 10 },
  toolPolicySection: { display: 'flex', flexDirection: 'column', gap: 8 },
  toolPolicyList: { display: 'flex', flexDirection: 'column', gap: 8, maxHeight: 280, overflowY: 'auto', paddingRight: 2 },
  toolPolicyItem: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, padding: '8px 10px', border: '1px solid var(--dsw-alias-border-l3)', borderRadius: 8 },
  toolPolicyHead: { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 6 },
  updateField: { display: 'contents' },
  tool: { display: 'inline-block', margin: '0 6px 4px 0' },
  empty: { minHeight: 220, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 12, color: 'var(--dsw-alias-label-secondary)' },
  muted: sharedUiStyles.muted,
  error: sharedUiStyles.error,
  form: { display: 'flex', flexDirection: 'column', gap: 10 },
  customForm: { display: 'flex', flexDirection: 'column', gap: 10, maxHeight: 'min(62vh, 520px)', overflowY: 'auto', paddingRight: 4 },
  label: { color: 'var(--dsw-alias-label-secondary)', fontSize: 13 },
  keyInput: { display: 'flex', alignItems: 'center', gap: 6 },
  slugRow: { display: 'flex', alignItems: 'center', gap: 6 },
  slugPrefix: { color: 'var(--dsw-alias-label-secondary)', fontSize: 13, flexShrink: 0 },
  warningBox: {
    display: 'flex', flexDirection: 'column', gap: 6,
    padding: '10px 12px', borderRadius: 8,
    border: '1px solid var(--dsw-alias-state-warning-primary, var(--dsw-alias-border-l3))',
    color: 'var(--dsw-alias-label-primary)', fontSize: 13,
  },
  select: {
    height: 34, padding: '0 10px', borderRadius: 8,
    border: '1px solid var(--dsw-alias-border-l3)',
    background: 'transparent', color: 'var(--dsw-alias-label-primary)', fontSize: 13,
  },
  confirmRow: { display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, color: 'var(--dsw-alias-label-primary)', cursor: 'pointer' },
  modalFooter: { display: 'flex', justifyContent: 'flex-end', gap: 8 },
} satisfies Record<string, CSSProperties>
