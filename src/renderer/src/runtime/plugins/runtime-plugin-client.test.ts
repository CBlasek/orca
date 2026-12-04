import { describe, expect, it, vi } from 'vitest'
import {
  pluginRuntimeOwner,
  listRuntimePlugins,
  readRuntimePluginPanel,
  runtimePluginPanelAction,
  invokeRuntimePluginCommand,
  openRuntimePluginPanel
} from './runtime-plugin-client'
import { RuntimeRpcCallError } from '../rpc/calls/runtime-rpc-result'
import { callRuntimeRpc } from '../rpc/calls/runtime-rpc-call'
import { getResolvedExecutionHostIdForWorktree } from '@/lib/workspace/ownership/resolved-worktree-execution-host'
vi.mock('../rpc/calls/runtime-rpc-call', () => ({ callRuntimeRpc: vi.fn() }))
vi.mock('@/lib/workspace/ownership/resolved-worktree-execution-host', () => ({
  getResolvedExecutionHostIdForWorktree: vi.fn()
}))

describe('plugin runtime ownership', () => {
  it('uses the focused workspace owner, not the default server', () => {
    vi.mocked(getResolvedExecutionHostIdForWorktree).mockReturnValueOnce('runtime:server-a')
    expect(
      pluginRuntimeOwner({
        activeWorktreeId: 'r::/repo',
        settings: { activeRuntimeEnvironmentId: 'server-b' }
      })
    ).toBe('server-a')
    vi.mocked(getResolvedExecutionHostIdForWorktree).mockReturnValueOnce('local')
    expect(
      pluginRuntimeOwner({
        activeWorktreeId: 'r::/repo',
        settings: { activeRuntimeEnvironmentId: 'server-b' }
      })
    ).toBeNull()
  })
  it('resolves folder workspaces and keeps direct SSH plugins on the desktop', () => {
    vi.mocked(getResolvedExecutionHostIdForWorktree).mockReturnValueOnce('runtime:server-a')
    expect(pluginRuntimeOwner({ activeWorktreeId: 'folder:f' })).toBe('server-a')
    expect(getResolvedExecutionHostIdForWorktree).toHaveBeenLastCalledWith(
      { activeWorktreeId: 'folder:f' },
      'folder:f'
    )
    vi.mocked(getResolvedExecutionHostIdForWorktree).mockReturnValueOnce('ssh:box')
    expect(pluginRuntimeOwner({ activeWorktreeId: 'r::/repo' })).toBeNull()
  })
  it('does not interpret missing workspace ownership as local', () => {
    vi.mocked(getResolvedExecutionHostIdForWorktree).mockReturnValueOnce(null)
    expect(
      pluginRuntimeOwner({
        activeWorktreeId: 'r::/repo',
        runtimeEnvironments: [{ id: 'a' }, { id: 'b' }]
      })
    ).toBeUndefined()
  })
  it('keeps local plugins when no server is paired', () => {
    expect(
      pluginRuntimeOwner({
        activeWorktreeId: 'r::/repo',
        runtimeEnvironmentCatalogHydrated: true,
        runtimeEnvironments: []
      })
    ).toBeNull()
  })
  it('keeps this computer’s plugins when no workspace is open', () => {
    expect(pluginRuntimeOwner({ settings: { activeRuntimeEnvironmentId: 'a' } })).toBeNull()
    expect(pluginRuntimeOwner({})).toBeNull()
  })
  it('pins list, panel, session actions and commands to the same server', async () => {
    await listRuntimePlugins('a')
    await readRuntimePluginPanel('a', 'sample.board', 'main')
    vi.mocked(callRuntimeRpc).mockResolvedValueOnce({ outcome: { ok: true, value: { host: 'a' } } })
    const outcome = await runtimePluginPanelAction('a', {
      sessionToken: 'token',
      action: 'workspace.readContext'
    })
    expect(outcome).toEqual({ ok: true, value: { host: 'a' } })
    await invokeRuntimePluginCommand('a', 'sample.board', 'refresh')
    expect(vi.mocked(callRuntimeRpc).mock.calls).toEqual([
      [
        { kind: 'environment', environmentId: 'a' },
        'plugins.list',
        undefined,
        { background: true }
      ],
      [
        { kind: 'environment', environmentId: 'a' },
        'plugins.readPanelEntry',
        { pluginKey: 'sample.board', panelId: 'main' }
      ],
      [
        { kind: 'environment', environmentId: 'a' },
        'plugins.panelAction',
        { sessionToken: 'token', action: 'workspace.readContext' }
      ],
      [
        { kind: 'environment', environmentId: 'a' },
        'plugins.invokeCommand',
        { pluginKey: 'sample.board', commandId: 'refresh' }
      ]
    ])
  })
})

describe('remote panel guests', () => {
  const theme = { colorScheme: 'dark' as const, tokens: '' }

  it('opens a session on the server and a local guest that loads from it', async () => {
    const prepareRemoteFrameGuest = vi
      .fn()
      .mockResolvedValue({
        partition: 'persist:orca-plugin-0123456789abcdef',
        url: 'orca-plugin-frame://0123456789abcdef/x'
      })
    vi.stubGlobal('window', { api: { plugins: { prepareRemoteFrameGuest } } })
    vi.mocked(callRuntimeRpc).mockResolvedValueOnce({
      sessionToken: 'token',
      ui: 'components',
      guestPath: '__orca/declarative-host.html?entry=src%2Fpanel.tsx&rev=1'
    })
    const entry = await openRuntimePluginPanel('hades', 'local.war-room', 'war-room', theme)
    expect(vi.mocked(callRuntimeRpc).mock.lastCall).toEqual([
      { kind: 'environment', environmentId: 'hades' },
      'plugins.openRemoteFrame',
      { pluginKey: 'local.war-room', panelId: 'war-room' }
    ])
    expect(prepareRemoteFrameGuest).toHaveBeenCalledWith({
      environmentId: 'hades',
      pluginKey: 'local.war-room',
      guestPath: '__orca/declarative-host.html?entry=src%2Fpanel.tsx&rev=1',
      theme
    })
    expect(entry).toEqual({
      html: '',
      sessionToken: 'token',
      ui: 'components',
      guest: {
        partition: 'persist:orca-plugin-0123456789abcdef',
        url: 'orca-plugin-frame://0123456789abcdef/x'
      }
    })
    vi.unstubAllGlobals()
  })

  it('falls back to the srcdoc entry on a server without remote guests', async () => {
    vi.mocked(callRuntimeRpc)
      .mockRejectedValueOnce(
        new RuntimeRpcCallError({
          id: 'x',
          ok: false,
          error: { code: 'method_not_found', message: 'Unknown method: plugins.openRemoteFrame' },
          _meta: { runtimeId: 'r' }
        })
      )
      .mockResolvedValueOnce({ html: '<p>hi</p>', sessionToken: 'token' })
    const entry = await openRuntimePluginPanel('old', 'sample.board', 'main', theme)
    expect(vi.mocked(callRuntimeRpc).mock.lastCall?.[1]).toBe('plugins.readPanelEntry')
    expect(entry).toEqual({ html: '<p>hi</p>', sessionToken: 'token' })
  })
})
