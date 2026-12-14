import { getIsElectron } from "@/constants/platform";
import { readHostBrowserRouting } from "@/desktop/browser/proxy";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { openExternalUrl } from "@/utils/open-external-url";
import { openViewer, type ViewerOpenPorts } from "./open";
import { canProxyViewers, ensureViewerProxy } from "./proxy";
import { resolveViewerConnection } from "./connection";

export interface ViewerBrowserDestination {
  workspaceServerId?: string;
  openUrl: ViewerOpenPorts["openUrl"];
}

export function canRouteViewerOnHost(serverId: string): boolean {
  if (!getIsElectron()) return false;
  const snapshot = getHostRuntimeStore().getSnapshot(serverId);
  if (snapshot?.connectionStatus !== "online") return false;
  const routing = readHostBrowserRouting(serverId);
  if (routing.kind === "remote") return routing.support === "supported";
  // A localhost TCP endpoint can itself be a forwarded remote control port.
  const type = snapshot.activeConnection?.type;
  return type === "directSocket" || type === "directPipe";
}

export function openHostViewer(
  serverId: string,
  path: string,
  browser?: ViewerBrowserDestination,
): Promise<void> {
  const runtime = getHostRuntimeStore();
  const client = runtime.getClient(serverId);
  const snapshot = runtime.getSnapshot(serverId);
  const host = runtime.getHosts().find((candidate) => candidate.serverId === serverId);
  const route = host?.connections.find(
    (connection) => connection.id === snapshot?.activeConnectionId,
  );
  const connection = resolveViewerConnection(route, host?.password);
  const hostRoutingServerId =
    browser?.workspaceServerId === serverId && canRouteViewerOnHost(serverId)
      ? serverId
      : undefined;
  return openViewer(
    {
      serverId,
      connection,
      serverInfo: client?.getLastServerInfoMessage() ?? null,
      directHttpUrl: client?.resolveDirectHttpUrl("/") ?? null,
    },
    path,
    {
      ensureProxy: canProxyViewers() ? ensureViewerProxy : null,
      openUrl: browser?.openUrl ?? ((url) => openExternalUrl(url)),
      hostRoutingServerId,
    },
  );
}
