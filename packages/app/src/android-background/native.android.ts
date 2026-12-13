import { NativeModule, requireNativeModule } from "expo-modules-core";
import type { BackgroundMinutes } from "./preferences";

export interface BackgroundSessionStatus {
  serviceId: string | null;
  remainingMs: number;
  batteryUnrestricted: boolean;
  manufacturer: string;
  error: string | null;
}

declare class BackgroundSessionModule extends NativeModule<{
  onStopped: (event: { serviceId: string }) => void;
}> {
  configure(minutes: BackgroundMinutes, hasHosts: boolean | null): Promise<void>;
  getStatus(): Promise<BackgroundSessionStatus>;
  openBatterySettings(): Promise<void>;
}

export const backgroundSession =
  requireNativeModule<BackgroundSessionModule>("PaseoBackgroundSession");
