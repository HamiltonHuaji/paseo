interface UnconfirmedTerminalProcess {
  pid: number;
  role: string;
  reason: string;
  detail: string;
}
interface WorkerStatus {
  pid: number;
  serverId: string;
  version: string | null;
  // Absent on daemons without terminalsSurviveRestart, which have no terminal cleanup to report.
  terminalCleanupUnconfirmed?: UnconfirmedTerminalProcess[];
}
interface StatusReader {
  getStatus: () => Promise<WorkerStatus>;
  signal?: AbortSignal;
}

export function throwIfUpdateCancelled(signal?: AbortSignal): void {
  // React Native's AbortSignal provides `aborted`, but not `throwIfAborted`.
  if (signal?.aborted) {
    throw (
      signal.reason ??
      Object.assign(new Error("Update cancelled by the user"), { name: "AbortError" })
    );
  }
}

export interface SettingsDaemonRestartDeps extends StatusReader {
  restartServer: (reason: string, options: { killTerminals: boolean }) => Promise<unknown>;
}

/**
 * Acknowledgment starts the wait; only a different ready worker completes it. Terminals survive
 * the restart unless `killTerminals` is set (daemons advertising terminalsSurviveRestart); then
 * the replacement must also report every terminal process gone.
 */
export async function restartDaemonFromSettings(
  hostServerId: string,
  reason: string,
  deps: SettingsDaemonRestartDeps,
  options: { killTerminals: boolean } = { killTerminals: false },
): Promise<void> {
  const previous = await readSelectedWorker(hostServerId, deps);
  let acknowledged = false;
  try {
    await deps.restartServer(reason, options);
    acknowledged = true;
  } catch (error) {
    if (!isReconnectFailure(error)) throw error;
  }
  let replacement: WorkerStatus;
  try {
    replacement = await observeReplacement(previous, deps);
  } catch (error) {
    throw new Error(`Restart acknowledged: ${acknowledged}. ${String(error)}`, { cause: error });
  }
  const unconfirmed = replacement.terminalCleanupUnconfirmed ?? [];
  if (options.killTerminals && unconfirmed.length > 0) {
    throw new Error(
      [
        "The daemon restarted, but closing its terminals was not confirmed; these processes may still be running:",
        ...unconfirmed.map(
          (entry) => `pid ${entry.pid} (${entry.role}): ${entry.reason} (${entry.detail})`,
        ),
        "Stopping the daemon retries the cleanup.",
      ].join("\n"),
    );
  }
}

export async function updateDaemonFromSettings(
  hostServerId: string,
  deps: StatusReader & {
    updateDaemon: () => Promise<{
      success: boolean;
      error: string | null;
      newVersion: string | null;
    }>;
  },
): Promise<{ workerVersion: string }> {
  let previous: WorkerStatus;
  try {
    previous = await readSelectedWorker(hostServerId, deps);
  } catch (error) {
    throw new Error(`Daemon status check failed before installation started. ${String(error)}`, {
      cause: error,
    });
  }
  let installed: Awaited<ReturnType<typeof deps.updateDaemon>>;
  try {
    installed = await deps.updateDaemon();
  } catch (error) {
    if (!isReconnectFailure(error)) throw error;
    const worker = await observeReplacement(previous, deps);
    return { workerVersion: worker.version ?? "unknown" };
  }
  if (!installed.success) throw new Error(installed.error ?? "Package installation failed");
  try {
    const worker = await observeReplacement(previous, deps);
    return { workerVersion: worker.version ?? "unknown" };
  } catch (error) {
    throw new Error(`Package installed; replacement worker was not confirmed. ${String(error)}`, {
      cause: error,
    });
  }
}

async function readSelectedWorker(serverId: string, deps: StatusReader): Promise<WorkerStatus> {
  const worker = await deps.getStatus();
  if (worker.serverId !== serverId) throw new Error("Daemon identity changed");
  return worker;
}

async function observeReplacement(
  previous: WorkerStatus,
  deps: StatusReader,
): Promise<WorkerStatus> {
  const deadline = Date.now() + 600_000;
  while (Date.now() < deadline) {
    throwIfUpdateCancelled(deps.signal);
    try {
      const current = await readSelectedWorker(previous.serverId, deps);
      throwIfUpdateCancelled(deps.signal);
      if (current.pid !== previous.pid) return current;
    } catch (error) {
      if (!isReconnectFailure(error)) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error("Replacement worker could not be confirmed. Check daemon status and logs.");
}

function isReconnectFailure(error: unknown): boolean {
  return Boolean(
    error &&
    typeof error === "object" &&
    "code" in error &&
    ["DAEMON_CONNECTION_LOST", "DAEMON_REQUEST_TIMEOUT"].includes(String(error.code)),
  );
}
