import { useQueryClient } from "@tanstack/react-query";
import { useFetchQuery } from "@/data/query";
import { useAppSettings } from "@/hooks/use-settings";
import { APP_SETTINGS_QUERY_KEY, type AppSettings } from "@/hooks/use-settings/storage";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { fetchDaemonRelease, prepareDaemonUpdate } from "./daemon-release";

const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
const RELEASE_CACHE_MS = 15 * 60 * 1000;

export function useDaemonDownloadCheck(serverId: string, watch: boolean) {
  const queryClient = useQueryClient();
  const connected = useHostRuntimeIsConnected(serverId);
  const client = useHostRuntimeClient(serverId);
  const { settings } = useAppSettings();
  const version = useSessionStore((state) => {
    const info = state.sessions[serverId]?.serverInfo;
    return info?.features?.daemonUpdateDownload ? info.distribution?.version : null;
  });
  const optedIn = settings.daemonAutoDownloadHosts.includes(serverId);
  const enabled = Boolean(connected && client && version && optedIn);
  const check = useFetchQuery({
    dataShape: "value",
    queryKey: ["daemonReleaseCheck", serverId, version],
    enabled: watch && enabled,
    staleTimeMs: RELEASE_CACHE_MS,
    refetchOnMount: true,
    refetchOnWindowFocus: true,
    refetchInterval: CHECK_INTERVAL_MS,
    retry: false,
    queryFn: async ({ signal }) => {
      if (!client || !version || !enabled) return null;
      const latest = await queryClient.fetchQuery({
        queryKey: ["forkDaemonRelease"],
        staleTime: RELEASE_CACHE_MS,
        queryFn: () => fetchDaemonRelease(),
      });
      // The host, connection or preference can change during either network round trip.
      await prepareDaemonUpdate({
        version,
        latest,
        client,
        enabled: () => {
          const info = client.getLastServerInfoMessage();
          const current = queryClient.getQueryData<AppSettings>(APP_SETTINGS_QUERY_KEY);
          return (
            !signal.aborted &&
            client.isConnected &&
            info?.serverId === serverId &&
            info.features?.daemonUpdateDownload === true &&
            info.distribution?.version === version &&
            current?.daemonAutoDownloadHosts.includes(serverId) === true
          );
        },
      });
      return latest;
    },
  });
  return { check, optedIn, supported: Boolean(version) };
}

export function DaemonUpdateCheck({ serverId }: { serverId: string }) {
  useDaemonDownloadCheck(serverId, true);
  return null;
}
