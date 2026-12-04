import React, { useCallback, useEffect, useMemo, useRef } from 'react'
import { isPluginPanelTabKey } from '../../../../../shared/plugins/frames/plugin-tab-key'
import { PLUGIN_PANEL_FRAME_NAME_PREFIX } from '../../../../../shared/plugins/frames/plugin-frame-bridge'
import { fillPluginPanelShell } from '../../plugins/frames/plugin-panel-design-token-css'
import {
  PluginFrameView,
  usablePluginFrameGuest,
  type PluginFrameElement
} from '../../plugins/frames/plugin-frame-element'
import { PluginDeclarativePanel } from './declarative/PluginDeclarativePanel'
import { usePluginFrameHost } from '../../plugins/frames/use-plugin-frame-host'
import { usePluginFrameEntry } from '../../plugins/frames/use-plugin-frame-entry'
import {
  reportPluginPanelFailure,
  useReportFramePanelDraw
} from './health/use-plugin-panel-draw-report'
import {
  usePluginCatalog,
  usePluginPanels,
  usePluginPanelsStore,
  type ActivePluginPanel,
  type PluginPanelHealth
} from '@/store/plugins/catalog/plugin-contribution-catalog'
import { setRemotePluginPanelHealth } from '@/store/plugins/catalog/remote-plugin-catalog'
import {
  pluginPanelTransportFor,
  PluginPanelTransportContext,
  type PluginPanelTransport
} from '../../plugins/frames/plugin-panel-transport'
import { useTranslate } from '@/i18n/use-translate'
import { isWebClientLocation } from '@/app-shell/platform/web-client-location'

type PluginPanelProps = {
  tabKey: string
}

function PluginPanelMessage({ children }: { children: React.ReactNode }): React.JSX.Element {
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center p-6 text-center text-sm text-muted-foreground">
      {children}
    </div>
  )
}

/** The panel's plugin as its host lists it, so a remote panel re-reads when that changes. */
function useRemotePanelReloadKey(panel: ActivePluginPanel | null): string | null {
  const { plugins } = usePluginCatalog()
  const plugin = panel?.runtimeEnvironmentId
    ? plugins.find((entry) => entry.pluginKey === panel.pluginKey)
    : undefined
  // Why not status: a worker restart or idle reap must not reopen (and flash) an open panel.
  return plugin ? `${plugin.version}\0${JSON.stringify(plugin.panels)}` : null
}

function PluginPanel({ tabKey }: PluginPanelProps): React.JSX.Element {
  const panels = usePluginPanels()
  const panel = isPluginPanelTabKey(tabKey)
    ? (panels.find((entry) => entry.tabKey === tabKey) ?? null)
    : null
  const environmentId = panel?.runtimeEnvironmentId ?? null
  const sessionLost = useRef<() => void>(() => {})
  const transport = useSessionRecoveringTransport(environmentId, sessionLost)
  // Why keyed by host: a panel moving between this computer and a server is a new document.
  return (
    <PluginPanelTransportContext.Provider value={transport}>
      <PluginPanelContent
        key={environmentId ?? 'local'}
        tabKey={tabKey}
        panel={panel}
        sessionLost={sessionLost}
      />
    </PluginPanelTransportContext.Provider>
  )
}

const SESSION_RECOVERY_INTERVAL_MS = 5_000

const INVALID_PANEL_SESSION = 'invalid panel session'

/**
 * A paired server ends a panel's session with the connection that opened it (a reconnect, a
 * server restart). A refused call, a refused state read or write, or the end of the push stream
 * re-opens the panel, at most once per few seconds.
 */
function useSessionRecoveringTransport(
  environmentId: string | null,
  sessionLost: React.RefObject<() => void>
): PluginPanelTransport {
  return useMemo(() => {
    const base = pluginPanelTransportFor(environmentId)
    if (!environmentId) {
      return base
    }
    let lastRecovery = 0
    const recover = (): void => {
      const now = Date.now()
      if (now - lastRecovery > SESSION_RECOVERY_INTERVAL_MS) {
        lastRecovery = now
        sessionLost.current?.()
      }
    }
    const subscribe = base.subscribePanelPush
    return {
      ...base,
      panelAction: async (call) => {
        const outcome = await base.panelAction(call)
        if (
          !outcome.ok &&
          outcome.code === 'invalid_request' &&
          outcome.error === INVALID_PANEL_SESSION
        ) {
          recover()
        }
        return outcome
      },
      panelState: async (request) => {
        const result = await base.panelState(request)
        if (result && !result.ok && result.error === INVALID_PANEL_SESSION) {
          recover()
        }
        return result
      },
      subscribePanelPush: subscribe
        ? (sessionToken, listener) => subscribe(sessionToken, listener, recover)
        : null
    }
  }, [environmentId, sessionLost])
}

function PluginPanelContent({
  tabKey,
  panel,
  sessionLost
}: PluginPanelProps & {
  panel: ActivePluginPanel | null
  sessionLost: React.RefObject<() => void>
}): React.JSX.Element {
  const t = useTranslate()
  const environmentId = panel?.runtimeEnvironmentId ?? null
  const setLocalPanelHealth = usePluginPanelsStore((state) => state.setPanelHealth)
  const setPanelHealth = useCallback(
    (key: string, health: PluginPanelHealth) => {
      if (environmentId) {
        setRemotePluginPanelHealth(environmentId, key, health)
      } else {
        setLocalPanelHealth(key, health)
      }
    },
    [environmentId, setLocalPanelHealth]
  )
  const frameRef = useRef<PluginFrameElement | null>(null)
  const { entry, markUnresponsive, remountGone, reload } = usePluginFrameEntry(
    'panel',
    panel?.pluginKey ?? null,
    panel?.id ?? null,
    environmentId,
    useRemotePanelReloadKey(panel)
  )
  useEffect(() => {
    sessionLost.current = reload
    return () => {
      sessionLost.current = () => {}
    }
  }, [reload, sessionLost])
  const guest = usablePluginFrameGuest(entry.status === 'ready' ? entry.guest : undefined)
  const declarative = entry.status === 'ready' && entry.ui === 'components'
  const panelShell = entry.status === 'ready' && !guest && !declarative ? entry.html : null
  // Why memoized: a new srcdoc reloads the frame; theme changes arrive as messages instead.
  const panelDocument = useMemo(
    () => (panelShell ? fillPluginPanelShell(panelShell) : null),
    [panelShell]
  )
  const panelFrameKey = entry.status === 'ready' ? `${tabKey}:${entry.revision}` : null
  const { onFrameLoad } = usePluginFrameHost({
    surface: 'panel',
    frameRef,
    // Why null: a declarative panel's own host wires its hidden guest instead.
    frameKey: declarative ? null : panelFrameKey,
    sessionToken: entry.status === 'ready' ? entry.sessionToken : null,
    onUnresponsive: markUnresponsive,
    onGuestGone: remountGone
  })

  useEffect(() => {
    if (entry.status === 'ready') {
      setPanelHealth(tabKey, 'healthy')
    } else if (entry.status !== 'loading') {
      setPanelHealth(tabKey, 'error')
      reportPluginPanelFailure(
        tabKey,
        `the panel ${entry.status === 'error' ? 'could not be loaded' : 'stopped responding'}`
      )
    }
  }, [entry.status, setPanelHealth, tabKey])
  useReportFramePanelDraw(tabKey, frameRef, guest && !declarative ? guest.url : null)

  // Persisted tabs can outlive an uninstalled or disabled plugin.
  if (!panel) {
    return (
      <PluginPanelMessage>
        {t(
          'auto.components.right.sidebar.PluginPanel.unavailable',
          'This plugin panel is no longer available.'
        )}
      </PluginPanelMessage>
    )
  }

  if (entry.status === 'loading') {
    return (
      <PluginPanelMessage>
        {t('auto.components.right.sidebar.PluginPanel.loading', 'Loading plugin panel...')}
      </PluginPanelMessage>
    )
  }

  if (entry.status === 'unresponsive') {
    return (
      <PluginPanelMessage>
        {t(
          'auto.components.right.sidebar.PluginPanel.unresponsive',
          'This plugin panel stopped responding and was suspended.'
        )}
      </PluginPanelMessage>
    )
  }

  if (entry.status === 'error') {
    return (
      <PluginPanelMessage>
        {t(
          'auto.components.right.sidebar.PluginPanel.loadFailed',
          'The plugin panel could not be loaded.'
        )}
      </PluginPanelMessage>
    )
  }

  if (declarative) {
    return guest && panelFrameKey ? (
      <PluginDeclarativePanel
        // A dev save keeps the panel (last good tree, memory atoms) and swaps only its guest.
        key={guest.dev ? `${tabKey}:dev` : panelFrameKey}
        tabKey={tabKey}
        hotReload={guest.dev === true}
        panelId={panel.id}
        title={panel.title}
        guest={guest}
        frameKey={panelFrameKey}
        sessionToken={entry.sessionToken}
        onUnresponsive={markUnresponsive}
      />
    ) : (
      <PluginPanelMessage>
        {isWebClientLocation()
          ? t(
              'auto.components.right.sidebar.PluginPanel.needsDesktop',
              'This panel runs only in the Orca desktop app.'
            )
          : t(
              'auto.components.right.sidebar.PluginPanel.needsIsolatedFrames',
              'This panel is not available: it needs isolated plugin frames, which are turned off.'
            )}
      </PluginPanelMessage>
    )
  }

  return (
    <PluginFrameView
      key={panelFrameKey}
      frameRef={frameRef}
      guest={guest}
      name={`${PLUGIN_PANEL_FRAME_NAME_PREFIX}${tabKey}`}
      srcDoc={panelDocument ?? ''}
      onLoad={onFrameLoad}
      title={panel.title}
    />
  )
}

export default PluginPanel
