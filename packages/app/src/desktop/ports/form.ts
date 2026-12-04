import { PortForwardSchema, type PortForward } from "@getpaseo/client/internal/port-forwarding";

export function openPortForm(serverId: string, record?: PortForward) {
  const targetHost = record?.host.includes(":") ? `[${record.host}]` : record?.host;
  let state = {
    target: record ? `${record.scheme}://${targetHost}:${record.port}` : "",
    localPort: record ? String(record.localPort) : "",
    name: record?.name ?? "",
    pending: false,
    error: null as string | null,
  };
  const listeners = new Set<() => void>();
  function publish(patch: Partial<typeof state>) {
    state = { ...state, ...patch };
    for (const listener of listeners) listener();
  }
  return {
    getState: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    set: (field: "target" | "localPort" | "name", value: string) =>
      publish({ [field]: value, error: null }),
    close: () => listeners.clear(),
    async submit(
      add: (input: {
        id?: string;
        serverId: string;
        host: string;
        port: number;
        localPort: number;
        name: string;
        scheme: "http" | "https";
      }) => Promise<void>,
      invalidMessage: string,
    ) {
      if (state.pending) return false;
      publish({ pending: true, error: null });
      try {
        let target = state.target.trim();
        if (/^\d+$/.test(target)) target = `127.0.0.1:${target}`;
        const url = new URL(target.includes("://") ? target : `http://${target}`);
        const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
        const local = state.localPort.trim();
        if (local && !/^\d+$/.test(local)) throw new Error(invalidMessage);
        if (
          !["http:", "https:"].includes(url.protocol) ||
          url.username ||
          url.password ||
          url.pathname !== "/" ||
          url.search ||
          url.hash
        )
          throw new Error(invalidMessage);
        const parsed = PortForwardSchema.safeParse({
          id: "draft",
          enabled: true,
          scheme: url.protocol === "https:" ? "https" : "http",
          serverId,
          host: url.hostname.replace(/^\[|\]$/g, ""),
          port,
          localPort: local ? Number(local) : 0,
          name: state.name.trim(),
        });
        if (!parsed.success) throw new Error(invalidMessage);
        const { host, localPort, name, scheme } = parsed.data;
        await add({ id: record?.id, serverId, host, port, localPort, name, scheme });
        return true;
      } catch (error) {
        publish({ error: error instanceof Error ? error.message : invalidMessage });
        return false;
      } finally {
        publish({ pending: false });
      }
    },
  };
}
