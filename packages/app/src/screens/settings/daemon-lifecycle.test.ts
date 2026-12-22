import { fetchDaemonRelease, prepareDaemonUpdate } from "../../updates/daemon-release";
import type { DaemonUpdateJob, DaemonUpdatePackage } from "@getpaseo/protocol/daemon-updates";

import { expect, test } from "vitest";
import { restartDaemonFromSettings, updateDaemonFromSettings } from "./daemon-lifecycle";

test("settings restart completes when a replacement worker is observed without a sampled disconnect", async () => {
  let pid = 10;
  await restartDaemonFromSettings("daemon", "settings", {
    getStatus: async () => ({ pid, version: "1.0.0", serverId: "daemon" }),
    restartServer: async () => {
      pid = 11;
    },
  });
  expect(pid).toBe(11);
});

test("settings restart keeps terminals by default and closes them only when asked", async () => {
  let pid = 10;
  const requests: Array<{ killTerminals: boolean }> = [];
  const deps = {
    getStatus: async () => ({ pid, version: "1.0.0", serverId: "daemon" }),
    restartServer: async (_reason: string, options: { killTerminals: boolean }) => {
      requests.push(options);
      pid += 1;
    },
  };
  await restartDaemonFromSettings("daemon", "settings", deps);
  await restartDaemonFromSettings("daemon", "settings", deps, { killTerminals: true });
  expect(requests).toEqual([{ killTerminals: false }, { killTerminals: true }]);
});

test("a close-terminals restart completes when the replacement reports every terminal closed", async () => {
  let pid = 10;
  await restartDaemonFromSettings(
    "daemon",
    "settings",
    {
      getStatus: async () => ({
        pid,
        version: "1.0.0",
        serverId: "daemon",
        terminalCleanupUnconfirmed: [],
      }),
      restartServer: async () => {
        pid = 11;
      },
    },
    { killTerminals: true },
  );
  expect(pid).toBe(11);
});

test("a close-terminals restart fails with the processes the replacement could not confirm closed", async () => {
  let pid = 10;
  const leftover = {
    pid: 4242,
    role: "terminal program",
    reason: "still alive",
    detail: "survived SIGKILL",
  };
  const deps = {
    getStatus: async () => ({
      pid,
      version: "1.0.0",
      serverId: "daemon",
      terminalCleanupUnconfirmed: pid === 10 ? [] : [leftover],
    }),
    restartServer: async () => {
      pid += 1;
    },
  };

  await expect(
    restartDaemonFromSettings("daemon", "settings", deps, { killTerminals: true }),
  ).rejects.toThrow("pid 4242 (terminal program): still alive (survived SIGKILL)");
  // Keeping terminals asks nothing of the cleanup, so a leftover does not fail it.
  await restartDaemonFromSettings("daemon", "settings", deps);
});

test("a status permission failure prevents the restart request", async () => {
  let restarted = false;
  await expect(
    restartDaemonFromSettings("daemon", "settings", {
      getStatus: async () => {
        throw new Error("Permission denied");
      },
      restartServer: async () => {
        restarted = true;
      },
    }),
  ).rejects.toThrow("Permission denied");
  expect(restarted).toBe(false);
});

test("a different responder fails confirmation immediately", async () => {
  let serverId = "daemon";
  await expect(
    restartDaemonFromSettings("daemon", "settings", {
      getStatus: async () => ({ pid: 10, version: "1.0.0", serverId }),
      restartServer: async () => {
        serverId = "other";
      },
    }),
  ).rejects.toThrow("identity changed");
});

test("a lost restart acknowledgment can still confirm the replacement", async () => {
  let pid = 10;
  await restartDaemonFromSettings("daemon", "settings", {
    getStatus: async () => ({ pid, version: "1.0.0", serverId: "daemon" }),
    restartServer: async () => {
      pid = 11;
      throw Object.assign(new Error("Connection lost"), { code: "DAEMON_CONNECTION_LOST" });
    },
  });
  expect(pid).toBe(11);
});

test("installation reports the replacement worker's actual version", async () => {
  let pid = 10;
  await expect(
    updateDaemonFromSettings("daemon", {
      getStatus: async () => ({ pid, version: "1.0.0", serverId: "daemon" }),
      updateDaemon: async () => {
        pid = 11;
        return { success: true, error: null, newVersion: "2.0.0" };
      },
    }),
  ).resolves.toEqual({ workerVersion: "1.0.0" });
});

test("successful installation waits for a replacement worker without comparing version strings", async () => {
  let pid = 10,
    version = "1.0.0";
  await expect(
    updateDaemonFromSettings("daemon", {
      getStatus: async () => ({ pid, version, serverId: "daemon" }),
      updateDaemon: async () => {
        pid = 11;
        version = "1.5.0";
        return { success: true, error: null, newVersion: "2.0.0" };
      },
    }),
  ).resolves.toEqual({ workerVersion: "1.5.0" });
});

test("RPC errors mentioning transport are not retried", async () => {
  let requested = false;
  await expect(
    restartDaemonFromSettings("daemon", "settings", {
      getStatus: async () => {
        if (requested)
          throw Object.assign(new Error("Connection policy denied by plugin"), {
            code: "permission_denied",
          });
        return { pid: 10, version: "1.0.0", serverId: "daemon" };
      },
      restartServer: async () => {
        requested = true;
      },
    }),
  ).rejects.toThrow("Connection policy denied by plugin");
});

const release = { version: "0.18.1010", size: 100, sha256: "a".repeat(64) };

test("the client reads the exact daemon asset and ignores a release still being built", async () => {
  const asset = { name: "paseo-fork.tgz", size: release.size, digest: "sha256:" + release.sha256 };
  const fetchRelease = (assets: unknown[]) =>
    fetchDaemonRelease(async (url) => {
      expect(url).toBe("https://api.github.com/repos/HamiltonHuaji/paseo/releases/latest");
      return Response.json({ tag_name: "v" + release.version, assets });
    });
  expect(await fetchRelease([])).toBeNull();
  expect(await fetchRelease([{ ...asset, digest: null }])).toBeNull();
  expect(await fetchRelease([{ ...asset, name: "other.tgz" }, asset])).toEqual(release);
  await expect(fetchDaemonRelease(async () => new Response(null, { status: 403 }))).rejects.toThrow(
    "403",
  );
});

test("only a newer fork distribution triggers a download, never an installation", async () => {
  const downloads: DaemonUpdatePackage[] = [];
  let enabled = false;
  let cached: DaemonUpdatePackage | null = null;
  let disconnectDuringStatus = false;
  let job: DaemonUpdateJob | null = null;
  const client = {
    async getDaemonUpdateState() {
      if (disconnectDuringStatus) enabled = false;
      return { job, downloadedPackage: cached };
    },
    async downloadDaemonUpdate(metadata: DaemonUpdatePackage): Promise<DaemonUpdateJob> {
      downloads.push(metadata);
      return {
        id: "dl",
        status: "running",
        phase: "downloading",
        downloadOnly: true,
        package: metadata,
        receivedBytes: 0,
        startedAt: 0,
        updatedAt: 0,
        output: "",
        error: null,
      };
    },
  };
  const check = (version: string) =>
    prepareDaemonUpdate({ version, latest: release, client, enabled: () => enabled });
  await check("0.18.1009");
  enabled = true;
  await check("0.18.1010");
  await check("0.18.1011");
  await check("invalid");
  cached = release;
  await check("0.18.1009");
  cached = null;
  disconnectDuringStatus = true;
  await check("0.18.1009");
  expect(downloads).toEqual([]);
  enabled = true;
  disconnectDuringStatus = false;
  await check("0.18.1009");
  expect(downloads).toEqual([release]);
  job = {
    id: "dl",
    status: "cancelled",
    phase: "downloading",
    downloadOnly: true,
    package: release,
    receivedBytes: 0,
    startedAt: 0,
    updatedAt: 0,
    output: "",
    error: null,
  };
  await check("0.18.1009");
  expect(downloads).toEqual([release]);
});
