import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { PluginFrameTheme } from '../../../../shared/plugins/frames/plugin-frame-bridge'
import {
  pluginDeclarativeHostUrl,
  pluginFrameKey,
  pluginFrameOrigin,
  pluginFrameUrl
} from '../../../../shared/plugins/frames/plugin-frame-guest'
import {
  REMOTE_PLUGIN_FRAME_ASSET_MAX_BYTES,
  type RemotePluginFrameAsset
} from '../../../../shared/plugins/frames/remote-plugin-frame'
import type { PluginService } from '../../plugin-service'
import type { ValidDiscoveredPlugin } from '../../discovery/plugin-discovery'
import { pluginFrameContentRevision } from '../../development/plugin-dev-revision'
import { createPluginFrameRequestHandler } from '../plugin-frame-protocol'
import type { PluginSourceModuleCompiler } from '../frame-serving/plugin-frame-module-transform'
import { resolveMainBundleDir } from '../../../worker-threads/worker-thread-entry-path'

/**
 * The host side of a paired desktop's remote panel guest: each relayed `orca-plugin-frame://`
 * request is answered by the same handler (containment, integrity, transpiling, `__orca/` files)
 * a local guest's partition uses.
 */

function findApprovedPluginByFrameKey(
  service: PluginService,
  frameKey: string
): ValidDiscoveredPlugin | null {
  for (const discovered of service.getDiscovered()) {
    const pluginKey = discovered.pluginKey
    if (pluginKey && pluginFrameKey(pluginKey) === frameKey) {
      return service.findApprovedPlugin(pluginKey, true)
    }
  }
  return null
}

// orcad ships the runtime next to its server bundle; the desktop app and a checkout keep it in
// resources/ two levels above the main bundle.
function readDeclarativeRuntime(): Promise<Uint8Array> {
  const bundleDir = resolveMainBundleDir(__dirname)
  const path = [
    join(bundleDir, 'plugins', 'declarative', 'orca-runtime.mjs'),
    join(bundleDir, '..', '..', 'resources', 'plugins', 'declarative', 'orca-runtime.mjs')
  ].find((candidate) => existsSync(candidate))
  return path
    ? readFile(path)
    : Promise.reject(new Error('the declarative panel runtime is not installed on this host'))
}

type FrameRequestHandler = (request: Request) => Promise<Response>

export type RemotePluginFrameLookup = {
  findApprovedPluginByFrameKey: (frameKey: string) => ValidDiscoveredPlugin | null
}

export type RemotePluginFrameServeOptions = {
  compileSourceModule?: PluginSourceModuleCompiler
  readDeclarativeRuntime?: () => Promise<Uint8Array>
}

// Why per theme too: the handler bakes the caller's theme into each document it serves. Per
// lookup so one host's handlers (and their integrity caches) never serve another's plugins.
const handlersByLookup = new WeakMap<RemotePluginFrameLookup, Map<string, FrameRequestHandler>>()
const MAX_CACHED_HANDLERS = 16

function frameHandler(
  lookup: RemotePluginFrameLookup,
  frameKey: string,
  theme: PluginFrameTheme | null,
  options: RemotePluginFrameServeOptions
): FrameRequestHandler {
  let handlers = handlersByLookup.get(lookup)
  if (!handlers) {
    handlers = new Map()
    handlersByLookup.set(lookup, handlers)
  }
  const cacheKey = `${frameKey}\0${theme?.colorScheme ?? ''}\0${theme?.tokens ?? ''}`
  let handler = handlers.get(cacheKey)
  if (!handler) {
    if (handlers.size >= MAX_CACHED_HANDLERS) {
      const oldest = handlers.keys().next().value
      if (oldest !== undefined) {
        handlers.delete(oldest)
      }
    }
    handler = createPluginFrameRequestHandler(
      {
        findApprovedPluginByFrameKey: lookup.findApprovedPluginByFrameKey,
        currentTheme: () => theme,
        log: (pluginKey, line) => console.warn(`[plugins] ${pluginKey}: ${line}`),
        readDeclarativeRuntime: options.readDeclarativeRuntime ?? readDeclarativeRuntime,
        ...(options.compileSourceModule ? { compileSourceModule: options.compileSourceModule } : {})
      },
      frameKey
    )
    handlers.set(cacheKey, handler)
  }
  return handler
}

/** One relayed guest request, answered by the same handler a local guest's partition uses. */
export async function serveRemotePluginFrameAsset(
  lookup: RemotePluginFrameLookup,
  params: {
    pluginKey: string
    path: string
    navigate?: boolean
    theme?: { colorScheme: 'light' | 'dark'; tokens: string } | null
  },
  options: RemotePluginFrameServeOptions = {}
): Promise<RemotePluginFrameAsset> {
  const frameKey = pluginFrameKey(params.pluginKey)
  const handler = frameHandler(lookup, frameKey, sanitizeTheme(params.theme), options)
  const path = params.path.replace(/^\/+/, '')
  const headers = params.navigate
    ? { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' }
    : undefined
  let request: Request
  try {
    request = new Request(`${pluginFrameOrigin(frameKey)}/${path}`, { method: 'GET', headers })
  } catch {
    return { status: 404, contentType: 'text/plain', body: '' }
  }
  const response = await handler(request)
  const contentType = response.headers.get('content-type') ?? 'application/octet-stream'
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined)
    return { status: response.status, contentType, body: '' }
  }
  const declared = Number(response.headers.get('content-length') ?? '0')
  if (declared > REMOTE_PLUGIN_FRAME_ASSET_MAX_BYTES) {
    await response.body?.cancel().catch(() => undefined)
    return { status: 413, contentType, body: '' }
  }
  const bytes = Buffer.from(await response.arrayBuffer())
  if (bytes.byteLength > REMOTE_PLUGIN_FRAME_ASSET_MAX_BYTES) {
    return { status: 413, contentType, body: '' }
  }
  return { status: response.status, contentType, body: bytes.toString('base64') }
}

const lookupsByService = new WeakMap<PluginService, RemotePluginFrameLookup>()

export function serviceRemotePluginFrameLookup(service: PluginService): RemotePluginFrameLookup {
  let lookup = lookupsByService.get(service)
  if (!lookup) {
    lookup = { findApprovedPluginByFrameKey: (key) => findApprovedPluginByFrameKey(service, key) }
    lookupsByService.set(service, lookup)
  }
  return lookup
}

function sanitizeTheme(
  theme: { colorScheme: 'light' | 'dark'; tokens: string } | null | undefined
): PluginFrameTheme | null {
  // Why strip: the value lands inside a <style> element the guest document carries.
  return theme
    ? { colorScheme: theme.colorScheme, tokens: theme.tokens.replace(/[{}<>]/g, '') }
    : null
}

/** The guest URL's path and query inside the plugin's frame origin, as a local guest would load. */
export function remoteGuestPath(plugin: ValidDiscoveredPlugin, panelId: string): string | null {
  const panel = plugin.manifest.contributes.panels.find((entry) => entry.id === panelId)
  if (!panel) {
    return null
  }
  const frameKey = pluginFrameKey(plugin.pluginKey)
  const url =
    panel.ui === 'components'
      ? pluginDeclarativeHostUrl(frameKey, panel.entry)
      : pluginFrameUrl(frameKey, panel.entry)
  const revision = encodeURIComponent(pluginFrameContentRevision(plugin))
  const withRevision = `${url}${url.includes('?') ? '&' : '?'}rev=${revision}`
  return withRevision.slice(pluginFrameOrigin(frameKey).length + 1)
}
