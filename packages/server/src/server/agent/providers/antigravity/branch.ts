import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { indexedSteps, readState } from "./history.js";
import { AntigravityRpcError, type AntigravityRpc } from "./native-rpc.js";
import { StartResponse, type NativeState } from "./native-schema.js";

interface Parent {
  conversationId: string;
  trajectoryId: string;
  stepIndex: number;
}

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

export class NativeBranchOutcomeUnknown extends Error {
  readonly code = "native_branch_outcome_unknown";
}

export async function startBranch(
  rpc: AntigravityRpc,
  input: {
    targetId?: string;
    parent?: Pick<Parent, "conversationId" | "stepIndex">;
    cwd: string;
    spec: Record<string, unknown>;
  },
): Promise<string> {
  const targetId = input.targetId ?? randomUUID();
  const parent = input.parent;
  const parents: Parent[] = [];
  if (parent) {
    const source = await readState(rpc, parent.conversationId, {
      startIndex: parent.stepIndex,
      endIndexExclusive: parent.stepIndex + 1,
    });
    const boundary = indexedSteps(source).find((step) => step.index === parent.stepIndex);
    if (!boundary) throw new Error("Antigravity copy boundary is missing");
    parents.push({ ...parent, trajectoryId: source.trajectoryId });
    // AGY can flatten a nested fork through the trajectory that originally owned this step.
    const origin = boundary.step.metadata?.sourceTrajectoryStepInfo;
    if (origin?.cascadeId && origin.trajectoryId)
      parents.push({
        conversationId: origin.cascadeId,
        trajectoryId: origin.trajectoryId,
        stepIndex: origin.stepIndex,
      });
  }
  try {
    const result = await rpc.call({
      method: "StartCascade",
      schema: StartResponse,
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
    if (result.cascadeId === targetId) return targetId;
    throw new Error(`StartCascade returned an unexpected conversation ID: ${result.cascadeId}`);
  } catch (error) {
    if (
      error instanceof AntigravityRpcError &&
      ["invalid_argument", "permission_denied", "unauthenticated", "not_found"].includes(error.code)
    )
      throw error;
    // HTTP cancellation does not roll back a native copy. Only observe our reserved ID.
    const deadline = AbortSignal.timeout(10_000);
    let observation = "copy is incomplete";
    while (!deadline.aborted) {
      try {
        const state = await readState(rpc, targetId, { startIndex: -1 }, deadline);
        if (completedCopy(state, parent?.stepIndex, parents)) return targetId;
        observation = "target does not match the completed copy";
      } catch (readError) {
        observation = readError instanceof Error ? readError.message : String(readError);
      }
      await delay(500, undefined, { signal: deadline }).catch(() => undefined);
    }
    throw new NativeBranchOutcomeUnknown(
      `Antigravity could not confirm native branch ${targetId}: ${observation}. StartCascade: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}
