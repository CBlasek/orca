import {
  parsePluginFrameUrl,
  pluginFrameKey,
  pluginFrameOrigin,
  pluginFramePartition
} from '../../../../shared/plugins/frames/plugin-frame-guest'
import type { PluginFrameGuest } from '../../../../shared/plugins/frames/plugin-frame-bridge'
import { remotePluginFrameIdentity } from '../../../../shared/plugins/frames/remote-plugin-frame'
import { ensurePluginFrameSession } from './plugin-frame-guest-sessions'
import { registerRemotePluginFrame } from './plugin-frame-remote-guests'

/**
 * Where a paired server's panel loads on this computer: a guest partition of its own for that
 * server and plugin, every request relayed to the server. Null when isolation is unavailable.
 */
export async function prepareRemotePluginFrameGuest(args: {
  environmentId: string
  pluginKey: string
  guestPath: string
  dev?: boolean
}): Promise<PluginFrameGuest | null> {
  const frameKey = pluginFrameKey(remotePluginFrameIdentity(args.environmentId, args.pluginKey))
  const url = `${pluginFrameOrigin(frameKey)}/${args.guestPath.replace(/^\/+/, '')}`
  // Why parse: the server names the path; it must stay inside this guest's own origin.
  if (parsePluginFrameUrl(url)?.frameKey !== frameKey) {
    return null
  }
  registerRemotePluginFrame(frameKey, {
    environmentId: args.environmentId,
    pluginKey: args.pluginKey
  })
  try {
    // Why before answering: the guest must never start on a session whose proxy is not pinned.
    await ensurePluginFrameSession(frameKey, args.pluginKey)
  } catch (error) {
    console.warn(`[plugins] remote frame session for ${args.pluginKey} is unavailable:`, error)
    return null
  }
  return {
    partition: pluginFramePartition(frameKey),
    url,
    ...(args.dev ? { dev: true as const } : {})
  }
}
