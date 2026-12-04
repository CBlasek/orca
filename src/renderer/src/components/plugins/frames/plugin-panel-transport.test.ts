import { afterEach, describe, expect, it, vi } from 'vitest'
import { callRuntimeRpc } from '@/runtime/rpc/calls/runtime-rpc-call'
import { subscribeRuntimeRpc } from '@/runtime/rpc/subscriptions/runtime-rpc-subscribe'
import { pluginPanelTransportFor, LOCAL_PLUGIN_PANEL_TRANSPORT } from './plugin-panel-transport'

vi.mock('@/runtime/rpc/calls/runtime-rpc-call', () => ({ callRuntimeRpc: vi.fn() }))
vi.mock('@/runtime/rpc/subscriptions/runtime-rpc-subscribe', () => ({
  subscribeRuntimeRpc: vi.fn()
}))
vi.mock('@/runtime/plugins/runtime-plugin-client', () => ({ runtimePluginPanelAction: vi.fn() }))

const hades = { kind: 'environment', environmentId: 'hades' }

afterEach(() => {
  vi.resetAllMocks()
})

describe('plugin panel transport', () => {
  it('keeps this computer’s panels on its own main process', () => {
    expect(pluginPanelTransportFor(null)).toBe(LOCAL_PLUGIN_PANEL_TRANSPORT)
    expect(pluginPanelTransportFor('hades')).toBe(pluginPanelTransportFor('hades'))
    expect(pluginPanelTransportFor('hades')).not.toBe(pluginPanelTransportFor('other'))
  })

  it('stores a remote panel’s atoms and reads its images on that server', async () => {
    const transport = pluginPanelTransportFor('hades')
    vi.mocked(callRuntimeRpc).mockResolvedValueOnce({
      ok: true,
      state: { plugin: {}, workspace: {} }
    })
    await transport.panelState({ op: 'read', sessionToken: 't', workspace: null })
    expect(callRuntimeRpc).toHaveBeenLastCalledWith(hades, 'plugins.panelState', {
      op: 'read',
      sessionToken: 't',
      workspace: null
    })
    vi.mocked(callRuntimeRpc).mockResolvedValueOnce({ contentType: 'image/png', body: btoa('PNG') })
    const image = await transport.panelImage({ sessionToken: 't', path: 'img/a.png' })
    expect(callRuntimeRpc).toHaveBeenLastCalledWith(hades, 'plugins.panelImage', {
      sessionToken: 't',
      path: 'img/a.png'
    })
    expect(image?.contentType).toBe('image/png')
    expect(new TextDecoder().decode(image?.bytes)).toBe('PNG')
  })

  it('relays a remote panel’s pushes and ends the server stream on unsubscribe', async () => {
    const unsubscribe = vi.fn()
    let onEvent: (result: unknown) => void = () => {}
    vi.mocked(subscribeRuntimeRpc).mockImplementation(
      async (_target, _method, _params, handlers) => {
        onEvent = handlers.onEvent
        return { unsubscribe }
      }
    )
    vi.mocked(callRuntimeRpc).mockResolvedValue({ unsubscribed: true })
    const listener = vi.fn()
    const stop = pluginPanelTransportFor('hades').subscribePanelPush?.('t', listener)
    await Promise.resolve()
    expect(subscribeRuntimeRpc).toHaveBeenCalledWith(
      hades,
      'plugins.panelPush',
      { sessionToken: 't' },
      expect.any(Object)
    )
    onEvent({ type: 'ready', subscriptionId: 'sub-1' })
    onEvent({ type: 'push', push: { kind: 'changed', area: 'storage', key: 'k' } })
    expect(listener).toHaveBeenCalledWith({ kind: 'changed', area: 'storage', key: 'k' })
    stop?.()
    expect(unsubscribe).toHaveBeenCalled()
    expect(callRuntimeRpc).toHaveBeenCalledWith(hades, 'plugins.panelPushUnsubscribe', {
      subscriptionId: 'sub-1'
    })
    onEvent({ type: 'push', push: { kind: 'changed', area: 'storage', key: 'late' } })
    expect(listener).toHaveBeenCalledTimes(1)
  })

  it('reports a lost session once the stream ends, but not a host without the stream', async () => {
    const handlers: { current: Parameters<typeof subscribeRuntimeRpc>[3] | null } = {
      current: null
    }
    vi.mocked(subscribeRuntimeRpc).mockImplementation(async (_t, _m, _p, h) => {
      handlers.current = h
      return { unsubscribe: vi.fn() }
    })
    vi.mocked(callRuntimeRpc).mockResolvedValue({ unsubscribed: true })
    const lost = vi.fn()
    pluginPanelTransportFor('hades').subscribePanelPush?.('t', vi.fn(), lost)
    await Promise.resolve()
    handlers.current?.onError(new Error('method_not_found'))
    expect(lost).not.toHaveBeenCalled()

    pluginPanelTransportFor('hades').subscribePanelPush?.('t', vi.fn(), lost)
    await Promise.resolve()
    handlers.current?.onEvent({ type: 'ready', subscriptionId: 'sub-2' })
    handlers.current?.onEvent({ type: 'end' })
    handlers.current?.onClose()
    expect(lost).toHaveBeenCalledTimes(1)

    pluginPanelTransportFor('hades').subscribePanelPush?.('t', vi.fn(), lost)
    await Promise.resolve()
    handlers.current?.onEvent({ type: 'end', reason: 'invalid panel session' })
    expect(lost).toHaveBeenCalledTimes(2)
  })
})
