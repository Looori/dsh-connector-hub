import { resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { getStoredConnector } from '../shared/config'
import { CatalogService } from './catalog'
import { CredentialGateway } from './gateway'
import { MountManager } from './mounts'
import { OAuthManager } from './oauth'
import { OAuthTokenRefresher } from './oauth-refresh'
import { registerHostRoutes } from './routes'
import { KeychainSecretStore } from './secrets'
import { ConnectorHubService } from './service'
import { SessionConnectorEnforcer } from './session-enforcement'
import { SessionPolicyStore } from './session-store'
import { ConnectorStore } from './store'
import { publicToolName } from './tools-compat'

export const name = 'connector-hub'

export interface ConnectorHubConfig {
  catalogUrl?: string
}

/** Compose the Host services against the rc.5 Cordis boundary. */
export async function apply(ctx: Context, config: ConnectorHubConfig = {}): Promise<void> {
  const dshHome = resolveDshHome()
  const store = new ConnectorStore(dshHome)
  await store.read()
  const sessionStore = new SessionPolicyStore(dshHome)
  await sessionStore.read()
  const secrets = new KeychainSecretStore(undefined, {
    lockDirectory: resolve(dshHome, 'connector-hub', 'locks'),
  })
  const reauthRequired = new Set<string>()
  let mounts: MountManager | undefined
  let gatewayRef: CredentialGateway | undefined
  const enforcer = new SessionConnectorEnforcer(ctx, sessionStore, {
    knownToolNames: () => {
      const connectors = store.snapshot()?.connectors ?? {}
      const names = new Set<string>()
      for (const [id, connector] of Object.entries(connectors)) {
        names.add(publicToolName(id, 'load_tools'))
        for (const tool of gatewayRef?.getDiscoveredTools(id) ?? []) {
          names.add(publicToolName(id, tool.name))
        }
        for (const disabledTool of connector.toolPolicy?.disabledTools ?? []) {
          names.add(publicToolName(id, disabledTool))
        }
      }
      return [...names]
    },
  })
  enforcer.install()
  const oauthTokens = new OAuthTokenRefresher({
    secrets,
    dshHome,
    onReauthRequired: id => {
      reauthRequired.add(id)
      mounts?.cancelRetry(id)
      void mounts?.unmount(id).catch(() => {})
    },
  })
  const gateway = await CredentialGateway.start({
    getConnector: async id => {
      let config = store.snapshot()
      try {
        const reloaded = await store.reloadIfChanged()
        config = reloaded.config
        if (reloaded.changed) void mounts?.reconcile(config.connectors).catch(() => {})
      } catch {
        // Keep the last valid in-memory snapshot if connectors.json is transiently unreadable.
      }
      return getStoredConnector(config?.connectors, id)
    },
    secrets,
    oauthRefresher: oauthTokens,
  })
  gatewayRef = gateway
  try {
    const catalog = new CatalogService({ dshHome, catalogUrl: config.catalogUrl })
    mounts = new MountManager({
      context: ctx,
      gateway,
      onChanged: () => enforcer.syncAll(),
      shouldRetry: id => !reauthRequired.has(id) && getStoredConnector(store.snapshot()?.connectors, id)?.enabled === true,
      getSecrets: async id => {
        const stored = getStoredConnector(store.snapshot()?.connectors, id)
        if (!stored || stored.auth.type === 'none') return []
        const secret = await secrets.read(id).catch(() => null)
        if (!secret) return []
        if ('apiKey' in secret) return [secret.apiKey]
        return [secret.tokens.access_token, secret.tokens.refresh_token]
      },
    })
    const oauth = new OAuthManager()
    const service = new ConnectorHubService({
      catalog, store, sessionStore, enforcer, secrets, mounts, gateway, oauth, oauthTokens, reauthRequired,
    })
    await service.start()

    ctx.effect(() => async () => {
      enforcer.dispose()
      await oauth.close()
      await mounts?.dispose()
      await gateway.close()
    }, 'connector-hub: runtime')
    ctx.inject(['connection'], scope => registerHostRoutes(scope, service, store))
  } catch (error) {
    enforcer.dispose()
    await gateway.close()
    throw error
  }
}
