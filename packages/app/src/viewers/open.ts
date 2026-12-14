import type { BrowserRoutingMode } from "@/desktop/browser/store/state";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type {
  ViewerConnection,
  ViewerProxyInput,
} from "@getpaseo/client/internal/viewer-http-proxy";

type ViewerServerInfo = Pick<
  NonNullable<ReturnType<DaemonClient["getLastServerInfoMessage"]>>,
  "experimentViewer" | "features"
>;

export interface ViewerOpenTarget {
  serverId: string;
  connection: ViewerConnection | null;
  serverInfo: ViewerServerInfo | null;
  directHttpUrl: string | null;
}

export interface ViewerOpenPorts {
  ensureProxy: ((input: ViewerProxyInput) => Promise<{ origin: string }>) | null;
  openUrl: (url: string, routingMode: BrowserRoutingMode) => void | Promise<void>;
  /** Only set when the browser has a route into this host's own network. */
  hostRoutingServerId?: string;
}

export function resolveDirectViewerUrl(target: ViewerOpenTarget, path: string): string | null {
  const viewer = target.serverInfo?.experimentViewer;
  // A browser without host routing can only use a network listener directly.
  if (!viewer || viewer.scope === "loopback") return null;
  if (target.connection?.type !== "directTcp" || !target.directHttpUrl) return null;
  const origin = new URL(target.directHttpUrl);
  origin.port = String(viewer.port);
  return `${origin.origin}${path}`;
}

function viewerListenerUrl(
  viewer: NonNullable<ViewerServerInfo["experimentViewer"]>,
  path: string,
) {
  // The listener is plain HTTP even when the daemon control connection uses TLS.
  let host = viewer.host.replace(/^\[|\]$/g, "");
  if (host === "0.0.0.0") host = "127.0.0.1";
  if (host === "::") host = "::1";
  if (host.includes(":")) host = `[${host}]`;
  const origin = new URL(`http://${host}:${viewer.port}`);
  if (origin.username || origin.password || origin.pathname !== "/" || origin.search || origin.hash)
    throw new Error("Invalid viewer listener");
  return `${origin.origin}${path}`;
}

export async function openViewer(
  target: ViewerOpenTarget,
  path: string,
  ports: ViewerOpenPorts,
): Promise<void> {
  const viewer = target.serverInfo?.experimentViewer;
  if (viewer && ports.hostRoutingServerId === target.serverId) {
    await ports.openUrl(viewerListenerUrl(viewer, path), "host");
    return;
  }
  if (!target.connection) throw new Error("Connect to this host before opening the viewer");
  if (ports.ensureProxy) {
    if (target.serverInfo?.features?.viewerHttpProxy !== true) {
      throw new Error("Update the host to open viewers");
    }
    // External browsers, Android and tabs attached to a different host need
    // this device's origin, even over a direct TCP connection.
    const { origin } = await ports.ensureProxy({
      serverId: target.serverId,
      connection: target.connection,
    });
    await ports.openUrl(`${origin}${path}`, "local");
    return;
  }
  const url = resolveDirectViewerUrl(target, path);
  if (!url) {
    throw new Error(
      "Open this viewer from desktop or Android with viewer forwarding, or connect directly to a network-accessible viewer host",
    );
  }
  await ports.openUrl(url, "local");
}
