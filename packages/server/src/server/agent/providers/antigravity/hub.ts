import type { ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { homedir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Logger } from "pino";
import { z } from "zod";
import { spawnProcess } from "../../../../utils/spawn.js";
import { terminateWithTreeKill } from "../../../../utils/tree-kill.js";
import type { ManagedProcessRegistry } from "../../../managed-processes/managed-processes.js";
import { resolvePaseoHome } from "../../../paseo-home.js";
import {
  createProviderEnvSpec,
  resolveProviderLaunch,
  type ProviderRuntimeSettings,
} from "../../provider-launch-config.js";
import { ensureHubAuthenticatedFromCli, resolveAntigravityHomeDir } from "./auth.js";
import { AntigravityRpc } from "./native-rpc.js";

export interface HubOptions {
  cwd?: string;
  logger: Logger;
  runtimeSettings?: ProviderRuntimeSettings;
  managedProcesses: ManagedProcessRegistry;
  /** Bootstrap's stale-process reconciliation must settle before admitting a writer. */
  ready?: Promise<void>;
  signal?: AbortSignal;
  paseoHome?: string;
}

export class AntigravityHub {
  readonly rpc: AntigravityRpc;
  readonly signal: AbortSignal;
  private closing = false;
  private closePromise: Promise<void> | null = null;
  private recordId: string | null = null;

  private constructor(
    private readonly options: HubOptions,
    private readonly child: ChildProcess,
    private readonly directory: string,
    private readonly abort: AbortController,
    port: number,
    token: string,
  ) {
    this.signal = abort.signal;
    this.rpc = new AntigravityRpc({ port, token, signal: this.signal });
    child.stdout?.resume(); // Hub stdout contains a browser bootstrap secret; never log it.
    child.stderr?.resume();
    child.once("error", (error) => abort.abort(error));
    child.once("exit", (code, signal) => {
      const error = new Error(`Antigravity Hub exited (code=${code}, signal=${signal})`);
      if (!this.closing) options.logger.warn({ code, signal }, error.message);
      abort.abort(error);
    });
  }

  static async start(options: HubOptions): Promise<AntigravityHub> {
    await options.ready;
    options.signal?.throwIfAborted();
    const root = path.join(options.paseoHome ?? resolvePaseoHome(), "runtime", "antigravity");
    await mkdir(root, { recursive: true, mode: 0o700 });
    const directory = await mkdtemp(path.join(root, "hub-"));
    const abort = new AbortController();
    let hub: AntigravityHub | undefined;
    try {
      const port = await availablePort();
      const token = randomBytes(32).toString("hex");
      const launch = await resolveProviderLaunch({
        commandConfig: options.runtimeSettings?.command,
        defaultBinary: "agy",
      });
      const args = [
        ...launch.args,
        "--hub",
        `--hub-port=${port}`,
        "--app_data_dir=antigravity-cli",
        `--log-file=${path.join(directory, "hub.log")}`,
      ];
      const child = spawnProcess(launch.command, args, {
        cwd: options.cwd ?? homedir(),
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
        ...createProviderEnvSpec({
          runtimeSettings: options.runtimeSettings,
          overlays: [
            {
              AGY_ENABLE_HUB: "1",
              ANTIGRAVITY_SERVER_CSRF_TOKEN: token,
            },
          ],
        }),
      });
      hub = new AntigravityHub(options, child, directory, abort, port, token);
      if (child.pid === undefined) {
        await new Promise<void>((resolve, reject) => {
          child.once("spawn", resolve);
          child.once("error", reject);
        });
      }
      if (child.pid === undefined) throw new Error("Antigravity Hub has no process identity");
      const record = await options.managedProcesses.record({
        owner: { provider: "antigravity", kind: "hub" },
        pid: child.pid,
        command: launch.command,
        args,
        metadata: {
          directory,
          ownsProcessGroup: process.platform !== "win32",
        },
      });
      hub.recordId = record.id;
      if (!record.identity.startedAt)
        throw new Error("Could not record Antigravity Hub startup identity");
      const signal = AbortSignal.any([
        abort.signal,
        AbortSignal.timeout(30_000),
        ...(options.signal ? [options.signal] : []),
      ]);
      while (true) {
        signal.throwIfAborted();
        try {
          // A cold Hub can accept HTTP before GetStatus finishes initializing.
          // Let that response use the shared 30-second startup deadline.
          await hub.rpc.call({
            method: "GetStatus",
            body: {},
            schema: z.object({}),
            signal,
          });
          await ensureHubAuthenticatedFromCli(
            hub.rpc,
            resolveAntigravityHomeDir(options.runtimeSettings),
            signal,
          ).catch(() => false);
          signal.throwIfAborted();
          return hub;
        } catch (error) {
          signal.throwIfAborted();
          if (!(error instanceof Error) || !("code" in error) || error.code !== "ECONNREFUSED")
            throw error;
          await delay(50, undefined, { signal });
        }
      }
    } catch (error) {
      if (hub) await hub.close();
      else await rm(directory, { recursive: true, force: true });
      throw error;
    }
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    this.abort.abort(new Error("Antigravity Hub is closing"));
    this.closePromise = this.release().catch((error: unknown) => {
      this.closePromise = null;
      throw error;
    });
    return this.closePromise;
  }

  private async release(): Promise<void> {
    const outcome = await terminateWithTreeKill(this.child, {
      gracefulTimeoutMs: 5_000,
      forceTimeoutMs: 2_000,
      ownsProcessGroup: process.platform !== "win32",
    });
    if (outcome === "kill-timeout")
      throw new Error("Antigravity Hub did not stop; runtime ownership retained");
    if (this.recordId) {
      await this.options.managedProcesses.remove(this.recordId);
      this.recordId = null;
    }
    await rm(this.directory, { recursive: true, force: true });
  }
}

async function availablePort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        reject(new Error("No loopback port allocated"));
        return;
      }
      server.close((error) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(address.port);
      });
    });
  });
}
