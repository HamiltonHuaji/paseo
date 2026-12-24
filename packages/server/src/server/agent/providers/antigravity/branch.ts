import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { indexedSteps, readState } from "./history.js";
import { AntigravityRpcError, type AntigravityRpc } from "./native-rpc.js";
import { StartResponse, type NativeState } from "./native-schema.js";

interface Parent {
  conversationId: string;
  trajectoryId: string;
  stepIndex: number;
}

export type BranchProgressStage = "creating_branch" | "confirming_branch";

export interface BranchLivenessOptions {
  probeIntervalMs?: number;
  probeTimeoutMs?: number;
  maxProbeFailures?: number;
  pollIntervalMs?: number;
  confirmTimeoutMs?: number;
}

interface InFlightBranch {
  promise: Promise<string>;
  stage: BranchProgressStage;
  listeners: Set<(stage: BranchProgressStage) => void>;
}

const DEFAULT_PROBE_INTERVAL_MS = 10_000;
const DEFAULT_PROBE_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_PROBE_FAILURES = 3;
const DEFAULT_POLL_INTERVAL_MS = 500;
const DEFAULT_CONFIRM_TIMEOUT_MS = 10_000;
const StatusResponse = z.object({});

const inFlightBranches = new WeakMap<AntigravityRpc, Map<string, InFlightBranch>>();

function completedCopy(
  state: NativeState,
  stepIndex: number | undefined,
  parents: Parent[],
): boolean {
  const trajectory = state.mainTrajectoryUpdate;
  const length = trajectory?.stepsUpdate?.totalLength;
  if (!state.fullyIdle || !trajectory || length === undefined) return false;
  if (stepIndex === undefined) return length === 0 && !trajectory.parentReferences?.length;
  const reference = trajectory.parentReferences?.at(-1);
  const last = indexedSteps(state).at(-1);
  return (
    reference?.referenceType === "CORTEX_TRAJECTORY_REFERENCE_TYPE_FORK" &&
    parents.some(
      (parent) =>
        reference.conversationId === parent.conversationId &&
        reference.trajectoryId === parent.trajectoryId &&
        reference.stepIndex === parent.stepIndex,
    ) &&
    length === stepIndex + 2 &&
    last?.index === length - 1 &&
    last.step.type === "CORTEX_STEP_TYPE_SYSTEM_MESSAGE" &&
    last.step.status === "CORTEX_STEP_STATUS_DONE"
  );
}

function isAlreadyBeingCreatedError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /already being created/i.test(message);
}

function monitorHubLiveness(
  rpc: AntigravityRpc,
  options: {
    probeIntervalMs: number;
    probeTimeoutMs: number;
    maxProbeFailures: number;
    reason: string;
  },
): { signal: AbortSignal; stop: () => void } {
  const stopMonitor = new AbortController();
  const stalled = new AbortController();

  void (async () => {
    let consecutiveFailures = 0;
    while (!stopMonitor.signal.aborted) {
      try {
        await delay(options.probeIntervalMs, undefined, { signal: stopMonitor.signal });
      } catch {
        return;
      }
      if (stopMonitor.signal.aborted) return;
      try {
        await rpc.call({
          method: "GetStatus",
          body: {},
          schema: StatusResponse,
          timeoutMs: options.probeTimeoutMs,
          signal: stopMonitor.signal,
        });
        consecutiveFailures = 0;
      } catch (probeError) {
        if (stopMonitor.signal.aborted) return;
        // If the Hub itself exited/cancelled, abort immediately rather than retrying probes.
        if (probeError instanceof AntigravityRpcError && probeError.code === "cancelled") {
          stalled.abort(probeError);
          return;
        }
        consecutiveFailures += 1;
        if (consecutiveFailures >= options.maxProbeFailures) {
          stalled.abort(new DOMException(options.reason, "TimeoutError"));
          return;
        }
      }
    }
  })();

  return {
    signal: stalled.signal,
    stop: () => stopMonitor.abort(),
  };
}

export class NativeBranchOutcomeUnknown extends Error {
  readonly code = "native_branch_outcome_unknown";
}

export async function startBranch(
  rpc: AntigravityRpc,
  input: {
    targetId?: string;
    reuseExisting?: boolean;
    parent?: Pick<Parent, "conversationId" | "stepIndex">;
    cwd: string;
    spec: Record<string, unknown>;
    onProgress?: (stage: BranchProgressStage) => void;
    liveness?: BranchLivenessOptions;
  },
): Promise<string> {
  const targetId = input.targetId ?? randomUUID();
  let perHub = inFlightBranches.get(rpc);
  if (!perHub) {
    perHub = new Map();
    inFlightBranches.set(rpc, perHub);
  }

  const existing = perHub.get(targetId);
  if (existing) {
    if (input.onProgress) {
      existing.listeners.add(input.onProgress);
      input.onProgress(existing.stage);
    }
    try {
      return await existing.promise;
    } finally {
      if (input.onProgress) existing.listeners.delete(input.onProgress);
    }
  }

  const listeners = new Set<(stage: BranchProgressStage) => void>();
  if (input.onProgress) listeners.add(input.onProgress);

  const entry: InFlightBranch = {
    promise: Promise.resolve(targetId),
    stage: "creating_branch",
    listeners,
  };
  const emitStage = (stage: BranchProgressStage) => {
    entry.stage = stage;
    for (const listener of entry.listeners) listener(stage);
  };

  const promise = runStartBranch(rpc, targetId, input, emitStage).finally(() => {
    if (perHub.get(targetId) === entry) {
      perHub.delete(targetId);
    }
  });
  entry.promise = promise;
  perHub.set(targetId, entry);

  try {
    return await promise;
  } finally {
    if (input.onProgress) entry.listeners.delete(input.onProgress);
  }
}

interface ResolvedLiveness {
  probeIntervalMs: number;
  probeTimeoutMs: number;
  maxProbeFailures: number;
  pollIntervalMs: number;
  confirmTimeoutMs: number;
}

function resolveLiveness(options?: BranchLivenessOptions): ResolvedLiveness {
  return {
    probeIntervalMs: options?.probeIntervalMs ?? DEFAULT_PROBE_INTERVAL_MS,
    probeTimeoutMs: options?.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS,
    maxProbeFailures: options?.maxProbeFailures ?? DEFAULT_MAX_PROBE_FAILURES,
    pollIntervalMs: options?.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
    confirmTimeoutMs: options?.confirmTimeoutMs ?? DEFAULT_CONFIRM_TIMEOUT_MS,
  };
}

async function resolveBranchParents(
  rpc: AntigravityRpc,
  parent: Pick<Parent, "conversationId" | "stepIndex"> | undefined,
): Promise<Parent[]> {
  if (!parent) return [];
  const source = await readState(rpc, parent.conversationId, {
    startIndex: parent.stepIndex,
    endIndexExclusive: parent.stepIndex + 1,
  });
  const boundary = indexedSteps(source).find((step) => step.index === parent.stepIndex);
  if (!boundary) throw new Error("Antigravity copy boundary is missing");
  const parents: Parent[] = [{ ...parent, trajectoryId: source.trajectoryId }];
  // AGY can flatten a nested fork through the trajectory that originally owned this step.
  const origin = boundary.step.metadata?.sourceTrajectoryStepInfo;
  if (origin?.cascadeId && origin.trajectoryId) {
    parents.push({
      conversationId: origin.cascadeId,
      trajectoryId: origin.trajectoryId,
      stepIndex: origin.stepIndex,
    });
  }
  return parents;
}

async function tryAdoptExistingBranch(
  rpc: AntigravityRpc,
  targetId: string,
  stepIndex: number | undefined,
  parents: Parent[],
  timeoutMs: number,
): Promise<boolean> {
  try {
    const state = await readState(
      rpc,
      targetId,
      { startIndex: -1 },
      AbortSignal.timeout(timeoutMs),
    );
    return completedCopy(state, stepIndex, parents);
  } catch {
    return false;
  }
}

async function confirmSettledBranch(
  rpc: AntigravityRpc,
  targetId: string,
  stepIndex: number | undefined,
  parents: Parent[],
  startError: unknown,
  liveness: ResolvedLiveness,
): Promise<string> {
  // HTTP cancellation does not roll back a native copy. Only observe our reserved ID.
  const deadline = AbortSignal.timeout(liveness.confirmTimeoutMs);
  let observation = "copy is incomplete";
  while (!deadline.aborted) {
    try {
      const state = await readState(rpc, targetId, { startIndex: -1 }, deadline);
      if (completedCopy(state, stepIndex, parents)) return targetId;
      observation = "target does not match the completed copy";
    } catch (readError) {
      observation = readError instanceof Error ? readError.message : String(readError);
    }
    await delay(liveness.pollIntervalMs, undefined, { signal: deadline }).catch(() => undefined);
  }
  throw new NativeBranchOutcomeUnknown(
    `Antigravity could not confirm native branch ${targetId}: ${observation}. StartCascade: ${startError instanceof Error ? startError.message : String(startError)}`,
    { cause: startError },
  );
}

async function runStartBranch(
  rpc: AntigravityRpc,
  targetId: string,
  input: {
    reuseExisting?: boolean;
    parent?: Pick<Parent, "conversationId" | "stepIndex">;
    cwd: string;
    spec: Record<string, unknown>;
    liveness?: BranchLivenessOptions;
  },
  emitStage: (stage: BranchProgressStage) => void,
): Promise<string> {
  const liveness = resolveLiveness(input.liveness);
  const parent = input.parent;
  const parents = await resolveBranchParents(rpc, parent);

  // When retrying a previously reserved target ID, adopt an already-completed native branch
  // before issuing StartCascade again.
  if (input.reuseExisting) {
    emitStage("confirming_branch");
    if (
      await tryAdoptExistingBranch(
        rpc,
        targetId,
        parent?.stepIndex,
        parents,
        liveness.probeTimeoutMs,
      )
    ) {
      return targetId;
    }
  }

  emitStage("creating_branch");
  const startMonitor = monitorHubLiveness(rpc, {
    ...liveness,
    reason: "Antigravity Hub stopped responding while creating native branch",
  });
  try {
    let result: z.infer<typeof StartResponse>;
    try {
      // Do not cancel a live local Hub on a fixed 30s wall-clock timer: copying a long
      // conversation on slow storage can legitimately take minutes, and HTTP cancellation
      // leaves AGY holding its in-flight creation lock while aborting transcript pruning.
      result = await rpc.call({
        method: "StartCascade",
        schema: StartResponse,
        timeoutMs: null,
        signal: startMonitor.signal,
        body: {
          cascadeId: targetId,
          source: "CORTEX_TRAJECTORY_SOURCE_CLI",
          trajectoryType: "CORTEX_TRAJECTORY_TYPE_CASCADE",
          workspaceUris: [pathToFileURL(input.cwd).href],
          customAgentSpec: input.spec,
          ...(parent && {
            baseTrajectoryIdentifier: {
              forkFrom: {
                cascadeId: parent.conversationId,
                stepIndex: parent.stepIndex,
                referenceType: "CORTEX_TRAJECTORY_REFERENCE_TYPE_FORK",
              },
            },
          }),
        },
      });
    } finally {
      startMonitor.stop();
    }
    if (result.cascadeId === targetId) return targetId;
    throw new Error(`StartCascade returned an unexpected conversation ID: ${result.cascadeId}`);
  } catch (error) {
    if (
      error instanceof AntigravityRpcError &&
      ["invalid_argument", "permission_denied", "unauthenticated", "not_found"].includes(error.code)
    )
      throw error;

    emitStage("confirming_branch");

    if (isAlreadyBeingCreatedError(error)) {
      return await waitForInProgressBranch(
        rpc,
        targetId,
        parent?.stepIndex,
        parents,
        error,
        liveness,
      );
    }
    return await confirmSettledBranch(rpc, targetId, parent?.stepIndex, parents, error, liveness);
  }
}

async function waitForInProgressBranch(
  rpc: AntigravityRpc,
  targetId: string,
  stepIndex: number | undefined,
  parents: Parent[],
  startError: unknown,
  options: {
    probeIntervalMs: number;
    probeTimeoutMs: number;
    maxProbeFailures: number;
    pollIntervalMs: number;
  },
): Promise<string> {
  const monitor = monitorHubLiveness(rpc, {
    probeIntervalMs: options.probeIntervalMs,
    probeTimeoutMs: options.probeTimeoutMs,
    maxProbeFailures: options.maxProbeFailures,
    reason: "Antigravity Hub stopped responding while waiting for in-progress native branch",
  });
  let observation = "native branch creation is still in progress";
  try {
    while (!monitor.signal.aborted) {
      try {
        const attemptSignal = AbortSignal.any([
          monitor.signal,
          AbortSignal.timeout(options.probeTimeoutMs),
        ]);
        const state = await readState(rpc, targetId, { startIndex: -1 }, attemptSignal);
        if (completedCopy(state, stepIndex, parents)) return targetId;
        if (state.fullyIdle) {
          observation = "target does not match the completed copy";
          break;
        }
        observation = "native branch is not idle yet";
      } catch (readError) {
        if (readError instanceof AntigravityRpcError && readError.code === "cancelled") {
          observation = readError.message;
          break;
        }
        observation = readError instanceof Error ? readError.message : String(readError);
      }
      await delay(options.pollIntervalMs, undefined, { signal: monitor.signal }).catch(
        () => undefined,
      );
    }
  } finally {
    monitor.stop();
  }
  throw new NativeBranchOutcomeUnknown(
    `Antigravity could not confirm native branch ${targetId}: ${observation}. StartCascade: ${startError instanceof Error ? startError.message : String(startError)}`,
    { cause: startError },
  );
}
