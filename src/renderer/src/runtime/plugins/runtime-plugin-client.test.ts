import { describe, expect, it, vi } from 'vitest'
import {
  pluginRuntimeOwner,
  listRuntimePlugins,
  readRuntimePluginPanel,
  runtimePluginPanelAction,
  invokeRuntimePluginCommand
} from './runtime-plugin-client'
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
  it('uses the selected runtime when no workspace is open', () => {
    expect(pluginRuntimeOwner({ settings: { activeRuntimeEnvironmentId: 'a' } })).toBe('a')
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
      [{ kind: 'environment', environmentId: 'a' }, 'plugins.list', undefined, { background: true }],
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
