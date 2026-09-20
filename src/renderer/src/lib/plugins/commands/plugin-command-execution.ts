import type { ActivePluginCommand } from '@/store/plugins/catalog/plugin-contribution-catalog'
import { invokeRuntimePluginCommand } from '@/runtime/plugins/runtime-plugin-client'
import { dispatchAppCommand, type AppCommandSource } from '../../app-commands/app-command-dispatch'

/** Resolves with whatever a worker handler returned; built-in actions return nothing. */
export async function executePluginCommand(
  command: ActivePluginCommand,
  source: AppCommandSource
): Promise<unknown> {
  if (command.handler.type === 'built-in') {
    if (!dispatchAppCommand(command.handler.action, source)) {
      throw new Error('built-in action is unavailable in the current context')
    }
    return undefined
  }
  if (command.runtimeEnvironmentId) {
    // The plugin's worker runs on that paired server, never on this computer.
    return invokeRuntimePluginCommand(command.runtimeEnvironmentId, command.pluginKey, command.id)
  }
  return window.api.plugins.invokeCommand({
    pluginKey: command.pluginKey,
    commandId: command.id
  })
}
