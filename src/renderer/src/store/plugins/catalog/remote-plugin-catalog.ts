import { installWindowVisibilityTimeoutPoller } from '@/lib/window-activity/window-visibility-timeout-poller'
import { useEffect } from 'react'
import { create } from 'zustand'
import { useAppStore } from '@/store/index'
import { listRuntimePlugins, pluginRuntimeOwner } from '@/runtime/plugins/runtime-plugin-client'
import type { PluginHostListEntry } from '../../../../../shared/plugins/plugin-list-entry'

/** Same values as plugin-contribution-catalog's PluginPanelsFetchStatus (no import cycle). */
type RemotePluginFetchStatus = 'idle' | 'loading' | 'ready' | 'error'

export type RemotePluginCatalog = {
  plugins: PluginHostListEntry[]
  fetchStatus: RemotePluginFetchStatus
  panelErrors: Record<string, true>
}
const emptyCatalog: RemotePluginCatalog = { plugins: [], fetchStatus: 'loading', panelErrors: {} }
export const useRemotePluginPanelsStore = create<{ catalogs: Record<string, RemotePluginCatalog> }>(
  () => ({ catalogs: {} })
)
const subscriptions = new Map<string, { count: number; dispose: () => void }>()

/** One polling loop per paired host in use: a host sends no plugin-change events to clients. */
export function subscribeRemotePlugins(environmentId: string): () => void {
  const existing = subscriptions.get(environmentId)
  if (existing) {
    existing.count += 1
  } else {
    let disposed = false
    const publish = (catalog: RemotePluginCatalog): void => {
      if (!disposed) {
        useRemotePluginPanelsStore.setState((state) => {
          const installed = new Set<string>(
            catalog.plugins.flatMap((plugin) => plugin.panels.map((panel) => panel.tabKey))
          )
          const panelErrors: Record<string, true> = {}
          for (const key of Object.keys(state.catalogs[environmentId]?.panelErrors ?? {})) {
            if (installed.has(key)) {
              panelErrors[key] = true
            }
          }
          return { catalogs: { ...state.catalogs, [environmentId]: { ...catalog, panelErrors } } }
        })
      }
    }
    let lastList: string | null = null
    let failures = 0
    const refresh = async (): Promise<void> => {
      try {
        const plugins = await listRuntimePlugins(environmentId)
        failures = 0
        // Why: an unchanged list keeps its identity, so open panels are not re-derived each poll.
        const serialized = JSON.stringify(plugins)
        if (serialized !== lastList) {
          lastList = serialized
          publish({ plugins, fetchStatus: 'ready', panelErrors: {} })
        }
      } catch {
        // Offline and unsupported hosts must not leave executable stale contributions; one missed
        // poll (a reconnect) keeps them, so an open panel's guest survives a blip.
        failures += 1
        if (failures >= 2 || lastList === null) {
          lastList = null
          publish({ plugins: [], fetchStatus: 'error', panelErrors: {} })
        }
      }
    }
    const stopPolling = installWindowVisibilityTimeoutPoller({
      run: refresh,
      getDelayMs: () => 10_000
    })
    subscriptions.set(environmentId, {
      count: 1,
      dispose: () => {
        disposed = true
        stopPolling()
        useRemotePluginPanelsStore.setState((state) => {
          const catalogs = { ...state.catalogs }
          delete catalogs[environmentId]
          return { catalogs }
        })
      }
    })
  }
  let released = false
  return () => {
    if (released) {
      return
    }
    released = true
    const entry = subscriptions.get(environmentId)
    if (entry && --entry.count === 0) {
      entry.dispose()
      subscriptions.delete(environmentId)
    }
  }
}

export function useRemotePluginCatalog(): RemotePluginCatalog & {
  environmentId: string | null | undefined
} {
  const environmentId = useAppStore(pluginRuntimeOwner)
  const catalog = useRemotePluginPanelsStore((state) =>
    environmentId ? (state.catalogs[environmentId] ?? emptyCatalog) : emptyCatalog
  )
  useEffect(
    () => (environmentId ? subscribeRemotePlugins(environmentId) : undefined),
    [environmentId]
  )
  return { ...catalog, environmentId }
}

export function setRemotePluginPanelHealth(
  environmentId: string,
  tabKey: string,
  health: 'healthy' | 'error'
): void {
  useRemotePluginPanelsStore.setState((state) => {
    const catalog = state.catalogs[environmentId]
    if (!catalog) {
      return state
    }
    // Why: sidebar badges subscribe to this map; an unchanged health must keep its identity.
    if ((health === 'error') === (catalog.panelErrors[tabKey] === true)) {
      return state
    }
    const panelErrors = { ...catalog.panelErrors }
    if (health === 'error') {
      panelErrors[tabKey] = true
    } else {
      delete panelErrors[tabKey]
    }
    return { catalogs: { ...state.catalogs, [environmentId]: { ...catalog, panelErrors } } }
  })
}
