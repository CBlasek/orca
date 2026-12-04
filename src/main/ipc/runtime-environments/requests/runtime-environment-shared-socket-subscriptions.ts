/** Streams that must ride the shared control socket rather than a socket of their own. */
export function isSharedSocketSubscription(method: string): boolean {
  return (
    method === 'files.watch' ||
    // Every remote chat holds one; share the control socket rather than open a socket per pane.
    method === 'orchestration.workerApprovalsSubscribe' ||
    // A plugin panel session belongs to the socket that opened it; so must its push stream.
    method === 'plugins.panelPush'
  )
}
