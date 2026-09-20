import { createContext, useContext } from 'react'
import type { PluginHostCallOutcome } from '../../../../../shared/plugins/frames/plugin-protocol'
import { runtimePluginPanelAction } from '@/runtime/plugins/runtime-plugin-client'
import { callPanelActionViaPreload, type PanelActionCall } from './plugin-frame-host'

/**
 * Where an open panel's host calls go: this computer's main process for its own plugins, or the
 * paired server the plugin runs on. Every call of one panel goes to the host that issued its
 * session, never to another.
 */
export type PluginPanelTransport = {
  /** The paired server, or null for this computer. */
  environmentId: string | null
  panelAction: (call: PanelActionCall) => Promise<PluginHostCallOutcome>
}

export const LOCAL_PLUGIN_PANEL_TRANSPORT: PluginPanelTransport = {
  environmentId: null,
  panelAction: callPanelActionViaPreload
}

const remoteTransports = new Map<string, PluginPanelTransport>()

/** One stable transport per paired server, so hooks depending on it do not re-run each render. */
export function remotePluginPanelTransport(environmentId: string): PluginPanelTransport {
  let transport = remoteTransports.get(environmentId)
  if (!transport) {
    transport = {
      environmentId,
      panelAction: (call) => runtimePluginPanelAction(environmentId, call)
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
