import type { PluginHostListEntry } from '../../../../shared/plugins/plugin-list-entry'
import type {
  PluginFrameEntry,
  PluginFrameTheme
} from '../../../../shared/plugins/frames/plugin-frame-bridge'
import type { RemotePluginFrameOpen } from '../../../../shared/plugins/frames/remote-plugin-frame'
import { RuntimeRpcCallError } from '../rpc/calls/runtime-rpc-result'
import type { PluginHostCallOutcome } from '../../../../shared/plugins/frames/plugin-protocol'
import { callRuntimeRpc } from '../rpc/calls/runtime-rpc-call'
import { runtimeRpcTargetForAuthorityKey } from '../rpc/targets/runtime-client-target'
import { getResolvedExecutionHostIdForWorktree } from '@/lib/workspace/ownership/resolved-worktree-execution-host'
import type { WorktreeRuntimeOwnerState } from '@/lib/workspace/ownership/worktree-runtime-owner-state'

/**
 * The paired server whose plugins the focused workspace uses: its id, null for this computer's
 * own plugins (local and direct-SSH workspaces), or undefined while ownership is unresolved,
 * which is never permission to run anything locally.
 */
export function pluginRuntimeOwner(state: WorktreeRuntimeOwnerState): string | null | undefined {
  // Why not the focused server setting: with no workspace there is no owner to route by, and
  // this computer's own plugins are the ones its sidebar shows.
  if (!state.activeWorktreeId) {
    return null
  }
  // Without paired servers every owner is this app; skip building the owner index.
  if (state.runtimeEnvironmentCatalogHydrated && state.runtimeEnvironments?.length === 0) {
    return null
  }
  const hostId = getResolvedExecutionHostIdForWorktree(state, state.activeWorktreeId)
  if (!hostId) {
    return undefined
  }
  const target = runtimeRpcTargetForAuthorityKey(hostId)
  return target?.kind === 'environment' ? target.environmentId : null
}

function environment(environmentId: string): { kind: 'environment'; environmentId: string } {
  return { kind: 'environment', environmentId }
}

export function listRuntimePlugins(environmentId: string): Promise<PluginHostListEntry[]> {
  return callRuntimeRpc(environment(environmentId), 'plugins.list', undefined, {
    background: true
  })
}

export function readRuntimePluginPanel(
  environmentId: string,
  pluginKey: string,
  panelId: string
): Promise<PluginFrameEntry | null> {
  return callRuntimeRpc(environment(environmentId), 'plugins.readPanelEntry', {
    pluginKey,
    panelId
  })
}

export function invokeRuntimePluginCommand(
  environmentId: string,
  pluginKey: string,
  commandId: string
): Promise<unknown> {
  return callRuntimeRpc(environment(environmentId), 'plugins.invokeCommand', {
    pluginKey,
    commandId
  })
}

export async function runtimePluginPanelAction(
  environmentId: string,
  args: {
    sessionToken: string
    action: string
    params?: unknown
  }
): Promise<PluginHostCallOutcome> {
  const result = await callRuntimeRpc<{ outcome: PluginHostCallOutcome }>(
    environment(environmentId),
    'plugins.panelAction',
    args
  )
  return result.outcome
}

/**
 * A paired server's panel as a guest on this computer: the server issues the session and serves
 * the files, this computer runs the guest. Falls back to the server's srcdoc entry (plain HTML
 * panels only) when the server predates remote guests.
 */
export async function openRuntimePluginPanel(
  environmentId: string,
  pluginKey: string,
  panelId: string,
  theme: PluginFrameTheme
): Promise<PluginFrameEntry | null> {
  let opened: RemotePluginFrameOpen | null
  try {
    opened = await callRuntimeRpc<RemotePluginFrameOpen | null>(
      environment(environmentId),
      'plugins.openRemoteFrame',
      { pluginKey, panelId }
    )
  } catch (error) {
    if (error instanceof RuntimeRpcCallError && error.code === 'method_not_found') {
      return readRuntimePluginPanel(environmentId, pluginKey, panelId)
    }
    throw error
  }
  const prepare = window.api?.plugins?.prepareRemoteFrameGuest
  if (!opened || !prepare) {
    return null
  }
  const guest = await prepare({
    environmentId,
    pluginKey,
    guestPath: opened.guestPath,
    ...(opened.dev ? { dev: true } : {}),
    theme
  })
  if (!guest) {
    return null
  }
  return {
    html: '',
    sessionToken: opened.sessionToken,
    guest,
    ...(opened.ui === 'components' ? { ui: 'components' as const } : {})
  }
}
