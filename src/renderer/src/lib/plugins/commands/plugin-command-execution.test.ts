// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ActivePluginCommand } from '@/store/plugins/catalog/plugin-contribution-catalog'
import { invokeRuntimePluginCommand } from '@/runtime/plugins/runtime-plugin-client'
import { executePluginCommand } from './plugin-command-execution'

vi.mock('@/runtime/plugins/runtime-plugin-client', () => ({ invokeRuntimePluginCommand: vi.fn() }))

function command(runtimeEnvironmentId?: string): ActivePluginCommand {
  return {
    pluginKey: 'orca-samples.tasks',
    pluginName: 'Tasks',
    id: 'open',
    title: 'Open Tasks',
    context: 'global',
    handler: { type: 'worker' },
    keybindings: [],
    ...(runtimeEnvironmentId ? { runtimeEnvironmentId } : {})
  }
}

afterEach(() => {
  vi.resetAllMocks()
})

describe('plugin command execution', () => {
  it('runs a local plugin command through this computer', async () => {
    const invokeCommand = vi.fn().mockResolvedValue('done')
    Object.assign(window, { api: { plugins: { invokeCommand } } })
    await expect(executePluginCommand(command(), 'plugin-palette')).resolves.toBe('done')
    expect(invokeCommand).toHaveBeenCalledWith({ pluginKey: 'orca-samples.tasks', commandId: 'open' })
    expect(invokeRuntimePluginCommand).not.toHaveBeenCalled()
  })

  it('keeps a failing remote command on its owning server', async () => {
    const invokeCommand = vi.fn()
    Object.assign(window, { api: { plugins: { invokeCommand } } })
    vi.mocked(invokeRuntimePluginCommand).mockRejectedValueOnce(new Error('offline'))
    await expect(executePluginCommand(command('server-a'), 'plugin-palette')).rejects.toThrow(
      'offline'
    )
    expect(invokeRuntimePluginCommand).toHaveBeenCalledWith('server-a', 'orca-samples.tasks', 'open')
    expect(invokeCommand).not.toHaveBeenCalled()
  })
})
