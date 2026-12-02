import { join } from 'node:path'
import type { Store } from '../../persistence/loading-store/store'
import type { BackendServiceCleanup } from '../../backend/service-composition'
import type { OrcaRuntimeService } from '../../runtime/orca-runtime'
import type { AgentHookServer } from '../../agent-hooks/server/agent-hook-server'
import { getAppEnvironment } from '../../../shared/app-lifecycle/app-environment'
import { pluginHostVersion } from '../../../shared/plugins/installation/plugin-host-version'
import {
  normalizePluginConsents,
  normalizePluginIdList
} from '../../../shared/plugins/approval/plugin-consent-state'
import { ORCA_CLOUD_TEAM_POLICY_FLAGS } from '../../../shared/orca-profiles/orca-cloud-team-policy'
import { getActiveTeamCapabilities } from '../../orca-profiles/cloud-auth/active-team-capabilities'
import { PluginService } from '../../plugins/plugin-service'
import { PluginKillListService } from '../../plugins/catalog/plugin-kill-list-service'
import { PluginImageCache } from '../../plugins/media/plugin-image-cache'
import { getCatalogManagingTeams } from '../../plugins/catalog/plugin-marketplace-team-policy'
import { getPluginsDataDir } from '../../plugins/discovery/plugin-discovery'
import {
  findTeamPluginBlock,
  getRequiredTeamPlugins
} from '../../plugins/installation/plugin-team-install-policy'
import { bindPluginEditorTypography } from '../../plugins/appearance/plugin-editor-typography'
import {
  bindPluginRuntime,
  createPluginAgentStatusForwarder,
  watchPluginWorkspaceContext
} from '../../plugins/runtime/plugin-runtime-binding'
import { projectPluginAgentStatusChangedPayload } from '../../plugins/events/plugin-agent-status-event'
import { emitPluginWorktreeLifecycle } from '../../plugins/events/plugin-worktree-lifecycle-event'
import {
  currentWorkerEntryLayout,
  resolveWorkerThreadEntryPath
} from '../../worker-threads/worker-thread-entry-path'
import {
  createLazyPluginMarketplaceServicesLoader,
  type PluginMarketplaceServicesHost
} from '../../startup/plugin-startup/lazy-plugin-marketplace-services'
import { bindPluginRpcServices } from '../../startup/plugin-startup/main-process-plugin-rpc'

/**
 * Plugins on a headless `orca serve`: the same PluginService, hooks, events and plugin RPC the
 * desktop binds, without windows. Panels and custom editors still need a client that draws them.
 */
export function startOrcadPluginHost(input: {
  runtime: OrcaRuntimeService
  store: Store
  agentHookServer: AgentHookServer
  userDataPath: string
  registerCleanup: (cleanup: BackendServiceCleanup) => void
}): PluginService {
  const { runtime, store, agentHookServer, userDataPath, registerCleanup } = input
  const app = getAppEnvironment()
  const hostVersion = pluginHostVersion(app.getVersion())
  const pluginsDataDir = getPluginsDataDir(userDataPath)
  const pluginSystemEnabled = (): boolean => store.getSettings().pluginSystemEnabled === true
  const host: PluginMarketplaceServicesHost = {
    pluginService: null,
    pluginKillListService: new PluginKillListService({ pluginsDataDir }),
    pluginMarketplaceService: null,
    pluginMarketplaceInstaller: null,
    ensurePluginMarketplaceServices: null
  }
  const killList = host.pluginKillListService!
  const getPluginBlock = (key: string) => killList.find(key) ?? findTeamPluginBlock(key)
  const ensureMarketplaceServices = createLazyPluginMarketplaceServicesLoader({
    core: host,
    store,
    pluginsDataDir,
    userDataPath,
    hostVersion,
    imageCache: new PluginImageCache(join(pluginsDataDir, 'image-cache')),
    getPluginBlock
  })
  host.ensurePluginMarketplaceServices = ensureMarketplaceServices
  let pluginService: PluginService | null = null
  pluginService = new PluginService({
    userDataPath,
    hostVersion,
    isPluginSystemEnabled: () =>
      pluginSystemEnabled() &&
      getActiveTeamCapabilities()?.flags[ORCA_CLOUD_TEAM_POLICY_FLAGS.plugins] !== false,
    getDisabledPlugins: () => normalizePluginIdList(store.getSettings().disabledPlugins),
    getRequiredPlugins: getRequiredTeamPlugins,
    getCatalogManagingTeams: (source) =>
      getCatalogManagingTeams(source, getActiveTeamCapabilities()),
    getPluginConsents: () => normalizePluginConsents(store.getSettings().pluginConsents),
    getDevPluginPaths: () => normalizePluginIdList(store.getSettings().devPluginPaths),
    getPluginKillListEntry: getPluginBlock,
    // Plain Node forks the worker host from beside this bundle, like orcad's other workers.
    hostEntryPath: resolveWorkerThreadEntryPath(
      currentWorkerEntryLayout(__dirname),
      'plugin-host-entry.js'
    ),
    editorTypography: bindPluginEditorTypography(store, () => pluginService)
  })
  const service = pluginService
  host.pluginService = service

  killList.onChanged(() => {
    void service
      .reconcileActivationState()
      .catch((error) =>
        console.warn('[plugins] failed to apply plugin safety-list refresh:', error)
      )
  })
  const syncKillList = (enabled: boolean): void => {
    // Packaged only, as on desktop: dev and e2e runs must not reach the network unasked.
    if (!app.isPackaged()) {
      return
    }
    if (enabled) {
      void killList
        .refresh()
        .catch((error) =>
          console.warn('[plugins] failed to refresh plugin safety list; using cached state:', error)
        )
    }
    killList.syncPeriodicRefresh(enabled)
  }
  const stopSettings = store.onSettingsChanged((updates) => {
    if (updates.pluginSystemEnabled !== undefined) {
      syncKillList(updates.pluginSystemEnabled === true)
    }
    if ('pluginSystemEnabled' in updates || 'devPluginPaths' in updates) {
      void service.refresh().catch((error) => {
        console.warn('[plugins] failed to apply plugin settings change:', error)
      })
    }
  })

  const delegate = bindPluginRuntime(service, runtime, agentHookServer)
  bindPluginRpcServices(store, service, ensureMarketplaceServices)
  const forwardAgentStatus = createPluginAgentStatusForwarder(delegate, service)
  const stopAgentStatus = agentHookServer.subscribeEnrichedStatus((enriched) => {
    const payload = projectPluginAgentStatusChangedPayload(enriched, store)
    if (payload) {
      forwardAgentStatus(payload, enriched.terminalHandle)
    }
  })
  const stopWorkspaceContext = watchPluginWorkspaceContext({
    delegate,
    events: service,
    onSessionWritten: (listener) => store.onWorkspaceSessionWritten(listener),
    onStateWritten: (listener) => store.onStateWritten(listener)
  })
  const stopWorktreeLifecycle = runtime.onWorktreeLifecycle((event) =>
    emitPluginWorktreeLifecycle(service, event)
  )

  void killList
    .initialize()
    .catch((error) => console.warn('[plugins] failed to load plugin safety list:', error))
  syncKillList(pluginSystemEnabled())
  // Discovery only: workers start on their first hook, event, command or request.
  void service
    .initialize()
    .catch((error) => console.warn('[plugins] failed to initialize plugin service:', error))

  registerCleanup(async () => {
    stopSettings()
    stopAgentStatus()
    stopWorkspaceContext()
    stopWorktreeLifecycle()
    killList.dispose()
    await service.dispose()
  })
  return service
}
