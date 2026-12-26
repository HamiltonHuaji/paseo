import { nativeSessionTitle, readNativeTitle } from "./session-titles.js";
import { homedir } from "node:os";
import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { z } from "zod";
import type { Logger } from "pino";
import type {
  AgentClient,
  AgentClientInstallation,
  StoredTitleRequest,
  AgentConversationForkInput,
  AgentLaunchContext,
  AgentPersistenceHandle,
  AgentResumeSessionOptions,
  AgentSession,
  AgentSessionConfig,
  AgentSlashCommand,
  FetchCatalogOptions,
  ImportProviderSessionContext,
  ImportProviderSessionInput,
  ListImportableSessionsPageOptions,
  ListImportableSessionsOptions,
  ProviderRefreshContext,
} from "../../agent-sdk-types.js";
import type { ManagedProcessRegistry } from "../../../managed-processes/managed-processes.js";
import {
  checkProviderLaunchAvailable,
  createProviderEnv,
  resolveProviderLaunch,
  type ProviderRuntimeSettings,
} from "../../provider-launch-config.js";
import {
  ensureHubAuthenticatedFromCli,
  isAuthRpcError,
  isNotLoggedInMessage,
  resolveAntigravityHomeDir,
} from "./auth.js";
import { createCliInstallation } from "../cli-installation.js";
import { CAPABILITIES, MODES, sessionSpec } from "./configuration.js";
import {
  AntigravityHistoryReader,
  completedBoundary,
  readState,
  indexedSteps,
  stepItems,
} from "./history.js";
import { startBranch, NativeBranchOutcomeUnknown } from "./branch.js";
import { AntigravityHub } from "./hub.js";
import {
  ModelFlags,
  modelRoles,
  ModelResponse,
  StartResponse,
  SummariesResponse,
} from "./native-schema.js";
import { AntigravityModels } from "./models.js";
import { AntigravitySession } from "./session.js";
import { readAntigravityUsage } from "./usage.js";

interface ClientOptions {
  logger: Logger;
  runtimeSettings?: ProviderRuntimeSettings;
  managedProcesses?: ManagedProcessRegistry;
  ready?: Promise<void>;
  paseoHome?: string;
  openHub?: (signal?: AbortSignal) => Promise<HubRuntime>;
}
export type HubRuntime = Pick<AntigravityHub, "rpc" | "close"> & { signal?: AbortSignal };
interface SharedHubEntry {
  hub: HubRuntime;
  refs: number;
  closing: boolean;
}
const LegacyHandle = z
  .object({
    version: z.literal(1),
    data: z
      .object({ sessionId: z.string().optional(), conversationId: z.string().optional() })
      .passthrough(),
  })
  .passthrough();

export function nativeHandle(handle: AgentPersistenceHandle): AgentPersistenceHandle {
  if (handle.provider !== "antigravity") throw new Error("Not an Antigravity persistence handle");
  let sessionId = handle.nativeHandle ?? handle.sessionId;
  // COMPAT(antigravity-plugin-handle): added in v0.18.1, remove after all stored handles have migrated.
  if (handle.sessionId.startsWith("plugin:")) {
    const legacy = LegacyHandle.parse(JSON.parse(handle.sessionId.slice("plugin:".length)));
    const id = legacy.data.sessionId ?? legacy.data.conversationId;
    if (!id) throw new Error("Legacy Antigravity handle has no native session identity");
    sessionId = id;
  }
  if (!sessionId) throw new Error("Antigravity native session identity is missing");
  return {
    ...handle,
    sessionId,
    nativeHandle: sessionId,
    metadata: {
      ...handle.metadata,
      ...(sessionId !== handle.sessionId ? { agyLegacyHandle: handle.sessionId } : {}),
    },
  };
}

const ANTIGRAVITY_INSTALL_URL = "https://antigravity.google/docs/cli/";
const ANTIGRAVITY_UPDATED =
  "Antigravity is updated. Close active Antigravity sessions or restart the Paseo daemon so the shared Hub picks up the new binary.";

export class AntigravityClient implements AgentClient {
  readonly provider = "antigravity";
  readonly capabilities = CAPABILITIES;
  readonly catalogRefresh = "on_demand";
  readonly installation: AgentClientInstallation;
  private readonly sessions = new Set<AntigravitySession>();
  private sharedHub: SharedHubEntry | null = null;
  private startingHub: Promise<SharedHubEntry> | null = null;
  private stoppingHub: Promise<void> | null = null;
  private readonly shutdownSignal = new AbortController();
  private readonly catalogs = new WeakMap<AntigravityHub["rpc"], AntigravityModels>();
  private draftCatalog?: AntigravityModels;
  constructor(private readonly options: ClientOptions) {
    this.installation = createCliInstallation({
      name: "Antigravity",
      defaultBinary: "agy",
      runtimeSettings: options.runtimeSettings,
      installUrl: ANTIGRAVITY_INSTALL_URL,
      update: { args: ["update"], successMessage: ANTIGRAVITY_UPDATED },
    });
  }

  async listCommands(): Promise<AgentSlashCommand[]> {
    // Without this provider-level result, command discovery creates a throwaway
    // native conversation before discovering that session commands are unsupported.
    return [];
  }

  private async startSharedHub(): Promise<SharedHubEntry> {
    this.shutdownSignal.signal.throwIfAborted();
    let hub: HubRuntime;
    if (this.options.openHub) {
      hub = await this.options.openHub(this.shutdownSignal.signal);
    } else {
      if (!this.options.managedProcesses)
        throw new Error("Antigravity requires Paseo's managed process registry");
      hub = await AntigravityHub.start({
        ...this.options,
        managedProcesses: this.options.managedProcesses,
        cwd: homedir(),
        signal: this.shutdownSignal.signal,
      });
    }
    const entry: SharedHubEntry = { hub, refs: 0, closing: false };
    this.sharedHub = entry;
    hub.signal?.addEventListener(
      "abort",
      () => {
        if (this.sharedHub === entry && !entry.closing) this.sharedHub = null;
      },
      { once: true },
    );
    return entry;
  }

  private async releaseSharedHub(entry: SharedHubEntry): Promise<void> {
    entry.refs = Math.max(0, entry.refs - 1);
    if (entry.refs > 0 || entry.closing) return;
    entry.closing = true;
    if (this.sharedHub === entry) this.sharedHub = null;
    const stop = entry.hub.close().finally(() => {
      if (this.stoppingHub === stop) this.stoppingHub = null;
    });
    this.stoppingHub = stop;
    await stop;
  }

  private lease(entry: SharedHubEntry): HubRuntime {
    entry.refs++;
    let released = false;
    return {
      rpc: entry.hub.rpc,
      signal: entry.hub.signal,
      close: async () => {
        if (released) return;
        released = true;
        await this.releaseSharedHub(entry);
      },
    };
  }

  private async acquireHub(
    launchContext?: AgentLaunchContext,
    signal?: AbortSignal,
  ): Promise<HubRuntime> {
    if (launchContext?.wrap)
      throw new Error("Antigravity shared Hub does not support per-session launch wrappers");
    while (true) {
      this.shutdownSignal.signal.throwIfAborted();
      signal?.throwIfAborted();
      if (this.stoppingHub) {
        await raceAbort(this.stoppingHub, this.shutdownSignal.signal, signal);
        continue;
      }
      if (this.sharedHub && !this.sharedHub.closing && !this.sharedHub.hub.signal?.aborted) {
        return this.lease(this.sharedHub);
      }
      if (this.sharedHub?.hub.signal?.aborted) {
        const dead = this.sharedHub;
        this.sharedHub = null;
        if (!dead.closing) {
          dead.closing = true;
          const stop = dead.hub
            .close()
            .catch(() => undefined)
            .finally(() => {
              if (this.stoppingHub === stop) this.stoppingHub = null;
            });
          this.stoppingHub = stop;
          continue;
        }
      }
      if (!this.startingHub) {
        const start = this.startSharedHub().finally(() => {
          if (this.startingHub === start) this.startingHub = null;
        });
        this.startingHub = start;
      }
      const start = this.startingHub;
      let entry: SharedHubEntry;
      try {
        entry = await raceAbort(start, this.shutdownSignal.signal, signal);
      } catch (error) {
        // If our caller aborted while a shared startup succeeded with no remaining
        // waiters, do not leave an unreferenced Hub running.
        void (async () => {
          const started = await start.catch(() => undefined);
          if (started && started.refs === 0 && !started.closing) {
            await this.releaseSharedHub(started).catch(() => undefined);
          }
        })();
        throw error;
      }
      if (!entry.closing && !entry.hub.signal?.aborted) return this.lease(entry);
    }
  }

  private async session(
    handle: AgentPersistenceHandle,
    config: AgentSessionConfig,
    launch?: AgentLaunchContext,
    historyOnly = false,
    initialHub?: HubRuntime,
  ): Promise<AntigravitySession> {
    const writerRpc = historyOnly
      ? AntigravitySession.historyTransport(handle.sessionId)
      : undefined;
    const hub =
      initialHub ??
      (writerRpc
        ? { rpc: writerRpc, close: async () => undefined }
        : await this.acquireHub(launch));
    const session = new AntigravitySession({
      config,
      handle,
      hub,
      launchContext: launch,
      historyOnly,
      getModels: () => this.getModels(hub),
      onClosed: () => this.sessions.delete(session),
    });
    this.sessions.add(session);
    try {
      await session.initialize();
      return session;
    } catch (error) {
      await session.close();
      throw error;
    }
  }
  async createSession(
    config: AgentSessionConfig,
    launch?: AgentLaunchContext,
  ): Promise<AntigravitySession> {
    const hub = await this.acquireHub(launch);
    try {
      const selection = (await this.getModels(hub)).select(config);
      const result = await hub.rpc.call({
        method: "StartCascade",
        schema: StartResponse,
        body: {
          workspaceUris: [pathToFileURL(config.cwd).href],
          source: "CORTEX_TRAJECTORY_SOURCE_CLI",
          trajectoryType: "CORTEX_TRAJECTORY_TYPE_CASCADE",
          customAgentSpec: sessionSpec({}, config, launch, [], selection),
        },
      });
      return await this.session(
        { provider: this.provider, sessionId: result.cascadeId },
        config,
        launch,
        false,
        hub,
      );
    } catch (error) {
      await hub.close();
      throw error;
    }
  }
  async resumeSession(
    handle: AgentPersistenceHandle,
    overrides: Partial<AgentSessionConfig> = {},
    launch?: AgentLaunchContext,
    options?: AgentResumeSessionOptions,
  ): Promise<AntigravitySession> {
    const normalized = nativeHandle(handle);
    const cwd = overrides.cwd ?? z.string().optional().parse(handle.metadata?.cwd);
    if (!cwd) throw new Error("A working directory is required to restore Antigravity");
    return await this.session(
      normalized,
      { ...overrides, provider: this.provider, cwd },
      launch,
      options?.purpose === "history",
    );
  }
  async forkSession(
    source: AgentSession,
    input: AgentConversationForkInput,
    launch?: AgentLaunchContext,
  ): Promise<AntigravitySession> {
    if (!(source instanceof AntigravitySession))
      throw new Error("Antigravity fork requires a native source session");
    if (launch?.wrap)
      throw new Error("Antigravity shared Hub does not support per-session launch wrappers");
    const index = await completedBoundary(source.rpc, source.id, input.boundaryMessageId);
    const spec = await source.forkSpec(input.boundaryMessageId, input.targetConfig, launch);
    const targetId = await startBranch(source.rpc, {
      targetId: input.nativeTargetId,
      reuseExisting: input.reuseNativeTarget,
      parent: { conversationId: source.id, stepIndex: index },
      cwd: input.targetConfig.cwd,
      spec,
    });
    let hub: HubRuntime | undefined;
    try {
      hub = await this.acquireHub(launch);
      const sourceHandle = source.describePersistence();
      const metadata = { ...sourceHandle.metadata };
      delete metadata.agyPreviousBranch;
      delete metadata.agyRewindBoundary;
      delete metadata.rewindPending;
      return await this.session(
        {
          ...sourceHandle,
          sessionId: targetId,
          nativeHandle: targetId,
          metadata: {
            ...metadata,
            agyForkParent: source.id,
            agyForkBoundary: input.boundaryMessageId,
          },
        },
        input.targetConfig,
        launch,
        false,
        hub,
      );
    } catch (error) {
      await hub?.close();
      throw new NativeBranchOutcomeUnknown(
        `Antigravity fork created native conversation ${targetId}, but opening it failed: ${error instanceof Error ? error.message : String(error)}. Import that native conversation to recover it.`,
        { cause: error },
      );
    }
  }
  async recoverSessionTitle(input: StoredTitleRequest) {
    const id = nativeHandle(input.handle).sessionId;
    const hub = await this.acquireHub(input.context, input.signal);
    try {
      if (!input.acceptsPrompt("")) {
        const state = await readState(
          hub.rpc,
          id,
          { startIndex: 0, endIndexExclusive: 8 },
          input.signal,
        );
        const first = indexedSteps(state)
          .flatMap(({ index, step }) => stepItems(state, index, step))
          .find((item) => item.type === "user_message");
        if (!first || !input.acceptsPrompt(first.text)) return null;
      }
      return { title: await readNativeTitle(hub.rpc, id, input.signal), pending: true };
    } finally {
      await hub.close();
    }
  }

  async openHistoryReader(
    handle: AgentPersistenceHandle,
    _config: AgentSessionConfig,
    launch?: AgentLaunchContext,
    signal?: AbortSignal,
  ) {
    const normalized = nativeHandle(handle);
    const writerRpc = AntigravitySession.historyTransport(normalized.sessionId);
    if (writerRpc)
      return new AntigravityHistoryReader(writerRpc, normalized.sessionId, async () => undefined);
    const hub = await this.acquireHub(launch, signal);
    return new AntigravityHistoryReader(hub.rpc, normalized.sessionId, () => hub.close());
  }
  async isAvailable(signal?: AbortSignal): Promise<boolean> {
    signal?.throwIfAborted();
    const launch = await resolveProviderLaunch({
      commandConfig: this.options.runtimeSettings?.command,
      defaultBinary: "agy",
    });
    return (
      await checkProviderLaunchAvailable({
        ...launch,
        env: createProviderEnv({ runtimeSettings: this.options.runtimeSettings }),
      })
    ).available;
  }
  async getCatalogCacheKey(options: FetchCatalogOptions): Promise<string> {
    return createHash("sha256")
      .update(
        JSON.stringify({
          modelCatalogVersion: 2,
          settings: this.options.runtimeSettings,
          cwd: options.scope === "workspace" ? options.cwd : homedir(),
          options: options.providerOptions,
          env: createProviderEnv({ runtimeSettings: this.options.runtimeSettings }),
        }),
      )
      .digest("hex");
  }
  async getCatalogBinaryFingerprint(): Promise<string | undefined> {
    const launch = await resolveProviderLaunch({
      commandConfig: this.options.runtimeSettings?.command,
      defaultBinary: "agy",
    });
    const available = await checkProviderLaunchAvailable({
      ...launch,
      env: createProviderEnv({ runtimeSettings: this.options.runtimeSettings }),
    });
    if (!available.resolvedPath) return undefined;
    const info = await stat(available.resolvedPath);
    return info.mtimeMs + ":" + info.size;
  }
  async getDiagnostic(): Promise<{ diagnostic: string }> {
    return {
      diagnostic: [
        "Transport: native AGY Hub RPC (validated CLI: 1.5.20–1.6.4)",
        "Native store: ~/.gemini/antigravity-cli",
        "Paseo automatically reuses ~/.gemini/antigravity-cli/antigravity-oauth-token-unified or antigravity-oauth-token when Hub auth is missing or stale.",
        "Sign in with `agy login` (or `agy login --no-browser` on headless hosts), or run: AGY_ENABLE_HUB=1 agy --hub --hub-port=51524 --app_data_dir=antigravity-cli",
        "Model catalogue errors are reported separately; account eligibility is checked by Antigravity.",
      ].join("\n"),
    };
  }
  async fetchUsage(signal?: AbortSignal) {
    const hub = await this.acquireHub(undefined, signal);
    try {
      const report = await readAntigravityUsage(hub.rpc, signal);
      if (
        report.status === "unavailable" &&
        report.problem.kind === "rejected" &&
        (await ensureHubAuthenticatedFromCli(
          hub.rpc,
          resolveAntigravityHomeDir(this.options.runtimeSettings),
          signal,
        ))
      ) {
        return await readAntigravityUsage(hub.rpc, signal);
      }
      return report;
    } finally {
      await hub.close();
    }
  }
  async fetchCatalog(_options: FetchCatalogOptions, context?: ProviderRefreshContext) {
    const hub = await this.acquireHub(undefined, context?.signal);
    try {
      const catalog = await this.refreshModels(hub, context?.signal);
      return {
        modes: MODES,
        defaultModeId: "full-access",
        models: catalog.models,
      };
    } finally {
      await hub.close();
    }
  }

  async listControls(config: AgentSessionConfig) {
    // Draft edits must not start native conversations or launch a Hub on every click.
    if (this.draftCatalog) return this.draftCatalog.draftControls(config);
    const hub = await this.acquireHub();
    try {
      return (await this.getModels(hub)).draftControls(config);
    } finally {
      await hub.close();
    }
  }

  private async getModels(hub: HubRuntime): Promise<AntigravityModels> {
    return this.catalogs.get(hub.rpc) ?? this.refreshModels(hub);
  }

  private async refreshModels(hub: HubRuntime, signal?: AbortSignal) {
    const native = await readModels(
      hub,
      resolveAntigravityHomeDir(this.options.runtimeSettings),
      signal,
    );
    const flags = await hub.rpc
      .call({
        method: "GetMendelFlags",
        body: {},
        schema: ModelFlags,
        signal,
      })
      .catch((error: unknown) => {
        if (signal?.aborted || this.shutdownSignal.signal.aborted) throw error;
        return undefined;
      });
    const catalog = new AntigravityModels(native, flags ? modelRoles(flags) : undefined);
    this.catalogs.set(hub.rpc, catalog);
    this.draftCatalog = catalog;
    return catalog;
  }

  private async summaries(options: { cwd?: string; signal?: AbortSignal } = {}) {
    const hub = await this.acquireHub(undefined, options.signal);
    try {
      return (
        await hub.rpc.call({
          method: "GetAllCascadeTrajectories",
          body: { excludeSubtrajectories: true },
          schema: SummariesResponse,
          signal: options.signal,
        })
      ).trajectorySummaries;
    } finally {
      await hub.close();
    }
  }
  async listImportableSessionsPage(options: ListImportableSessionsPageOptions) {
    const all = Object.entries(await this.summaries(options)).sort(
      ([aId, a], [bId, b]) =>
        (b.lastModifiedTime ?? "").localeCompare(a.lastModifiedTime ?? "") ||
        aId.localeCompare(bId),
    );
    const offset = options.cursor ? all.findIndex(([id]) => id === options.cursor) + 1 : 0;
    if (options.cursor && offset === 0)
      throw new Error("Antigravity discovery cursor no longer exists");
    const limit = Math.min(500, Math.max(1, options.scanLimit ?? options.limit ?? 100));
    const scanned = all.slice(offset, offset + limit);
    const sessions = scanned.flatMap(([id, summary]) => {
      const uri =
        summary.workspaces?.[0]?.workspaceFolderAbsoluteUri ??
        summary.trajectoryMetadata?.workspaceUris?.[0];
      if (!uri?.startsWith("file:")) return [];
      const cwd = fileURLToPath(uri);
      if (options.cwd && cwd !== options.cwd) return [];
      const title = nativeSessionTitle(summary);
      if (
        options.query &&
        ![id, title ?? "", cwd].join(" ").toLowerCase().includes(options.query.toLowerCase())
      )
        return [];
      return [
        {
          providerHandleId: id,
          cwd,
          title,
          firstPromptPreview: null,
          lastPromptPreview: null,
          lastActivityAt: new Date(summary.lastModifiedTime ?? summary.createdTime ?? 0),
        },
      ];
    });
    return {
      sessions,
      nextCursor: offset + limit < all.length ? scanned.at(-1)![0] : null,
      cwdScoped: Boolean(options.cwd),
    };
  }
  async listImportableSessions(options: ListImportableSessionsOptions = {}) {
    return (await this.listImportableSessionsPage(options)).sessions;
  }
  async importSession(input: ImportProviderSessionInput, context: ImportProviderSessionContext) {
    const config = { ...context.config, provider: this.provider, cwd: input.cwd };
    let session = await this.resumeSession(
      { provider: this.provider, sessionId: input.providerHandleId },
      config,
      context.launchContext,
      { purpose: input.fork ? "history" : "interactive" },
    );
    try {
      if (input.fork) {
        const reader = new AntigravityHistoryReader(session.rpc, session.id, async () => undefined);
        const page = await reader.readBefore();
        const boundary = page.entries.findLast(
          (entry) => entry.item.type === "assistant_message" || entry.item.type === "user_message",
        );
        if (!boundary?.providerMessageId)
          throw new Error("This native session has no completed fork boundary");
        const fork = await this.forkSession(
          session,
          { boundaryMessageId: boundary.providerMessageId, targetConfig: config },
          context.launchContext,
        );
        await session.close();
        session = fork;
      }
      const reader = new AntigravityHistoryReader(session.rpc, session.id, async () => undefined);
      const page = await reader.readBefore();
      return {
        session,
        config: context.storedConfig,
        persistence: session.describePersistence(),
        timeline: page.entries,
      };
    } catch (error) {
      await session.close();
      throw error;
    }
  }
  async readSessionLineage(
    _activityIds?: readonly string[],
    handles?: readonly AgentPersistenceHandle[],
  ) {
    const all = await this.summaries();
    const previous = previousBranches(handles ?? []);
    // Include ancestors even when only the current Paseo handles are requested.
    // The lineage resolver needs the intermediate branches across repeated rewinds.
    return Object.entries(all).map(([id, summary]) => ({
      sessionId: id,
      parentSessionId:
        previous.get(id) ??
        summary.forkParentConversationId ??
        summary.trajectoryMetadata?.parentConversationId,
      createdAt:
        summary.createdTime ?? summary.trajectoryMetadata?.createdAt ?? new Date(0).toISOString(),
    }));
  }
  async shutdown(): Promise<void> {
    this.shutdownSignal.abort(new Error("Antigravity provider is shutting down"));
    if (this.startingHub) await Promise.allSettled([this.startingHub]);
    const results = await Promise.allSettled([...this.sessions].map((session) => session.close()));
    const remaining = this.sharedHub;
    if (remaining && !remaining.closing) {
      remaining.closing = true;
      this.sharedHub = null;
      results.push(...(await Promise.allSettled([remaining.hub.close()])));
    }
    if (this.stoppingHub) results.push(...(await Promise.allSettled([this.stoppingHub])));
    const failures = results
      .filter((result) => result.status === "rejected")
      .map((result) => result.reason);
    if (failures.length)
      throw new AggregateError(failures, "Antigravity runtimes did not all stop");
  }
}

async function raceAbort<T>(
  promise: Promise<T>,
  ...signals: Array<AbortSignal | undefined>
): Promise<T> {
  const active = signals.filter((signal): signal is AbortSignal => Boolean(signal));
  if (!active.length) return await promise;
  const combined = AbortSignal.any(active);
  combined.throwIfAborted();
  let onAbort!: () => void;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(combined.reason);
    combined.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([promise, aborted]);
  } finally {
    combined.removeEventListener("abort", onAbort);
  }
}

async function readModels(hub: Pick<AntigravityHub, "rpc">, homeDir: string, signal?: AbortSignal) {
  let result: z.infer<typeof ModelResponse>;
  try {
    result = await hub.rpc.call({
      method: "GetCascadeModelConfigData",
      body: {},
      schema: ModelResponse,
      signal,
    });
  } catch (error) {
    if (isAuthRpcError(error) && (await ensureHubAuthenticatedFromCli(hub.rpc, homeDir, signal))) {
      result = await hub.rpc.call({
        method: "GetCascadeModelConfigData",
        body: {},
        schema: ModelResponse,
        signal,
      });
    } else {
      throw error;
    }
  }
  if (
    isNotLoggedInMessage(result.errorMessage) &&
    (await ensureHubAuthenticatedFromCli(hub.rpc, homeDir, signal))
  ) {
    result = await hub.rpc.call({
      method: "GetCascadeModelConfigData",
      body: {},
      schema: ModelResponse,
      signal,
    });
  }
  if (result.errorMessage) throw new Error("Antigravity model catalogue: " + result.errorMessage);
  return result;
}

function previousBranches(handles: readonly AgentPersistenceHandle[]): Map<string, string> {
  const result = new Map<string, string>();
  const schema = z.object({
    provider: z.string(),
    sessionId: z.string(),
    nativeHandle: z.string().optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
  });
  const queue = [...handles];
  const seen = new Set<string>();
  for (const handle of queue) {
    if (seen.has(handle.sessionId)) continue;
    seen.add(handle.sessionId);
    if (!handle.metadata?.agyPreviousBranch) continue;
    const previous = schema.parse(handle.metadata.agyPreviousBranch);
    result.set(nativeHandle(handle).sessionId, nativeHandle(previous).sessionId);
    queue.push(previous);
  }
  return result;
}
