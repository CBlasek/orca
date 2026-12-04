import { defineMethod, defineStreamingMethod, type RpcContext } from '../../core'
import {
  PluginFrameAssetParams,
  PluginOpenRemoteFrameParams,
  PluginPanelImageParams,
  PluginPanelPushParams,
  PluginPanelPushUnsubscribeParams,
  PluginPanelStateParams
} from '../../../../../shared/rpc-contract/plugins/plugins-params'
import type { PluginService } from '../../../../plugins/plugin-service'
import { getPluginsDataDir } from '../../../../plugins/discovery/plugin-discovery'
import { handlePluginPanelStateRequest } from '../../../../plugins/panels/panel-lifetime/plugin-panel-state'
import { readPluginPanelImage } from '../../../../plugins/panels/panel-lifetime/plugin-panel-image'
import type {
  RemotePluginFrameAsset,
  RemotePluginFrameOpen
} from '../../../../../shared/plugins/frames/remote-plugin-frame'
import {
  remoteGuestPath,
  serveRemotePluginFrameAsset,
  serviceRemotePluginFrameLookup
} from '../../../../plugins/panels/remote/plugin-remote-frame-assets'
import { requirePluginService } from './plugins'

/**
 * A paired desktop runs a server plugin's declarative or isolated panel in a guest on its own
 * machine. Its guest's documents, modules and assets come from here, served by the same handler
 * (containment, integrity, transpiling) a local guest uses, and its components-panel state, images
 * and pushes ride the same panel session as `plugins.panelAction`.
 */

function rpcPanelOwner(context: RpcContext): string {
  // Must match plugins.ts: the session readPanelEntry/openRemoteFrame issued belongs to this owner.
  return `runtime:${context.connectionId ?? context.clientId ?? 'local'}`
}

function bindRpcPanelOwner(service: PluginService, context: RpcContext): string {
  const ownerKey = rpcPanelOwner(context)
  service.panels.bindOwnerSignal(ownerKey, context.signal)
  return ownerKey
}

let panelPushSubscriptionSeq = 0

export const PLUGIN_REMOTE_FRAME_STREAMING_METHOD_NAMES = ['plugins.panelPush'] as const

export const PLUGIN_REMOTE_FRAME_METHODS = [
  defineMethod({
    name: 'plugins.openRemoteFrame',
    permission: 'host-admin',
    params: PluginOpenRemoteFrameParams,
    handler: async (params, context): Promise<RemotePluginFrameOpen | null> => {
      const service = requirePluginService()
      await service.whenReady()
      const ownerKey = bindRpcPanelOwner(service, context)
      // Why no shell: the desktop guest loads (and this host verifies) its own document.
      const entry = await service.panels.open(
        ownerKey,
        params.pluginKey,
        params.panelId,
        undefined,
        {
          shell: false
        }
      )
      if (!entry) {
        return null
      }
      const plugin = service.findApprovedPlugin(params.pluginKey, true)
      const guestPath = plugin ? remoteGuestPath(plugin, params.panelId) : null
      if (context.signal?.aborted || !plugin || !guestPath) {
        service.panels.revokeSession(ownerKey, entry.sessionToken)
        return null
      }
      return {
        sessionToken: entry.sessionToken,
        ...(entry.ui === 'components' ? { ui: 'components' as const } : {}),
        guestPath,
        ...(plugin.isDev ? { dev: true as const } : {})
      }
    }
  }),
  defineMethod({
    // Why host-admin: it reads any approved plugin's files; panel calls already need host-admin.
    name: 'plugins.frameAsset',
    permission: 'host-admin',
    params: PluginFrameAssetParams,
    handler: async (params): Promise<RemotePluginFrameAsset> => {
      const service = requirePluginService()
      await service.whenReady()
      return serveRemotePluginFrameAsset(serviceRemotePluginFrameLookup(service), params)
    }
  }),
  defineMethod({
    name: 'plugins.panelState',
    permission: 'host-admin',
    params: PluginPanelStateParams,
    handler: async (params, context) => {
      const service = requirePluginService()
      await service.whenReady()
      const owner = bindRpcPanelOwner(service, context)
      return handlePluginPanelStateRequest(
        {
          pluginsDataDir: getPluginsDataDir(service.options.userDataPath),
          resolveComponentsPanel: (token) => service.panels.componentsPanelPlugin(owner, token)
        },
        params
      )
    }
  }),
  defineMethod({
    name: 'plugins.panelImage',
    permission: 'host-admin',
    params: PluginPanelImageParams,
    handler: async (params, context) => {
      const service = requirePluginService()
      await service.whenReady()
      const owner = bindRpcPanelOwner(service, context)
      const image = await readPluginPanelImage(
        { resolveComponentsPanelRoot: (token) => service.panels.componentsPanelRoot(owner, token) },
        params
      )
      return image
        ? { contentType: image.contentType, body: Buffer.from(image.bytes).toString('base64') }
        : null
    }
  }),
  defineStreamingMethod({
    // One open remote panel's worker posts, events and data changes, as `plugins:panelPush` does
    // for the desktop's own panels. Ends with the panel session or the connection.
    name: 'plugins.panelPush',
    permission: 'host-admin',
    params: PluginPanelPushParams,
    handler: async (params, context, emit) => {
      const service = requirePluginService()
      await service.whenReady()
      const owner = bindRpcPanelOwner(service, context)
      const session = service.panels.sessionCaller(owner, params.sessionToken)
      if (!session) {
        emit({ type: 'end', reason: 'invalid panel session' })
        return
      }
      const { runtime, connectionId } = context
      const subscriptionId = `plugin-panel-push-${connectionId ?? 'inproc'}-${++panelPushSubscriptionSeq}`
      await new Promise<void>((resolve) => {
        let ended = false
        let stop: (() => void) | null = null
        const sessionAlive = (): boolean =>
          service.panels.sessionCaller(owner, params.sessionToken) !== null
        const end = (reason?: string): void => {
          if (ended) {
            return
          }
          ended = true
          stop?.()
          emit(reason ? { type: 'end', reason } : { type: 'end' })
          resolve()
        }
        runtime.registerSubscriptionCleanup(subscriptionId, () => end(), connectionId)
        context.signal?.addEventListener('abort', () => end(), { once: true })
        void service.panelBridge
          .open(
            session.caller,
            session.pluginKey,
            (push) => {
              if (!ended) {
                emit({ type: 'push', push })
              }
            },
            // Revoked, reloaded or disabled: the desktop re-opens the panel.
            () => end('invalid panel session')
          )
          .then((stopChannel) => {
            if (ended) {
              stopChannel()
              return
            }
            stop = stopChannel
            // The session may have closed while the channel opened.
            if (!sessionAlive()) {
              end('invalid panel session')
              return
            }
            emit({ type: 'ready', subscriptionId })
          })
          .catch(() => end())
      })
    }
  }),
  defineMethod({
    name: 'plugins.panelPushUnsubscribe',
    permission: 'host-admin',
    params: PluginPanelPushUnsubscribeParams,
    handler: async (params, { runtime, connectionId }) => {
      // Only the connection that opened a stream may end it.
      const unsubscribed = runtime.cleanupSubscriptionIfOwnedByConnection(
        params.subscriptionId,
        connectionId
      )
      return { unsubscribed }
    }
  })
]
