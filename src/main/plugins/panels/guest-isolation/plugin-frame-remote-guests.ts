import { parsePluginFrameUrl } from '../../../../shared/plugins/frames/plugin-frame-guest'
import {
  REMOTE_PLUGIN_FRAME_ASSET_MAX_BYTES,
  type RemotePluginFrameAsset
} from '../../../../shared/plugins/frames/remote-plugin-frame'
import type { PluginFrameTheme } from '../../../../shared/plugins/frames/plugin-frame-bridge'
import { bufferedResponse, notFound } from '../frame-serving/plugin-frame-responses'
import { readRemoteGuestOrcaFile } from './plugin-frame-remote-orca-files'

/**
 * Guests of plugins that run on a paired server. The guest still runs here, in its own locked-down
 * partition (one per server and plugin), but every `orca-plugin-frame://` request it makes is
 * relayed to that server's `plugins.frameAsset`, which serves it with the same containment,
 * integrity and transpiling as a local guest gets. This side re-applies the guest headers (CSP).
 */

export type RemotePluginFrame = { environmentId: string; pluginKey: string }

export type RemotePluginFrameAssetFetch = (
  frame: RemotePluginFrame,
  args: { path: string; navigate: boolean; theme: PluginFrameTheme | null }
) => Promise<RemotePluginFrameAsset | null>

const remoteFrames = new Map<string, RemotePluginFrame>()
let assetFetch: RemotePluginFrameAssetFetch | null = null

/** How remote guests reach their server; set where the runtime-environment transport lives. */
export function configureRemotePluginFrameAssets(fetch: RemotePluginFrameAssetFetch | null): void {
  assetFetch = fetch
}

export const fetchRemotePluginFrameAsset: RemotePluginFrameAssetFetch = (frame, args) =>
  assetFetch
    ? assetFetch(frame, args)
    : Promise.reject(new Error('remote plugin frames are not configured'))

export function registerRemotePluginFrame(frameKey: string, frame: RemotePluginFrame): void {
  remoteFrames.set(frameKey, frame)
}

export function findRemotePluginFrame(frameKey: string): RemotePluginFrame | null {
  return remoteFrames.get(frameKey) ?? null
}

/** A paired server went away or was forgotten: its guests lose their relay. */
export function forgetRemotePluginFrames(environmentId: string): string[] {
  const forgotten: string[] = []
  for (const [frameKey, frame] of remoteFrames) {
    if (frame.environmentId === environmentId) {
      remoteFrames.delete(frameKey)
      forgotten.push(frameKey)
    }
  }
  return forgotten
}

function isNavigationRequest(request: Request): boolean {
  const destination = request.headers.get('sec-fetch-dest')
  return (
    request.headers.get('sec-fetch-mode') === 'navigate' ||
    destination === 'document' ||
    destination === 'iframe'
  )
}

// Why a cap: every relayed file is one RPC on the control socket terminals also use.
const MAX_IN_FLIGHT_ASSETS = 6

function createLimiter(limit: number): <T>(run: () => Promise<T>) => Promise<T> {
  let active = 0
  const waiting: (() => void)[] = []
  return async (run) => {
    if (active >= limit) {
      await new Promise<void>((resolve) => waiting.push(resolve))
    }
    active += 1
    try {
      return await run()
    } finally {
      active -= 1
      waiting.shift()?.()
    }
  }
}

const unavailable = (): Response =>
  new Response(null, { status: 503, headers: { 'Cache-Control': 'no-store' } })

/**
 * The protocol handler of one remote guest partition. With `readDeclarativeRuntime`, Orca's own
 * `__orca/` files come from this desktop, so they match the host that drives the panel.
 */
export function createRemotePluginFrameRequestHandler(
  sessionFrameKey: string,
  fetchAsset: RemotePluginFrameAssetFetch,
  currentTheme: () => PluginFrameTheme | null,
  readDeclarativeRuntime?: () => Promise<Uint8Array>
): (request: Request) => Promise<Response> {
  const limit = createLimiter(MAX_IN_FLIGHT_ASSETS)
  return async (request) => {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response(null, { status: 405 })
    }
    const target = parsePluginFrameUrl(request.url)
    const frame = remoteFrames.get(sessionFrameKey)
    if (!target || target.frameKey !== sessionFrameKey || !frame) {
      return notFound()
    }
    if (target.reserved && readDeclarativeRuntime) {
      const file = await readRemoteGuestOrcaFile(target.segments, request.url, {
        readDeclarativeRuntime,
        currentTheme
      })
      return file ? bufferedResponse(request, file.contentType, file.bytes) : notFound()
    }
    const url = new URL(request.url)
    // Why the decoded segments re-encoded: the server parses the path exactly as a local guest's.
    const path = `${target.segments.map(encodeURIComponent).join('/')}${url.search}`
    let asset: RemotePluginFrameAsset | null
    try {
      asset = await limit(() =>
        fetchAsset(frame, { path, navigate: isNavigationRequest(request), theme: currentTheme() })
      )
    } catch (error) {
      console.warn(
        `[plugins] ${frame.pluginKey} on ${frame.environmentId}: frame asset ${target.segments.join('/')} failed:`,
        error instanceof Error ? error.message : String(error)
      )
      return unavailable()
    }
    // A busy or restarting server is worth a retry; anything else is simply not there.
    if (asset?.status === 503) {
      return unavailable()
    }
    if (!asset || asset.status !== 200 || typeof asset.body !== 'string') {
      return notFound()
    }
    const bytes = Buffer.from(asset.body, 'base64')
    if (bytes.byteLength > REMOTE_PLUGIN_FRAME_ASSET_MAX_BYTES) {
      return notFound()
    }
    return bufferedResponse(request, safeContentType(asset.contentType), bytes)
  }
}

const CONTENT_TYPE_PATTERN = /^[\w.+-]+\/[\w.+-]+(?:;\s*charset=[\w.-]+)?$/i

function safeContentType(value: string): string {
  return value.length <= 128 && CONTENT_TYPE_PATTERN.test(value)
    ? value
    : 'application/octet-stream'
}
