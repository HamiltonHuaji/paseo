import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type {
  AgentHistoryReader,
  AgentTimelineItem,
  ToolCallDetail,
} from "../../agent-sdk-types.js";
import type { AntigravityRpc } from "./native-rpc.js";
import {
  NativeState,
  type NativeStep,
  StateResponse,
  isTerminal,
  nativeError,
  foregroundIdle,
} from "./native-schema.js";

export const HISTORY_PAGE_SIZE = 50;
export const EMPTY_METADATA_PAGE_BOUNDS = { startIndex: 0, endIndexExclusive: 0 } as const;
export const STATE_READ_TIMEOUT_MS = 90_000;
export const STATE_STREAM_HANDSHAKE_TIMEOUT_MS = 90_000;
export interface StepBounds {
  startIndex: number;
  endIndexExclusive?: number;
}
const MessageIdentity = z.object({
  conversationId: z.string(),
  trajectoryId: z.string(),
  index: z.number().int().nonnegative(),
  key: z.string().min(1),
});
const Cursor = MessageIdentity;
export type StepIdentity = z.infer<typeof MessageIdentity>;
export type HistoryEntry = Awaited<ReturnType<AgentHistoryReader["readBefore"]>>["entries"][number];

function key(step: NativeStep): string {
  return (
    step.metadata?.modelApiContentId ??
    createHash("sha256")
      .update(JSON.stringify([step.type, step.metadata?.createdAt, step.metadata?.executionId]))
      .digest("hex")
  );
}

export function stepIdentity(
  state: Pick<NativeState, "conversationId" | "trajectoryId">,
  index: number,
  step: NativeStep,
): StepIdentity {
  return {
    conversationId: state.conversationId,
    trajectoryId: state.trajectoryId,
    index,
    key: key(step),
  };
}
export function messageId(
  state: Pick<NativeState, "conversationId" | "trajectoryId">,
  index: number,
  step: NativeStep,
): string {
  return (
    "agy:" + Buffer.from(JSON.stringify(stepIdentity(state, index, step))).toString("base64url")
  );
}
export function parseMessageId(id: string): StepIdentity {
  if (!id.startsWith("agy:"))
    throw new Error("This message has no Antigravity native history identity");
  return MessageIdentity.parse(JSON.parse(Buffer.from(id.slice(4), "base64url").toString("utf8")));
}
export function indexedSteps(state: NativeState): Array<{ index: number; step: NativeStep }> {
  const update = state.mainTrajectoryUpdate?.stepsUpdate;
  if (!update) return [];
  if (update.indices.length !== update.steps.length)
    throw new Error("Antigravity returned inconsistent history indices");
  return update.indices
    .map((index, offset) => ({ index, step: update.steps[offset]! }))
    .sort((a, b) => a.index - b.index);
}

function formatStepBounds(bounds: StepBounds): string {
  return bounds.endIndexExclusive === undefined
    ? `${bounds.startIndex}..end`
    : `${bounds.startIndex}..${bounds.endIndexExclusive}`;
}

export function streamState(
  rpc: AntigravityRpc,
  conversationId: string,
  signal: AbortSignal,
  bounds: StepBounds = { startIndex: -HISTORY_PAGE_SIZE },
  handshakeTimeoutMs: number | null = STATE_STREAM_HANDSHAKE_TIMEOUT_MS,
) {
  // The Hub returns both entire execution logs on every page unless bounded
  // separately. Keep FULL verbosity because AGY applies the metadata page bounds
  // before verbosity truncation, whereas PROD_UI strips metadata.toolCall,
  // argumentsJson, userInput.userConfig and plannerResponse.modifiedResponse.
  return rpc.stream({
    method: "StreamAgentStateUpdates",
    body: {
      conversationId,
      subscriberId: randomUUID(),
      disableRehydration: true,
      initialStepsPageBounds: bounds,
      initialGeneratorMetadatasPageBounds: EMPTY_METADATA_PAGE_BOUNDS,
      initialExecutorMetadatasPageBounds: EMPTY_METADATA_PAGE_BOUNDS,
      trajectoryVerbosity: "CLIENT_TRAJECTORY_VERBOSITY_FULL",
    },
    schema: StateResponse,
    signal,
    timeoutMs: handshakeTimeoutMs,
  });
}

export async function readState(
  rpc: AntigravityRpc,
  conversationId: string,
  bounds: StepBounds = { startIndex: -HISTORY_PAGE_SIZE },
  signal?: AbortSignal,
  timeoutMs = STATE_READ_TIMEOUT_MS,
): Promise<NativeState> {
  const startedAt = Date.now();
  const deadline = new AbortController();
  const timer = setTimeout(() => {
    const elapsedMs = Date.now() - startedAt;
    deadline.abort(
      new DOMException(
        `Timed out after ${elapsedMs}ms (limit ${timeoutMs}ms) waiting for state snapshot (${conversationId}, steps ${formatStepBounds(bounds)})`,
        "TimeoutError",
      ),
    );
  }, timeoutMs);
  timer.unref?.();
  const combined = signal ? AbortSignal.any([deadline.signal, signal]) : deadline.signal;
  // Disable the inner stream handshake timer so this single bounded deadline owns
  // both cold-start handshake and receiving the initial state frame.
  const stream = streamState(rpc, conversationId, combined, bounds, null);
  try {
    const first = await stream.next();
    if (first.done) throw new Error("Antigravity returned no history snapshot");
    if (first.value.update.conversationId !== conversationId)
      throw new Error("Antigravity returned another conversation");
    return first.value.update;
  } finally {
    clearTimeout(timer);
    await stream.return(undefined);
  }
}

export function stepItems(
  state: Pick<NativeState, "conversationId" | "trajectoryId">,
  index: number,
  step: NativeStep,
): AgentTimelineItem[] {
  const id = messageId(state, index, step);
  if (step.userInput)
    return [
      {
        type: "user_message",
        messageId: id,
        text:
          step.userInput.userResponse ??
          step.userInput.items?.map((item) => item.text ?? "").join("\n") ??
          "",
        clientMessageId: step.userInput.clientMessageId,
      },
    ];
  if (step.plannerResponse) {
    const result: AgentTimelineItem[] = [];
    if (step.plannerResponse.thinking)
      result.push({ type: "reasoning", text: step.plannerResponse.thinking });
    const text = step.plannerResponse.modifiedResponse ?? step.plannerResponse.response;
    if (text) result.push({ type: "assistant_message", text, messageId: id });
    return result;
  }
  const error = nativeError(step);
  if (error && !step.metadata?.toolCall) return [{ type: "error", message: error }];
  if (step.metadata?.toolCall || step.runCommand || step.invokeSubagent)
    return [toolItem(id, step)];
  const notice = step.systemMessage?.agentMessage;
  if (notice?.content && !notice.hideFromUser)
    return [{ type: "notification", level: "info", message: notice.content }];
  return [];
}

function toolItem(id: string, step: NativeStep): AgentTimelineItem {
  const error = nativeError(step);
  const name =
    step.metadata?.toolCall?.name ?? step.type.replace("CORTEX_STEP_TYPE_", "").toLowerCase();
  const base = {
    type: "tool_call" as const,
    callId: step.metadata?.toolCall?.id ?? id,
    name,
    detail: toolDetail(step),
  };
  if (error || step.status === "CORTEX_STEP_STATUS_ERROR")
    return { ...base, status: "failed", error: error ?? "Tool failed" };
  if (step.status === "CORTEX_STEP_STATUS_CANCELED")
    return { ...base, status: "canceled", error: null };
  return { ...base, status: isTerminal(step) ? "completed" : "running", error: null };
}

function toolDetail(step: NativeStep): ToolCallDetail {
  if (step.runCommand)
    return {
      type: "shell",
      command: step.runCommand.commandLine ?? "",
      cwd: step.runCommand.cwd,
      output: step.runCommand.combinedOutput?.full,
      exitCode: step.runCommand.exitCode,
    };
  if (step.invokeSubagent)
    return {
      type: "sub_agent",
      subAgentType: step.invokeSubagent.subagents?.[0]?.typeName,
      description: step.invokeSubagent.subagents?.[0]?.role,
      childSessionId: step.invokeSubagent.results?.[0]?.conversationId,
      // COMPAT(subagent-log): added in v0.14.1, remove after 2027-04-30.
      log: "",
    };
  let input: unknown = step.metadata?.toolCall?.argumentsJson ?? null;
  if (typeof input === "string") {
    try {
      input = JSON.parse(input);
    } catch {
      /* Show invalid tool JSON without losing its native payload. */
    }
  }
  const output = Object.fromEntries(
    Object.entries(step).filter(
      ([name]) =>
        !["type", "status", "metadata", "requestedInteraction", "completedInteractions"].includes(
          name,
        ),
    ),
  );
  return { type: "unknown", input, output };
}

export class AntigravityHistoryReader implements AgentHistoryReader {
  private closed = false;
  constructor(
    private readonly rpc: AntigravityRpc,
    private readonly conversationId: string,
    private readonly release: () => Promise<void>,
  ) {}

  async readBefore(
    cursor?: string,
    signal?: AbortSignal,
  ): Promise<{ entries: HistoryEntry[]; nextCursor: string | null }> {
    if (this.closed) throw new Error("History reader is closed");
    const anchor = cursor
      ? Cursor.parse(JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")))
      : undefined;
    if (anchor && anchor.conversationId !== this.conversationId)
      throw new Error("History cursor belongs to another native branch");
    const bounds = anchor
      ? {
          startIndex: Math.max(0, anchor.index - HISTORY_PAGE_SIZE),
          endIndexExclusive: anchor.index + 1,
        }
      : { startIndex: -HISTORY_PAGE_SIZE };
    const state = await readState(this.rpc, this.conversationId, bounds, signal);
    const steps = indexedSteps(state);
    if (anchor) {
      const item = steps.find((candidate) => candidate.index === anchor.index);
      if (state.trajectoryId !== anchor.trajectoryId || !item || key(item.step) !== anchor.key) {
        throw new Error("Native history changed; reopen it before paging");
      }
    }
    const page = steps.filter(({ index }) => !anchor || index < anchor.index);
    const entries = page.flatMap(({ index, step }) => {
      const turn = state.turnsUpdate?.turns.findLast(
        (candidate) => candidate.startStepIndex <= index,
      );
      return stepItems(state, index, step).map(
        (item): HistoryEntry => ({
          item,
          timestamp: step.metadata?.createdAt,
          turnId: turn ? this.conversationId + ":" + turn.index : undefined,
          providerMessageId: messageId(state, index, step),
        }),
      );
    });
    const first = page[0];
    return {
      entries,
      nextCursor:
        first && first.index > 0
          ? Buffer.from(JSON.stringify(stepIdentity(state, first.index, first.step))).toString(
              "base64url",
            )
          : null,
    };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    await this.release();
    this.closed = true;
  }
}

export async function resolveBoundary(
  rpc: AntigravityRpc,
  conversationId: string,
  id: string,
): Promise<{
  state: NativeState;
  index: number;
  step: NativeStep;
  turnStart: number;
  turnEnd: number;
}> {
  const identity = parseMessageId(id);
  const state = await readState(rpc, conversationId, {
    startIndex: identity.index,
    endIndexExclusive: identity.index + 1,
  });
  const item = indexedSteps(state).find(({ index }) => index === identity.index);
  if (!item || key(item.step) !== identity.key)
    throw new Error("Native message identity no longer matches this boundary");
  const origin = item.step.metadata?.sourceTrajectoryStepInfo;
  const matchesBranch =
    identity.conversationId === conversationId && identity.trajectoryId === state.trajectoryId;
  const matchesOrigin =
    identity.conversationId === origin?.cascadeId && identity.trajectoryId === origin?.trajectoryId;
  if (!matchesBranch && !matchesOrigin)
    throw new Error("Fork boundary belongs to a different native branch");
  const turns = state.turnsUpdate?.turns ?? [];
  const turn = turns.findLast((candidate) => candidate.startStepIndex <= identity.index);
  if (!turn) throw new Error("No native turn contains this boundary");
  const next = turns.find((candidate) => candidate.startStepIndex > identity.index);
  const turnEnd = next
    ? next.startStepIndex - 1
    : (state.mainTrajectoryUpdate?.stepsUpdate?.totalLength ?? 0) - 1;
  return { state, ...item, turnStart: turn.startStepIndex, turnEnd };
}

function isBackgroundStep(state: NativeState, step: NativeStep): boolean {
  if (step.status !== "CORTEX_STEP_STATUS_RUNNING") return false;
  const taskId = step.taskDetails?.id;
  const callId = step.metadata?.toolCall?.id;
  // A historical task ID alone cannot prove that this step left the foreground.
  return (
    state.backgroundTasksUpdate?.backgroundTasks.some((task) => {
      if (!task.taskSnapshot?.taskId) return false;
      if (taskId) return task.taskSnapshot.taskId === taskId;
      return Boolean(callId && task.step?.metadata?.toolCall?.id === callId);
    }) ?? false
  );
}

export async function completedBoundary(
  rpc: AntigravityRpc,
  conversationId: string,
  id: string,
): Promise<number> {
  const boundary = await resolveBoundary(rpc, conversationId, id);
  const total = boundary.state.mainTrajectoryUpdate?.stepsUpdate?.totalLength ?? 0;
  if (boundary.turnEnd === total - 1 && !foregroundIdle(boundary.state)) {
    throw new Error("Choose an earlier completed turn while Antigravity is running");
  }
  for (let start = boundary.turnStart; start <= boundary.turnEnd; start += HISTORY_PAGE_SIZE) {
    const end = Math.min(boundary.turnEnd + 1, start + HISTORY_PAGE_SIZE);
    const state = await readState(rpc, conversationId, {
      startIndex: start,
      endIndexExclusive: end,
    });
    const page = indexedSteps(state);
    if (
      page.length !== end - start ||
      page.some(({ step }) => !isTerminal(step) && !isBackgroundStep(state, step))
    ) {
      throw new Error("The selected native turn is not complete");
    }
  }
  return boundary.turnEnd;
}
