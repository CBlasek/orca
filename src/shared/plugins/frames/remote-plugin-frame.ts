/**
 * A paired desktop runs a server plugin's panel guest on its own machine; the guest's files come
 * from the server over `plugins.frameAsset` (see plugin-remote-frame-methods.ts).
 */

/** Past this one relayed file is refused: one RPC answer must fit a websocket frame as base64. */
export const REMOTE_PLUGIN_FRAME_ASSET_MAX_BYTES = 4 * 1024 * 1024

/** `plugins.openRemoteFrame`: a panel session plus where its guest starts. */
export type RemotePluginFrameOpen = {
  sessionToken: string
  ui?: 'components'
  /** Path and query of the guest's first document inside the plugin's frame origin. */
  guestPath: string
  dev?: true
}

/** `plugins.frameAsset`: one response of the server's frame handler, body as base64. */
export type RemotePluginFrameAsset = {
  status: number
  contentType: string
  body: string
}

/** `plugins.panelPush` stream frames. */
export type RemotePluginPanelPushFrame =
  | { type: 'ready'; subscriptionId: string }
  | { type: 'push'; push: unknown }
  | { type: 'end'; reason?: string }

/** Frame key of a remote plugin's guest partition: one per paired host and plugin. */
export function remotePluginFrameIdentity(environmentId: string, pluginKey: string): string {
  return `remote:${environmentId}\0${pluginKey}`
}
