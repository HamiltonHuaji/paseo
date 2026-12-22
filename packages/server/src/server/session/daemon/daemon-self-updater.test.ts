import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import { c as createTar } from "tar";
import { DaemonUpdateCache } from "./daemon-update-cache.js";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import {
  DaemonSelfUpdateInProgressError,
  DaemonSelfUpdater,
  type DaemonSelfUpdateRuntime,
  type DaemonSelfUpdatePhase,
} from "./daemon-self-updater.js";
import {
  DefaultNpmGlobalPaseoCli,
  type CommandResult,
  type NpmGlobalPaseoInstall,
} from "./npm-global-cli.js";
import { OFFICIAL_PASEO_DISTRIBUTION } from "./distribution.js";

interface TestLogger {
  errors: Array<{ obj: object; msg?: string }>;
  warnings: Array<{ obj: object; msg?: string }>;
  error(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
}

type Inspection = NpmGlobalPaseoInstall | Error;
type RuntimeCall = "inspect" | "installLatest";

const globalRoot = "/global/lib";
const globalNodeModules = `${globalRoot}/node_modules`;
const cliPackagePath = `${globalNodeModules}/@getpaseo/cli`;
const npmServerPackageRoot = `${cliPackagePath}/node_modules/@getpaseo/server`;
const sourceServerPackageRoot = "/repo/packages/server";

function npmGlobalPaseoInstall(
  version: string,
  options?: { linked?: boolean },
): NpmGlobalPaseoInstall {
  return {
    version,
    packagePath: cliPackagePath,
    globalRootPath: globalRoot,
    isLinked: options?.linked === true,
  };
}

function createLogger(): TestLogger {
  return {
    errors: [],
    warnings: [],
    error(obj, msg) {
      this.errors.push({ obj, msg });
    },
    warn(obj, msg) {
      this.warnings.push({ obj, msg });
    },
  };
}

function createRuntime(input: {
  inspections: Inspection[];
  currentServerPackageRoot?: string | null;
  installResult?: CommandResult;
  calls?: RuntimeCall[];
}): DaemonSelfUpdateRuntime {
  const calls = input.calls ?? [];
  return {
    distribution: OFFICIAL_PASEO_DISTRIBUTION,
    npm: {
      async inspect() {
        calls.push("inspect");
        const inspection = input.inspections.shift();
        if (!inspection) {
          throw new Error("Unexpected npm global install inspection");
        }
        if (inspection instanceof Error) {
          throw inspection;
        }
        return inspection;
      },
      async installLatest() {
        calls.push("installLatest");
        return input.installResult ?? { exitCode: 0, stdout: "changed 42 packages", stderr: "" };
      },
    },
    installOrigin: {
      resolveCurrentServerPackageRoot() {
        return input.currentServerPackageRoot ?? npmServerPackageRoot;
      },
    },
  };
}

async function runUpdate(input: {
  runtime: DaemonSelfUpdateRuntime;
  daemonVersion?: string | null;
  desktopManaged?: boolean;
  phases?: DaemonSelfUpdatePhase[];
}) {
  const logger = createLogger();
  const home = mkdtempSync(path.join(tmpdir(), "paseo-update-"));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const updater = new DaemonSelfUpdater(input.runtime, new DaemonUpdateCache(home));
  const phases = input.phases ?? [];
  const result = await updater.update({
    daemonVersion: input.daemonVersion ?? "0.1.15",
    desktopManaged: input.desktopManaged ?? false,
    onProgress: (phase) => phases.push(phase),
    logger,
  });
  return { result, logger, phases };
}

describe("DaemonSelfUpdater", () => {
  test("probes and updates the running install's prefix when npm defaults elsewhere", async () => {
    const prefix = mkdtempSync(path.join(tmpdir(), "custom npm prefix "));
    onTestFinished(() => rmSync(prefix, { recursive: true, force: true }));
    const root = process.platform === "win32" ? prefix : path.join(prefix, "lib");
    const packagePath = path.join(root, "node_modules", "@getpaseo", "cli");
    mkdirSync(packagePath, { recursive: true });
    const commands: string[][] = [];
    let version = "0.1.15";
    const npm = new DefaultNpmGlobalPaseoCli(async (_command, args) => {
      commands.push(args);
      if (args[args.indexOf("--prefix") + 1] !== prefix) {
        return { exitCode: 1, stdout: "{}", stderr: "No CLI in npm's default prefix" };
      }
      if (args.includes("install")) version = "0.1.96";
      return {
        exitCode: 0,
        stderr: "",
        stdout: JSON.stringify({
          path: root,
          dependencies: { "@getpaseo/cli": { version, path: packagePath } },
        }),
      };
    });
    const { result } = await runUpdate({
      runtime: {
        distribution: OFFICIAL_PASEO_DISTRIBUTION,
        npm,
        installOrigin: {
          resolveCurrentServerPackageRoot: () =>
            path.join(packagePath, "node_modules", "@getpaseo", "server"),
        },
      },
    });
    expect(result).toEqual({ success: true, error: null, newVersion: "0.1.96" });
    expect(commands).toHaveLength(3);
    expect(commands.map((args) => args.slice(-2))).toEqual([
      ["--prefix", prefix],
      ["--prefix", prefix],
      ["--prefix", prefix],
    ]);
  });

  test("refuses a Desktop-managed daemon without touching npm", async () => {
    const calls: RuntimeCall[] = [];
    const runtime = createRuntime({ calls, inspections: [] });

    const { result, phases } = await runUpdate({ runtime, desktopManaged: true });

    expect(result).toEqual({
      success: false,
      error: "This daemon is managed by Paseo Desktop. Update Paseo Desktop on the host.",
      newVersion: null,
    });
    expect(phases).toEqual([]);
    expect(calls).toEqual([]);
  });

  test("updates a daemon that is running from the npm global cli install", async () => {
    const calls: RuntimeCall[] = [];
    const runtime = createRuntime({
      calls,
      inspections: [npmGlobalPaseoInstall("0.1.15"), npmGlobalPaseoInstall("0.1.96")],
    });

    const { result, phases } = await runUpdate({ runtime });

    expect(result).toEqual({
      success: true,
      error: null,
      newVersion: "0.1.96",
    });
    expect(phases).toEqual(["starting", "downloading", "installing", "complete"]);
    expect(calls).toEqual(["inspect", "installLatest", "inspect"]);
  });

  test("does not run install when npm global cli is missing", async () => {
    const calls: RuntimeCall[] = [];
    const runtime = createRuntime({
      calls,
      inspections: [new Error("@getpaseo/cli is not installed with npm -g on this host")],
    });

    const { result, phases } = await runUpdate({ runtime });

    expect(result.success).toBe(false);
    expect(result.error).toBe("@getpaseo/cli is not installed with npm -g on this host");
    expect(phases).toEqual(["starting"]);
    expect(calls).toEqual(["inspect"]);
  });

  test("does not update a daemon whose version does not match the npm global cli", async () => {
    const calls: RuntimeCall[] = [];
    const runtime = createRuntime({
      calls,
      inspections: [npmGlobalPaseoInstall("0.1.15")],
    });

    const { result } = await runUpdate({ runtime, daemonVersion: "0.1.96" });

    expect(result).toEqual({
      success: false,
      error:
        "This daemon is not running from the npm global @getpaseo/cli install (global npm has 0.1.15, daemon is 0.1.96).",
      newVersion: null,
    });
    expect(calls).toEqual(["inspect"]);
  });

  test("does not update a daemon running outside the npm global package tree", async () => {
    const calls: RuntimeCall[] = [];
    const runtime = createRuntime({
      calls,
      currentServerPackageRoot: sourceServerPackageRoot,
      inspections: [npmGlobalPaseoInstall("0.1.15")],
    });

    const { result } = await runUpdate({ runtime });

    expect(result).toEqual({
      success: false,
      error: "This daemon is not running from the npm global @getpaseo/cli install.",
      newVersion: null,
    });
    expect(calls).toEqual(["inspect"]);
  });

  test("does not update linked global installs", async () => {
    const runtime = createRuntime({
      inspections: [npmGlobalPaseoInstall("0.1.15", { linked: true })],
    });

    const { result } = await runUpdate({ runtime });

    expect(result).toEqual({
      success: false,
      error:
        "The global @getpaseo/cli install is linked; self-update only supports normal npm global installs.",
      newVersion: null,
    });
  });

  test("rejects concurrent update requests", async () => {
    const calls: RuntimeCall[] = [];
    let resolveInstall: ((result: CommandResult) => void) | null = null;
    let installStartedResolve: (() => void) | null = null;
    const installStarted = new Promise<void>((resolve) => {
      installStartedResolve = resolve;
    });
    const runtime: DaemonSelfUpdateRuntime = {
      distribution: OFFICIAL_PASEO_DISTRIBUTION,
      npm: {
        async inspect() {
          calls.push("inspect");
          return npmGlobalPaseoInstall("0.1.15");
        },
        async installLatest() {
          calls.push("installLatest");
          installStartedResolve?.();
          return new Promise<CommandResult>((resolve) => {
            resolveInstall = resolve;
          });
        },
      },
      installOrigin: {
        resolveCurrentServerPackageRoot() {
          return npmServerPackageRoot;
        },
      },
    };
    const logger = createLogger();
    const updater = new DaemonSelfUpdater(runtime);

    const firstUpdate = updater.update({
      daemonVersion: "0.1.15",
      desktopManaged: false,
      onProgress: () => {},
      logger,
    });
    await installStarted;

    await expect(
      updater.update({
        daemonVersion: "0.1.15",
        desktopManaged: false,
        onProgress: () => {},
        logger,
      }),
    ).rejects.toBeInstanceOf(DaemonSelfUpdateInProgressError);

    resolveInstall?.({ exitCode: 0, stdout: "updated", stderr: "" });
    await expect(firstUpdate).resolves.toMatchObject({ success: true });
    expect(calls).toEqual(["inspect", "installLatest", "inspect"]);
  });
});

test("an explicit fork update reinstalls the fork even when the running tree was replaced", async () => {
  const calls: RuntimeCall[] = [];
  const runtime = createRuntime({ calls, inspections: [npmGlobalPaseoInstall("0.13.1")] });
  runtime.distribution = {
    kind: "bundled",
    packageName: "@hamiltonhuaji/paseo-fork",
    version: "0.13.1",
    serverVersion: "0.13.0-beta.1",
    installSpec: "https://github.com/HamiltonHuaji/paseo/releases/latest/download/paseo-fork.tgz",
    packageRoot: "/replaced/package",
  };
  const { result } = await runUpdate({ runtime, daemonVersion: "0.13.0-beta.1" });
  expect(calls).toEqual(["installLatest", "inspect"]);
  expect(result).toEqual({ success: true, error: null, newVersion: "0.13.1" });
});

test("a source preview never installs a global package", async () => {
  const calls: RuntimeCall[] = [];
  const runtime = createRuntime({ calls, inspections: [] });
  runtime.distribution = {
    kind: "source",
    packageName: "@hamiltonhuaji/paseo-fork",
    version: "0.13.1",
    serverVersion: "0.13.0-beta.1",
    packageRoot: "/checkout",
  };
  const { result } = await runUpdate({ runtime });
  expect(result.success).toBe(false);
  expect(result.error).toMatch(/source checkout/);
  expect(calls).toEqual([]);
});

async function createDownloadFixture() {
  const home = mkdtempSync(path.join(tmpdir(), "paseo-download-"));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const packageName = "@hamiltonhuaji/paseo-fork";
  const version = "0.18.1010";
  mkdirSync(path.join(home, "package"));
  writeFileSync(
    path.join(home, "package/package.json"),
    JSON.stringify({ name: packageName, version }),
  );
  await createTar({ cwd: home, file: path.join(home, "release.tgz"), gzip: true }, [
    "package/package.json",
  ]);
  const bytes = readFileSync(path.join(home, "release.tgz"));
  const metadata = {
    version,
    size: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
  const calls: RuntimeCall[] = [];
  const runtime = createRuntime({ calls, inspections: [npmGlobalPaseoInstall(version)] });
  runtime.distribution = {
    kind: "bundled",
    packageName,
    version: "0.18.1009",
    serverVersion: "0.18.1",
    installSpec: "https://github.com/HamiltonHuaji/paseo/releases/latest/download/paseo-fork.tgz",
    packageRoot: "/global/fork",
  };
  const requests: string[] = [];
  const cache = new DaemonUpdateCache(home, async (url) => {
    requests.push(String(url));
    return new Response(bytes);
  });
  const updater = new DaemonSelfUpdater(runtime, cache);
  return { home, runtime, cache, updater, calls, requests, bytes, metadata };
}

test("prepares only the requested release, then installs the verified local archive on explicit request", async () => {
  const { runtime, cache, updater, calls, requests, bytes, metadata } =
    await createDownloadFixture();
  expect(await updater.getDownloadedPackage()).toBeNull();
  expect(requests).toEqual([]);
  const job = updater.download(metadata);
  expect(updater.download(metadata).id).toBe(job.id);
  await vi.waitFor(() => expect(updater.getStatus()?.status).toBe("complete"));
  expect(await updater.getDownloadedPackage()).toEqual(metadata);
  expect(calls).toEqual([]);
  const restarted = new DaemonSelfUpdater(runtime, cache);
  restarted.download(metadata);
  await vi.waitFor(() => expect(restarted.getStatus()?.status).toBe("complete"));
  expect(requests).toEqual([
    "https://github.com/HamiltonHuaji/paseo/releases/download/v0.18.1010/paseo-fork.tgz",
  ]);
  const install = vi.spyOn(runtime.npm, "installLatest").mockImplementation(async (options) => {
    expect(readFileSync(options!.installSpec!)).toEqual(bytes);
    return { exitCode: 0, stdout: "", stderr: "" };
  });
  const result = await restarted.update({
    downloadedSha256: metadata.sha256,
    daemonVersion: "0.18.1",
    desktopManaged: false,
    logger: createLogger(),
    onProgress: () => {},
  });
  expect(result.success).toBe(true);
  expect(install).toHaveBeenCalledTimes(1);
  expect(await restarted.getDownloadedPackage()).toBeNull();
});

test("a corrupt or replaced download cannot fall through to npm or the latest URL", async () => {
  const { home, updater, metadata, calls, bytes } = await createDownloadFixture();
  const input = {
    daemonVersion: "0.18.1",
    desktopManaged: false,
    logger: createLogger(),
    onProgress: () => {},
  };
  expect(() => updater.download({ ...metadata, version: "../../latest" })).toThrow(/version/);
  updater.download({ ...metadata, size: metadata.size + 1 });
  await vi.waitFor(() => expect(updater.getStatus()?.status).toBe("failed"));
  expect(await updater.getDownloadedPackage()).toBeNull();
  updater.download({ ...metadata, version: "0.18.1011" });
  await vi.waitFor(() => expect(updater.getStatus()?.error).toMatch(/selected version/));
  expect(await updater.getDownloadedPackage()).toBeNull();
  updater.download(metadata);
  await vi.waitFor(() => expect(updater.getStatus()?.status).toBe("complete"));
  expect(await updater.update({ ...input, downloadedSha256: "a".repeat(64) })).toMatchObject({
    success: false,
  });
  expect(await updater.getDownloadedPackage()).toEqual(metadata);
  writeFileSync(
    path.join(home, "cache", "daemon-update", metadata.sha256 + ".tgz"),
    Buffer.alloc(bytes.length),
  );
  expect(await updater.update({ ...input, downloadedSha256: metadata.sha256 })).toMatchObject({
    success: false,
    error: expect.stringContaining("verification"),
  });
  expect(await updater.getDownloadedPackage()).toBeNull();
  expect(calls).toEqual([]);
});

test("a stalled download can be cancelled without installing and retried", async () => {
  const { home, runtime, calls, metadata, bytes } = await createDownloadFixture();
  let stall = true;
  let started!: () => void;
  const fetching = new Promise<void>((resolve) => {
    started = resolve;
  });
  const cache = new DaemonUpdateCache(home, async (_url, options) => {
    if (!stall) return new Response(bytes);
    return new Promise<Response>((_, reject) => {
      options?.signal?.addEventListener("abort", () => reject(options.signal?.reason));
      started();
    });
  });
  const updater = new DaemonSelfUpdater(runtime, cache);
  const job = updater.download(metadata);
  await fetching;
  await expect(
    updater.update({
      daemonVersion: "0.18.1",
      desktopManaged: false,
      onProgress: () => {},
      logger: createLogger(),
    }),
  ).rejects.toThrow(DaemonSelfUpdateInProgressError);
  await updater.cancel(job.id);
  await vi.waitFor(() => expect(updater.getStatus()?.status).toBe("cancelled"));
  expect(await updater.getDownloadedPackage()).toBeNull();
  stall = false;
  updater.download(metadata);
  await vi.waitFor(() => expect(updater.getStatus()?.status).toBe("complete"));
  expect(calls).toEqual([]);
});
