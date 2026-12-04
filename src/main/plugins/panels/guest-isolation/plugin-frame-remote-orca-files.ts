import {
  PLUGIN_DECLARATIVE_HOST_FILE,
  PLUGIN_DECLARATIVE_RUNTIME_FILE
} from '../../../../shared/plugins/frames/plugin-frame-guest'
import { buildPluginDeclarativeHostBody } from '../../../../shared/plugins/frames/plugin-declarative-host-document'
import { buildPluginGuestShellHtml } from '../../../../shared/plugins/frames/plugin-panel-shell'
import type { PluginFrameTheme } from '../../../../shared/plugins/frames/plugin-frame-bridge'
import { isPluginSourceModulePath } from '../../../../shared/plugins/frames/plugin-frame-source-modules'
import { pluginFrameContentType } from '../frame-serving/plugin-frame-content-types'

export type RemoteGuestOrcaFileDependencies = {
  readDeclarativeRuntime: () => Promise<Uint8Array>
  currentTheme: () => PluginFrameTheme | null
}

const MAX_ENTRY_LENGTH = 1024

function isRelativeModulePath(entry: string): boolean {
  if (entry.length === 0 || entry.length > MAX_ENTRY_LENGTH || entry.includes('\\')) {
    return false
  }
  const segments = entry.split('/')
  return (
    segments.every((segment) => segment !== '' && segment !== '.' && segment !== '..') &&
    isPluginSourceModulePath(entry)
  )
}

/**
 * Orca's own guest files (`__orca/*`) for a paired server's panel, served by this desktop so the
 * declarative host page and runtime always match the host that talks to them. Only the plugin's
 * own files come from the server. The entry needs no manifest check here: it is only imported
 * from the plugin's own origin, which the server serves with containment.
 */
export async function readRemoteGuestOrcaFile(
  segments: readonly string[],
  url: string,
  dependencies: RemoteGuestOrcaFileDependencies
): Promise<{ contentType: string; bytes: Uint8Array } | null> {
  const file = segments.length === 2 ? segments[1] : null
  if (file === PLUGIN_DECLARATIVE_RUNTIME_FILE) {
    const bytes = await dependencies.readDeclarativeRuntime().catch(() => null)
    return bytes ? { contentType: pluginFrameContentType(file), bytes } : null
  }
  if (file !== PLUGIN_DECLARATIVE_HOST_FILE) {
    return null
  }
  const entry = new URL(url).searchParams.get('entry')
  if (!entry || !isRelativeModulePath(entry)) {
    return null
  }
  const html = buildPluginGuestShellHtml(buildPluginDeclarativeHostBody(entry), 'panel', {
    declarative: true,
    theme: dependencies.currentTheme()
  })
  return { contentType: pluginFrameContentType(file), bytes: Buffer.from(html, 'utf8') }
}
