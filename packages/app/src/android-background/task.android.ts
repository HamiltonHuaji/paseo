import { AppRegistry } from "react-native";
import { backgroundSession } from "./native.android";

async function runTask({ serviceId }: { serviceId: string }): Promise<void> {
  let finish = () => {};
  const stopped = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const listener = backgroundSession.addListener("onStopped", (event) => {
    if (event.serviceId === serviceId) finish();
  });
  try {
    const status = await backgroundSession.getStatus();
    if (status.serviceId !== serviceId) return;
    // Load after entry setup, as HostRuntime depends on initialized Unistyles.
    const { getHostRuntimeStore } = await import("@/runtime/host-runtime");
    await getHostRuntimeStore().boot();
    await stopped;
  } finally {
    listener.remove();
  }
}

export function registerBackgroundSessionTask(): void {
  AppRegistry.registerHeadlessTask("PaseoBackgroundSession", () => runTask);
}
