import type { RpcAnyMethodDeclaration } from '../../core'

/** Every `plugins.*` method, loaded on the first plugin call. */
export async function loadPluginRpcMethods(): Promise<readonly RpcAnyMethodDeclaration[]> {
  const [
    { PLUGIN_METHODS },
    { PLUGIN_VIEW_METHODS },
    { PLUGIN_DEV_EMIT_METHODS },
    { PLUGIN_DEV_REQUEST_METHODS },
    { PLUGIN_INSTALL_METHODS },
    { PLUGIN_REMOTE_FRAME_METHODS }
  ] = await Promise.all([
    import('./plugins'),
    import('./plugin-view'),
    import('./plugin-dev-emit'),
    import('./plugin-dev-request'),
    import('./plugin-install-methods'),
    import('./plugin-remote-frame-methods')
  ])
  return [
    ...PLUGIN_METHODS,
    ...PLUGIN_VIEW_METHODS,
    ...PLUGIN_DEV_EMIT_METHODS,
    ...PLUGIN_DEV_REQUEST_METHODS,
    ...PLUGIN_INSTALL_METHODS,
    ...PLUGIN_REMOTE_FRAME_METHODS
  ]
}
