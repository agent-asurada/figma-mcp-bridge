import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Per-call routing information that does not come from the tool arguments
 * themselves: the plugin instance a remote HTTP/SSE session's token is bound to.
 * Tool handlers keep their upstream signatures; the bridge reads the scope.
 */
export interface CallScope {
  /** When set, every plugin request of this call goes to this plugin instance. */
  boundInstanceId?: string;
  /** Label of the authenticated remote client, for logs. */
  clientName?: string;
}

const storage = new AsyncLocalStorage<CallScope>();

export function runWithCallScope<T>(scope: CallScope, fn: () => T): T {
  return storage.run(scope, fn);
}

export function currentCallScope(): CallScope | undefined {
  return storage.getStore();
}
