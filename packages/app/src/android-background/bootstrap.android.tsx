import { useEffect } from "react";
import { AppState } from "react-native";
import { useAppSettings } from "@/hooks/use-settings";
import { isForkBuild, isFdroidBuild } from "@/constants/build-profile";
import { useHosts, useHostRegistryLoaded } from "@/runtime/host-runtime";
import { initializeConnectedNotifications } from "@/utils/os-notifications.android";
import { backgroundSession } from "./native.android";

export function AndroidBackgroundSession(): null {
  const { settings, isLoading } = useAppSettings();
  const hosts = useHosts();
  const hostsLoaded = useHostRegistryLoaded();

  useEffect(() => {
    if (isLoading || !isForkBuild || isFdroidBuild) return;
    void backgroundSession
      .configure(settings.androidBackgroundMinutes, hostsLoaded ? hosts.length > 0 : null)
      .catch((error) => console.warn("[BackgroundSession] Configuration failed", error));
  }, [settings.androidBackgroundMinutes, isLoading, hostsLoaded, hosts.length]);

  useEffect(() => {
    if (isLoading || !settings.notifications.enabled || !isForkBuild || isFdroidBuild) return;
    function initialize() {
      if (AppState.currentState !== "active") return;
      void initializeConnectedNotifications().catch((error) =>
        console.warn("[Notifications] Initialization failed", error),
      );
    }
    initialize();
    const listener = AppState.addEventListener("change", initialize);
    return () => listener.remove();
  }, [isLoading, settings.notifications.enabled]);
  return null;
}
