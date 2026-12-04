import { createContext, useContext } from 'react'
import type { PluginHostCallOutcome } from '../../../../../shared/plugins/frames/plugin-protocol'
import type {
  PluginPanelStateRequest,
  PluginPanelStateResult
} from '../../../../../shared/plugins/declarative/plugin-declarative-panel-state'
import type { RemotePluginPanelPushFrame } from '../../../../../shared/plugins/frames/remote-plugin-frame'
import { runtimePluginPanelAction } from '@/runtime/plugins/runtime-plugin-client'
import { callRuntimeRpc } from '@/runtime/rpc/calls/runtime-rpc-call'
import { subscribeRuntimeRpc } from '@/runtime/rpc/subscriptions/runtime-rpc-subscribe'
import { callPanelActionViaPreload, type PanelActionCall } from './plugin-frame-host'

export type PluginPanelImageBytes = { contentType: string; bytes: Uint8Array }

/**
 * Where an open panel's host calls go: this computer's main process for its own plugins, or the
 * paired server the plugin runs on. Every call of one panel goes to the host that issued its
 * session, never to another.
 */
export type PluginPanelTransport = {
  /** The paired server, or null for this computer. */
  environmentId: string | null
  panelAction: (call: PanelActionCall) => Promise<PluginHostCallOutcome>
  /** A components panel's persisted atoms; null where the host cannot store them. */
  panelState: (request: PluginPanelStateRequest) => Promise<PluginPanelStateResult | null>
  /** A components panel's image file, read inside the plugin. */
  panelImage: (args: {
    sessionToken: string
    path: string
  }) => Promise<PluginPanelImageBytes | null>
  /**
   * One open panel's worker posts, events and data changes; returns unsubscribe. `onSessionEnd`
   * runs when the host ends the stream because the panel session is gone (remote hosts only).
   */
  subscribePanelPush:
    | ((
        sessionToken: string,
        listener: (push: unknown) => void,
        onSessionEnd?: () => void
      ) => () => void)
    | null
}

// Why getters: tests and older preloads swap or lack `window.api.plugins` after this module loads.
export const LOCAL_PLUGIN_PANEL_TRANSPORT: PluginPanelTransport = {
  environmentId: null,
  panelAction: callPanelActionViaPreload,
  panelState: (request) => {
    const panelState = window.api?.plugins?.panelState
    return panelState ? panelState(request) : Promise.resolve(null)
  },
  panelImage: (args) => {
    const read = window.api?.plugins?.panelImage
    return read ? read(args) : Promise.resolve(null)
  },
  get subscribePanelPush() {
    return window.api?.plugins?.subscribePanelPush ?? null
  }
}

function base64Bytes(value: string): Uint8Array {
  const binary = atob(value)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index)
  }
  return bytes
}

function readPushFrame(value: unknown): RemotePluginPanelPushFrame | null {
  if (typeof value !== 'object' || value === null || !('type' in value)) {
    return null
  }
  if (
    value.type === 'ready' &&
    'subscriptionId' in value &&
    typeof value.subscriptionId === 'string'
  ) {
    return { type: 'ready', subscriptionId: value.subscriptionId }
  }
  if (value.type === 'push' && 'push' in value) {
    return { type: 'push', push: value.push }
  }
  if (value.type !== 'end') {
    return null
  }
  return 'reason' in value && typeof value.reason === 'string'
    ? { type: 'end', reason: value.reason }
    : { type: 'end' }
}

/** A paired server's push stream for one panel session, shared by that session's frames. */
function subscribeRemotePanelPush(
  environmentId: string,
  sessionToken: string,
  listener: (push: unknown) => void,
  onSessionEnd?: () => void
): () => void {
  const target = { kind: 'environment' as const, environmentId }
  let stopped = false
  let ready = false
  let subscriptionId: string | null = null
  let unsubscribe: (() => void) | null = null
  // Why only after ready, or on an explicit refusal: a host without the stream must not loop reloads.
  const ended = (refused: boolean): void => {
    if (!stopped && (ready || refused)) {
      stopped = true
      stop()
      onSessionEnd?.()
    }
  }
  const stop = (): void => {
    unsubscribe?.()
    unsubscribe = null
    if (subscriptionId) {
      void callRuntimeRpc(target, 'plugins.panelPushUnsubscribe', { subscriptionId }).catch(
        () => undefined
      )
      subscriptionId = null
    }
  }
  void subscribeRuntimeRpc(
    target,
    'plugins.panelPush',
    { sessionToken },
    {
      onEvent: (result) => {
        const frame = readPushFrame(result)
        if (!frame) {
          return
        }
        if (frame.type === 'ready') {
          subscriptionId = frame.subscriptionId
          ready = true
          // Stopped before the host answered: end the host's stream now that it has an id.
          if (stopped) {
            stop()
          }
        } else if (!stopped && frame.type === 'push') {
          listener(frame.push)
        } else if (!stopped && frame.type === 'end') {
          ended(frame.reason === 'invalid panel session')
        }
      },
      // A dropped stream after it worked means the session went with its connection.
      onError: () => ended(false),
      onClose: () => ended(false)
    }
  )
    .then((handle) => {
      unsubscribe = handle.unsubscribe
      if (stopped) {
        stop()
      }
    })
    .catch(() => undefined)
  return () => {
    if (!stopped) {
      stopped = true
      stop()
    }
  }
}

const remoteTransports = new Map<string, PluginPanelTransport>()

/** One stable transport per paired server, so hooks depending on it do not re-run each render. */
export function remotePluginPanelTransport(environmentId: string): PluginPanelTransport {
  let transport = remoteTransports.get(environmentId)
  if (!transport) {
    const target = { kind: 'environment' as const, environmentId }
    transport = {
      environmentId,
      panelAction: (call) => runtimePluginPanelAction(environmentId, call),
      panelState: (request) =>
        callRuntimeRpc<PluginPanelStateResult>(target, 'plugins.panelState', request),
      panelImage: async (args) => {
        const image = await callRuntimeRpc<{ contentType: string; body: string } | null>(
          target,
          'plugins.panelImage',
          args
        )
        return image ? { contentType: image.contentType, bytes: base64Bytes(image.body) } : null
      },
      subscribePanelPush: (sessionToken, listener, onSessionEnd) =>
        subscribeRemotePanelPush(environmentId, sessionToken, listener, onSessionEnd)
    }
    remoteTransports.set(environmentId, transport)
  }
  return transport
}

export function pluginPanelTransportFor(
  environmentId: string | null | undefined
): PluginPanelTransport {
  return environmentId ? remotePluginPanelTransport(environmentId) : LOCAL_PLUGIN_PANEL_TRANSPORT
}

export const PluginPanelTransportContext = createContext<PluginPanelTransport>(
  LOCAL_PLUGIN_PANEL_TRANSPORT
)

export function usePluginPanelTransport(): PluginPanelTransport {
  return useContext(PluginPanelTransportContext)
}
