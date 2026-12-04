import { createPaseoApi, type PaseoApi } from "@getpaseo/client";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { PluginHostSummary } from "@getpaseo/plugin/client";
import type { PluginInvoke, PluginSubscribe } from "@getpaseo/plugin/client/host";
import { createPluginSubscribe } from "../subscriptions";

export interface PluginHostsSource {
  getHosts(): readonly { serverId: string; label: string }[];
  getSnapshot(serverId: string): {
    connectionStatus: PluginHostSummary["status"];
    client: DaemonClient | null;
  } | null;
  subscribeAll(listener: () => void): () => void;
  subscribeHostList(listener: () => void): () => void;
}

interface PluginHostConnection {
  client: DaemonClient;
  lifetime: AbortController;
  api?: PaseoApi;
}

/** Each evaluated installation owns its borrowed APIs and registry subscriptions. */
export function createPluginHosts(source: PluginHostsSource, signal: AbortSignal) {
  const connections = new Map<string, PluginHostConnection>();
  const listeners = new Set<() => void>();
  let snapshot: readonly PluginHostSummary[] = [];
  function readHosts(): readonly PluginHostSummary[] {
    return source.getHosts().map(({ serverId, label }) => ({
      serverId,
      label,
      status: source.getSnapshot(serverId)?.connectionStatus ?? "offline",
    }));
  }
  function resolve(serverId: string): DaemonClient {
    if (signal.aborted) throw new Error("Plugin has stopped");
    if (!source.getHosts().some((host) => host.serverId === serverId)) {
      throw new Error(`Unknown Paseo host: ${serverId}`);
    }
    const host = source.getSnapshot(serverId);
    if (host?.connectionStatus !== "online" || !host.client) {
      throw new Error(`Paseo host is disconnected: ${serverId}`);
    }
    return host.client;
  }
  function getConnection(serverId: string): PluginHostConnection {
    const client = resolve(serverId);
    const existing = connections.get(serverId);
    if (existing?.client === client) return existing;
    const entry = { client, lifetime: new AbortController() };
    connections.set(serverId, entry);
    existing?.lifetime.abort(new Error(`Paseo connection changed: ${serverId}`));
    return entry;
  }
  function refresh() {
    for (const [serverId, entry] of connections) {
      if (
        !source.getHosts().some((host) => host.serverId === serverId) ||
        source.getSnapshot(serverId)?.client !== entry.client
      ) {
        connections.delete(serverId);
        entry.lifetime.abort(new Error(`Paseo connection changed: ${serverId}`));
      }
    }
    const next = readHosts();
    if (JSON.stringify(snapshot) === JSON.stringify(next)) return;
    snapshot = next;
    for (const listener of listeners) listener();
  }
  snapshot = readHosts();
  const unsubscribeRuntime = source.subscribeAll(refresh);
  const unsubscribeHosts = source.subscribeHostList(refresh);
  function stop() {
    unsubscribeRuntime();
    unsubscribeHosts();
    listeners.clear();
    for (const entry of connections.values()) entry.lifetime.abort();
    connections.clear();
  }
  if (signal.aborted) stop();
  else signal.addEventListener("abort", stop, { once: true });
  return {
    getConnection,
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      if (signal.aborted) return () => {};
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getPaseoClient(serverId: string): PaseoApi {
      const entry = getConnection(serverId);
      if (entry.api) return entry.api;
      const { client, lifetime } = entry;
      let released = false;
      // Guard even retained SDK handles against unload, offline calls, and replaced connections.
      // Methods keep the real receiver because DaemonClient owns private state.
      const borrowed = new Proxy(client, {
        get(target, key) {
          const value: unknown = Reflect.get(target, key, target);
          if (typeof value !== "function") return value;
          return (...args: unknown[]) => {
            if (released || lifetime.signal.aborted)
              throw new Error(`Paseo client is released: ${serverId}`);
            if (resolve(serverId) !== client) {
              throw new Error(`Paseo connection changed; call getPaseoClient again: ${serverId}`);
            }
            return Reflect.apply(value, target, args);
          };
        },
      });
      const api = createPaseoApi(borrowed, { signal: lifetime.signal });
      const dispose = api.dispose;
      api.dispose = () => {
        if (entry.api === api) entry.api = undefined;
        released = true;
        return dispose();
      };
      entry.api = api;
      return api;
    },
  };
}

export function createPluginHostRpc(input: {
  client: DaemonClient;
  serverId: string;
  pluginId: string;
  lifetime: AbortSignal;
  getConnection: ReturnType<typeof createPluginHosts>["getConnection"];
}): { invoke: PluginInvoke; subscribe: PluginSubscribe } {
  const { serverId, pluginId, getConnection } = input;
  const subscribeLocal = createPluginSubscribe(input);
  const isRemote = (target: string | undefined): target is string =>
    target !== undefined && target !== serverId;
  return {
    async invoke(method, payload, target) {
      if (input.lifetime.aborted) throw new Error("Plugin has stopped");
      const client = isRemote(target) ? getConnection(target).client : input.client;
      return client.invokePluginRpc(pluginId, method, payload);
    },
    subscribe(method, payload, observer, target) {
      if (input.lifetime.aborted) throw new Error("Plugin has stopped");
      if (!isRemote(target)) return subscribeLocal(method, payload, observer);
      const { client, lifetime } = getConnection(target);
      const subscribe = createPluginSubscribe({ client, pluginId, lifetime: lifetime.signal });
      return subscribe(method, payload, observer);
    },
  };
}
