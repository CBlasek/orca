import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  discoverPlugins,
  isInvalidDiscoveredPlugin,
  type ValidDiscoveredPlugin
} from '../../discovery/plugin-discovery'
import { createPluginSourceModuleCompiler } from '../../panels/frame-serving/plugin-frame-module-transform'
import { createPluginSourceTranspileClient } from '../../panels/plugin-source-transpile-client'
import { transpilePluginSource } from '../../panels/source-transpilation/plugin-source-transpiler'
import type {
  PluginSourceTranspileRequest,
  PluginSourceTranspileResponse
} from '../../panels/source-transpilation/plugin-source-transpile-protocol'
import { inProcessWorker } from '../../../worker-threads/in-process-worker.test-fixture'
import {
  createRemotePluginFrameRequestHandler,
  registerRemotePluginFrame,
  forgetRemotePluginFrames
} from '../../panels/guest-isolation/plugin-frame-remote-guests'
import { pluginFrameKey } from '../../../../shared/plugins/frames/plugin-frame-guest'
import { remotePluginFrameIdentity } from '../../../../shared/plugins/frames/remote-plugin-frame'
import { PLUGIN_GUEST_CSP } from '../../../../shared/plugins/frames/plugin-panel-shell'
import { remoteGuestPath, serveRemotePluginFrameAsset } from './plugin-remote-frame-assets'

// A components panel shaped like War Room: a .tsx entry importing another source module.
const MANIFEST = {
  manifestVersion: 2,
  id: 'board',
  name: 'Board',
  version: '0.1.0',
  engines: { orca: '>=1.4.246' },
  execution: 'sandboxed-ui',
  pluginApi: 1,
  contributes: {
    panels: [
      { id: 'board', title: 'Board', icon: 'flag', entry: 'src/panel.tsx', ui: 'components' }
    ]
  }
}

let root: string
let plugin: ValidDiscoveredPlugin

function compiler(): ReturnType<typeof createPluginSourceModuleCompiler> {
  const worker = inProcessWorker(
    (request: PluginSourceTranspileRequest): PluginSourceTranspileResponse => ({
      id: request.id,
      result: transpilePluginSource(request.relativePath, request.source)
    }),
    { ready: true }
  )
  return createPluginSourceModuleCompiler({
    transpile: createPluginSourceTranspileClient({ createWorker: worker.factory })
  })
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'orca-remote-frame-'))
  const dir = join(root, 'board')
  await mkdir(join(dir, 'src'), { recursive: true })
  await writeFile(join(dir, 'orca-plugin.json'), JSON.stringify(MANIFEST))
  await writeFile(
    join(dir, 'src', 'panel.tsx'),
    "import { label } from './label'\nexport default function Panel(): string { return label }\n"
  )
  await writeFile(join(dir, 'src', 'label.ts'), "export const label: string = 'War Room'\n")
  const [discovered] = await discoverPlugins({
    pluginsDir: join(root, 'installed'),
    devPluginPaths: [dir],
    hostVersion: '99.0.0',
    requiredPluginKeys: []
  })
  if (!discovered || isInvalidDiscoveredPlugin(discovered)) {
    throw new Error(`fixture plugin did not load: ${JSON.stringify(discovered)}`)
  }
  plugin = discovered
})

afterEach(async () => {
  forgetRemotePluginFrames('hades')
  await rm(root, { recursive: true, force: true })
})

/** The desktop's guest partition handler, relaying to this server's asset handler. */
function desktopGuest(): {
  frameKey: string
  fetch: (path: string, navigate?: boolean) => Promise<Response>
} {
  const lookup = {
    findApprovedPluginByFrameKey: (key: string) =>
      key === pluginFrameKey(plugin.pluginKey) ? plugin : null
  }
  const options = {
    compileSourceModule: compiler(),
    readDeclarativeRuntime: () => Promise.resolve(new TextEncoder().encode('export const v = 1\n'))
  }
  const frameKey = pluginFrameKey(remotePluginFrameIdentity('hades', plugin.pluginKey))
  registerRemotePluginFrame(frameKey, { environmentId: 'hades', pluginKey: plugin.pluginKey })
  const handler = createRemotePluginFrameRequestHandler(
    frameKey,
    (frame, args) =>
      serveRemotePluginFrameAsset(lookup, { pluginKey: frame.pluginKey, ...args }, options),
    () => ({ colorScheme: 'dark', tokens: '--x: 1;' })
  )
  return {
    frameKey,
    fetch: (path, navigate = false) =>
      handler(
        new Request(`orca-plugin-frame://${frameKey}/${path}`, {
          headers: navigate ? { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' } : {}
        })
      )
  }
}

describe('remote plugin panel guests', () => {
  it('serves a server plugin declarative panel to a desktop guest through the relay', async () => {
    const guest = desktopGuest()
    const guestPath = remoteGuestPath(plugin, 'board')
    expect(guestPath).toMatch(/^__orca\/declarative-host\.html\?entry=src%2Fpanel\.tsx&rev=/)

    const host = await guest.fetch(guestPath ?? '', true)
    expect(host.status).toBe(200)
    expect(host.headers.get('content-type')).toContain('text/html')
    // The desktop re-applies the guest CSP; the server's answer never decides it.
    expect(host.headers.get('content-security-policy')).toBe(PLUGIN_GUEST_CSP)
    const html = await host.text()
    expect(html).toContain('/src/panel.tsx')
    expect(html).toContain('--x: 1;')

    const entry = await guest.fetch('src/panel.tsx')
    expect(entry.status).toBe(200)
    expect(entry.headers.get('content-type')).toContain('javascript')
    const entryCode = await entry.text()
    expect(entryCode).not.toContain(': string')
    expect(entryCode).toContain('label')

    const label = await guest.fetch('src/label.ts')
    expect(await label.text()).toContain("'War Room'")

    const runtime = await guest.fetch('__orca/orca-runtime.mjs')
    expect(runtime.status).toBe(200)
    expect(await runtime.text()).toBe('export const v = 1\n')
  })

  it('refuses files outside the plugin and requests for another guest', async () => {
    const guest = desktopGuest()
    await writeFile(join(root, 'secret.txt'), 'nope')
    expect((await guest.fetch('..%2Fsecret.txt')).status).toBe(404)
    expect((await guest.fetch('src/missing.ts')).status).toBe(404)
    const other = createRemotePluginFrameRequestHandler(
      pluginFrameKey('remote:other'),
      () => Promise.reject(new Error('must not relay')),
      () => null
    )
    const crossed = await other(new Request(`orca-plugin-frame://${guest.frameKey}/src/label.ts`))
    expect(crossed.status).toBe(404)
  })

  it('serves Orca’s own guest files from the desktop, never the server', async () => {
    const frameKey = pluginFrameKey(remotePluginFrameIdentity('hades', 'local.board'))
    registerRemotePluginFrame(frameKey, { environmentId: 'hades', pluginKey: 'local.board' })
    const relay = vi.fn(() => Promise.reject(new Error('must not relay')))
    const handler = createRemotePluginFrameRequestHandler(
      frameKey,
      relay,
      () => null,
      () => Promise.resolve(new TextEncoder().encode('export const desktop = 1\n'))
    )
    const at = (path: string): Promise<Response> =>
      handler(new Request(`orca-plugin-frame://${frameKey}/${path}`))
    expect(await (await at('__orca/orca-runtime.mjs')).text()).toBe('export const desktop = 1\n')
    const host = await at('__orca/declarative-host.html?entry=src%2Fpanel.tsx')
    expect(host.status).toBe(200)
    expect(await host.text()).toContain('/src/panel.tsx')
    expect((await at('__orca/declarative-host.html?entry=..%2Fx.tsx')).status).toBe(404)
    expect((await at('__orca/declarative-host.html?entry=https%3A%2F%2Fx.tsx')).status).toBe(404)
    expect(relay).not.toHaveBeenCalled()
  })

  it('stops relaying once the server is forgotten', async () => {
    const guest = desktopGuest()
    forgetRemotePluginFrames('hades')
    expect((await guest.fetch('src/label.ts')).status).toBe(404)
  })

  it('ships the declarative runtime file orcad serves', async () => {
    const bytes = await readFile(
      join(process.cwd(), 'resources', 'plugins', 'declarative', 'orca-runtime.mjs')
    )
    expect(bytes.byteLength).toBeGreaterThan(0)
  })
})
