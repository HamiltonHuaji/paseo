import type { ProviderOptions } from "@getpaseo/protocol/agent-types";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { watchNativeTitle } from "./session-titles.js";
import { startBranch } from "./branch.js";
import { z } from "zod";
import type {
  AgentLaunchContext,
  AgentPermissionResponse,
  AgentPersistenceHandle,
  AgentPromptInput,
  AgentRunOptions,
  AgentRunResult,
  AgentSession,
  AgentSessionConfig,
  AgentSlashCommand,
  AgentStreamEvent,
  AgentTimelineItem,
  SteerActiveTurnOptions,
  SteerResult,
} from "../../agent-sdk-types.js";
import type { AgentBackgroundWorkInput } from "../../background-work/index.js";
import {
  CAPABILITIES,
  MODES,
  cascadeConfig,
  object,
  ownedServers,
  promptPayload,
  sessionSpec,
  validateMode,
  nativePermissionGrants,
  paseoPermissionGrants,
} from "./configuration.js";
import {
  HISTORY_PAGE_SIZE,
  indexedSteps,
  messageId,
  readState,
  resolveBoundary,
  stepItems,
  streamState,
} from "./history.js";
import type { AntigravityHub } from "./hub.js";
import {
  EmptyResponse,
  type NativeState,
  type NativeStep,
  isTerminal,
  nativeError,
  foregroundIdle,
} from "./native-schema.js";
import { interactionResponse, pendingInteraction, type PendingInteraction } from "./permissions.js";
import {
  AntigravitySelectionError,
  type AntigravityModels,
  type ModelSelection,
} from "./models.js";
import { AntigravityRpcError } from "./native-rpc.js";

const writers = new Map<string, AntigravitySession>();
interface ActiveTurn {
  id: string;
  inputIds: Set<string>;
  accepted: boolean;
  initialLength: number;
  canceling: boolean;
  observedRunning: boolean;
  timeline: AgentTimelineItem[];
  completion: Promise<AgentRunResult>;
  complete: (result: AgentRunResult) => void;
  fail: (error: Error) => void;
}
export interface SessionOptions {
  config: AgentSessionConfig;
  launchContext?: AgentLaunchContext;
  handle: AgentPersistenceHandle;
  hub: Pick<AntigravityHub, "rpc" | "close">;
  getModels: () => Promise<AntigravityModels>;
  historyOnly?: boolean;
  onClosed?: () => void;
}

/** Each session subscribes to one conversation on the shared native Hub. */
export class AntigravitySession implements AgentSession {
  static historyTransport(id: string) {
    const owner = writers.get(id);
    if (!owner || owner.closed || owner.closing || owner.transitioning) return undefined;
    return owner.hub.rpc;
  }
  readonly provider = "antigravity";
  readonly capabilities = CAPABILITIES;
  readonly persistenceUpdatedOnResume = true;
  readonly supportsHistoryProviderSubagents = false;
  private handle: AgentPersistenceHandle;
  private hub: Pick<AntigravityHub, "rpc" | "close">;
  private readonly config: AgentSessionConfig;
  private selection?: ModelSelection;
  openOptionsPatch?: ProviderOptions;
  get controls() {
    return this.selection?.controls;
  }
  private state!: NativeState;
  private baseSpec: Record<string, unknown> = {};
  private baseConfig: Record<string, unknown> = {};
  private previousServerNames: string[] = [];
  private previousGrants: string[] = [];
  private active: ActiveTurn | null = null;
  private sending = false;
  private deliverySettled: Promise<void> = Promise.resolve();
  private uncertainInput: string | null = null;
  private confirmUncertainInput: (() => void) | null = null;
  private closing = false;
  private closed = false;
  private transitioning = false;
  private stopPromise: Promise<void> | null = null;
  private observerAbort = new AbortController();
  private observerTasks: Promise<void>[] = [];
  private observerError: Error | null = null;
  private readonly callbacks = new Set<(event: AgentStreamEvent) => void>();
  private readonly steps = new Map<number, NativeStep>();
  private readonly permissions = new Map<string, PendingInteraction>();
  private readonly children = new Set<string>();
  private readonly background = new Map<number, AgentBackgroundWorkInput>();
  private readonly backgroundToolCallIds = new Map<number, string>();
  private pendingWakeups = 0;
  private reconcilingPending = false;
  private reconcilingStepsToken: symbol | null = null;
  private readonly pendingReconcileIndices = new Set<number>();

  constructor(private readonly options: SessionOptions) {
    this.handle = structuredClone(options.handle);
    this.hub = options.hub;
    this.config = { modeId: "full-access", ...options.config };
  }
  get id(): string {
    return this.handle.sessionId;
  }

  private titleListener?: (title: string) => void;
  private stopTitleFeed?: () => void;

  watchSessionTitle(listener: (title: string) => void): () => void {
    this.titleListener = listener;
    this.bindTitleFeed();
    return () => {
      this.titleListener = undefined;
      this.stopTitleFeed?.();
      this.stopTitleFeed = undefined;
    };
  }

  private bindTitleFeed(): void {
    this.stopTitleFeed?.();
    if (this.titleListener)
      this.stopTitleFeed = watchNativeTitle(this.rpc, this.id, this.titleListener);
  }

  async listCommands(): Promise<AgentSlashCommand[]> {
    return [];
  }

  async initialize(): Promise<void> {
    if (!this.options.historyOnly) this.claimWriter();
    const state = await readState(this.hub.rpc, this.id);
    if (!this.options.historyOnly && state.openElsewhere)
      throw new Error("This Antigravity conversation is open in another client");
    this.state = state;
    await this.loadConfiguration(state);
    this.bindTitleFeed();
    if (!this.options.historyOnly) {
      const catalog = await this.options.getModels();
      try {
        this.selection = catalog.select(this.config);
      } catch (error) {
        // A retired selection must still open for correction. Input revalidates it.
        if (!(error instanceof AntigravitySelectionError)) throw error;
      }
      if (this.selection?.executor && this.config.providerOptions?.orchestrator !== true) {
        this.openOptionsPatch = { orchestrator: true };
      }
      this.startObserver();
    }
  }

  private async loadConfiguration(state: NativeState): Promise<void> {
    this.baseSpec = object(state.mainTrajectoryUpdate?.metadata?.staticConfig);
    this.previousServerNames = z.array(z.string()).parse(this.handle.metadata?.agyMcpServers ?? []);
    this.previousGrants = z
      .array(z.string())
      .parse(this.handle.metadata?.agyPermissionGrants ?? []);
    for (const { index, step } of indexedSteps(state)) {
      this.steps.set(index, step);
      this.loadInputConfiguration(step.userInput);
    }
    const lastTurn = state.turnsUpdate?.turns.at(-1);
    if (lastTurn && !this.steps.get(lastTurn.startStepIndex)?.userInput) {
      const page = await readState(this.hub.rpc, this.id, {
        startIndex: lastTurn.startStepIndex,
        endIndexExclusive: lastTurn.startStepIndex + 1,
      });
      const input = indexedSteps(page)[0]?.step.userInput;
      this.loadInputConfiguration(input);
    }
  }

  private loadInputConfiguration(input: NativeStep["userInput"]): void {
    if (input?.userConfig) this.baseConfig = input.userConfig;
    if (input?.userAgentSpec) this.baseSpec = input.userAgentSpec;
  }

  private claimWriter(): void {
    const owner = writers.get(this.id);
    if (owner && owner !== this)
      throw new Error("Antigravity native conversation already has a Paseo writer");
    writers.set(this.id, this);
  }
  private releaseWriter(id = this.id): void {
    if (writers.get(id) === this) writers.delete(id);
  }
  private requireInteractive(): void {
    if (this.options.historyOnly)
      throw new Error("Read-only history cannot execute an Antigravity conversation");
    if (this.closed || this.closing) throw new Error("Antigravity runtime is closed");
    if (this.transitioning)
      throw new Error("Antigravity branch switch has not released its runtime");
    if (this.observerError) throw this.observerError;
    if (this.stopPromise) throw new Error("Wait for Antigravity to finish stopping");
    if (this.uncertainInput)
      throw new Error("Antigravity input delivery is still unresolved: " + this.uncertainInput);
  }
  subscribe(callback: (event: AgentStreamEvent) => void): () => void {
    this.callbacks.add(callback);
    return () => {
      this.callbacks.delete(callback);
    };
  }
  private emit(event: AgentStreamEvent): void {
    if (event.type === "timeline") this.active?.timeline.push(event.item);
    for (const callback of this.callbacks) callback(event);
  }

  async startTurn(
    prompt: AgentPromptInput,
    options: AgentRunOptions = {},
  ): Promise<{ turnId: string }> {
    this.requireInteractive();
    if (this.active || this.sending) throw new Error("Antigravity already has an active turn");
    const model = await this.inputModel();
    this.requireInteractive();
    if (this.active || this.sending) throw new Error("Antigravity turn started concurrently");
    const turn = this.newTurn();
    this.active = turn;
    this.emit({ type: "turn_started", provider: this.provider, turnId: turn.id });
    try {
      const receipt = await this.deliver(prompt, options, model);
      if (receipt.replayed) turn.observedRunning = true;
      turn.accepted = true;
      this.finishIfIdle();
      return { turnId: turn.id };
    } catch (error) {
      if (!this.uncertainInput)
        this.failTurn(error instanceof Error ? error : new Error(String(error)));
      throw error;
    }
  }
  async run(prompt: AgentPromptInput, options: AgentRunOptions = {}): Promise<AgentRunResult> {
    let completion: Promise<AgentRunResult> | undefined;
    const unsubscribe = this.subscribe((event) => {
      if (event.type === "turn_started") completion = this.active?.completion;
    });
    try {
      await this.startTurn(prompt, options);
      if (!completion) throw new Error("Antigravity did not allocate a turn");
      return await completion;
    } finally {
      unsubscribe();
    }
  }
  private newTurn(): ActiveTurn {
    let complete!: ActiveTurn["complete"];
    let fail!: ActiveTurn["fail"];
    const completion = new Promise<AgentRunResult>((resolve, reject) => {
      complete = resolve;
      fail = reject;
    });
    // startTurn callers observe events; run callers also await the same result.
    void completion.catch(() => undefined);
    return {
      id: randomUUID(),
      inputIds: new Set(),
      accepted: false,
      canceling: false,
      observedRunning: false,
      initialLength: this.state.mainTrajectoryUpdate?.stepsUpdate?.totalLength ?? 0,
      timeline: [],
      completion,
      complete,
      fail,
    };
  }
  async steerActiveTurn(
    prompt: AgentPromptInput,
    options: SteerActiveTurnOptions,
  ): Promise<SteerResult> {
    this.requireInteractive();
    if (!this.active || this.active.id !== options.expectedTurnId || this.sending)
      return { status: "unavailable" };
    const model = await this.inputModel();
    if (!this.active || this.active.id !== options.expectedTurnId) return { status: "unavailable" };
    const pending = options.clearPendingPermissions ? [...this.permissions.values()] : [];
    const receipt = await this.deliver(prompt, options, model);
    // Reconcile only the questions this steer superseded, after accepting the input.
    for (const entry of receipt.replayed ? [] : pending) {
      if (!this.permissions.has(entry.request.id)) continue;
      try {
        await this.clearSupersededPermission(entry);
      } catch (error) {
        // Input has already been accepted. Reporting a failed send here would
        // invite a duplicate retry; retain the question for explicit resolution.
        this.emit({
          type: "timeline",
          provider: this.provider,
          item: {
            type: "notification",
            level: "warning",
            message:
              "Input accepted, but the pending question still needs attention: " + String(error),
          },
        });
      }
    }
    this.finishIfIdle();
    return {
      status: "accepted",
      ...(receipt.providerMessageId ? { providerMessageId: receipt.providerMessageId } : {}),
    };
  }

  private async deliver(
    prompt: AgentPromptInput,
    options: AgentRunOptions,
    model: ModelSelection,
  ): Promise<{ providerMessageId?: string; replayed: boolean }> {
    if (options.outputSchema)
      throw new Error("Antigravity native RPC does not support structured output");
    if (this.sending) throw new Error("Another Antigravity input is being submitted");
    this.sending = true;
    let settle!: () => void;
    this.deliverySettled = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const clientMessageId = options.clientMessageId ?? randomUUID();
    let attempted = false;
    let recordAcceptedConfig = () => {};
    try {
      const existing = await this.findInput(clientMessageId);
      if (existing) return { providerMessageId: existing, replayed: true };
      const spec = sessionSpec(
        this.baseSpec,
        this.config,
        this.options.launchContext,
        this.previousServerNames,
        model,
      );
      const builtin = object(spec.builtinAgent);
      const baseConfig = { ...this.baseConfig, ...object(builtin.cascadeConfig) };
      const inheritedGrants = new Set(
        nativePermissionGrants(baseConfig).filter((grant) => !this.previousGrants.includes(grant)),
      );
      const appliedGrants = paseoPermissionGrants(this.config).filter(
        (grant) => !inheritedGrants.has(grant),
      );
      const nativeConfig = cascadeConfig(
        baseConfig,
        this.config,
        model.native,
        this.previousGrants,
      );
      recordAcceptedConfig = () => {
        this.previousServerNames = ownedServers(this.config, this.options.launchContext);
        this.previousGrants = appliedGrants;
      };
      this.active?.inputIds.add(clientMessageId);
      const payload = promptPayload(prompt);
      attempted = true;
      await this.hub.rpc.call({
        method: "SendUserCascadeMessage",
        schema: EmptyResponse,
        body: {
          cascadeId: this.id,
          ...payload,
          clientMessageId,
          deliveryStrategy: "MESSAGE_DELIVERY_STRATEGY_NEXT_INVOCATION",
          customAgentSpec: {
            builtinAgent: {
              ...builtin,
              cascadeConfig: nativeConfig,
            },
          },
          cascadeConfig: nativeConfig,
        },
      });
      recordAcceptedConfig();
      return {
        providerMessageId: await this.findInput(clientMessageId).catch(() => undefined),
        replayed: false,
      };
    } catch (error) {
      if (!attempted) throw error;
      // A transport timeout is not a rejection. The native echo is authoritative.
      const received = await this.findInput(clientMessageId).catch(() => undefined);
      if (received) {
        recordAcceptedConfig();
        return { providerMessageId: received, replayed: false };
      }
      if (error instanceof AntigravityRpcError && [400, 401, 403, 404].includes(error.status ?? 0))
        throw error;
      this.uncertainInput = clientMessageId;
      this.confirmUncertainInput = recordAcceptedConfig;
      this.emit({
        type: "timeline",
        provider: this.provider,
        item: {
          type: "notification",
          level: "warning",
          message:
            "Antigravity input receipt is uncertain. Waiting for native history confirmation; the input will not be resent.",
        },
      });
      throw error;
    } finally {
      this.sending = false;
      settle();
    }
  }

  private async findInput(clientMessageId: string): Promise<string | undefined> {
    for (const [index, step] of this.steps) {
      if (step.userInput?.clientMessageId === clientMessageId)
        return messageId(this.state, index, step);
    }
    const snapshot = await readState(this.hub.rpc, this.id);
    const found = indexedSteps(snapshot).find(
      ({ step }) => step.userInput?.clientMessageId === clientMessageId,
    );
    return found ? messageId(snapshot, found.index, found.step) : undefined;
  }

  private startObserver(): void {
    this.observerAbort = new AbortController();
    this.observerError = null;
    this.observerTasks = [
      this.observe(this.id, this.steps, false).catch((error: unknown) =>
        this.observerFailed(error),
      ),
    ];
  }
  private observerFailed(error: unknown): void {
    if (this.observerAbort.signal.aborted || this.closing) return;
    this.observerError = error instanceof Error ? error : new Error(String(error));
    this.failTurn(this.observerError);
    this.emit({
      type: "timeline",
      provider: this.provider,
      item: { type: "notification", level: "error", message: this.observerError.message },
    });
  }
  private async observe(
    conversationId: string,
    cache: Map<number, NativeStep>,
    child: boolean,
  ): Promise<void> {
    const stream = streamState(this.hub.rpc, conversationId, this.observerAbort.signal);
    for await (const { update } of stream) {
      if (update.conversationId !== conversationId)
        throw new Error("Native subscription changed conversation");
      const completedBackground = child ? null : this.updateState(update);
      for (const { index, step } of indexedSteps(update)) {
        this.observeStep(update, index, step, cache.get(index), child);
        cache.set(index, step);
      }
      if (child)
        this.emit({
          type: "provider_subagent",
          provider: this.provider,
          event: {
            type: "upsert",
            id: conversationId,
            status: update.fullyIdle ? "completed" : "running",
          },
        });
      else {
        if (completedBackground) this.reconcileCompletedBackground(completedBackground);
        this.finishIfIdle();
      }
    }
    if (!this.observerAbort.signal.aborted) throw new Error("Antigravity state subscription ended");
  }
  private updateState(update: NativeState): RemovedBackgroundWork | null {
    if (
      update.executableStatus === "CASCADE_RUN_STATUS_RUNNING" ||
      update.executorLoopStatus === "CASCADE_RUN_STATUS_RUNNING"
    ) {
      if (!this.active && !this.closing && !this.transitioning) {
        this.active = this.newTurn();
        this.active.accepted = true;
        this.emit({ type: "turn_started", provider: this.provider, turnId: this.active.id });
      }
      if (this.active) this.active.observedRunning = true;
    }
    this.state = {
      ...this.state,
      ...update,
      // A false proto bool may be omitted in JSON. Never retain a previous true.
      fullyIdle: update.fullyIdle === true,
      mainTrajectoryUpdate: { ...this.state.mainTrajectoryUpdate, ...update.mainTrajectoryUpdate },
    };
    if (update.pendingAgentMessagesUpdate)
      this.pendingWakeups = update.pendingAgentMessagesUpdate.totalLength;
    else if (update.fullyIdle === true) this.pendingWakeups = 0;
    return this.updateBackground(update);
  }

  private updateBackground(update: NativeState): RemovedBackgroundWork | null {
    const tasks = update.backgroundTasksUpdate;
    if (!tasks) {
      // A native fully-idle snapshot can omit empty collections. Do not keep
      // an older pending task/message count alive after that authoritative idle.
      if (update.fullyIdle === true && this.background.size) {
        const removed = {
          taskIds: new Set([...this.background.values()].map((item) => item.id)),
          toolCallIds: new Set(this.backgroundToolCallIds.values()),
        };
        this.background.clear();
        this.backgroundToolCallIds.clear();
        this.emit({ type: "background_work", provider: this.provider, items: [] });
        return removed;
      }
      return null;
    }
    const previousTaskIds = new Set([...this.background.values()].map((item) => item.id));
    const previousToolCallIds = new Set(this.backgroundToolCallIds.values());
    for (const index of this.background.keys()) {
      if (index >= tasks.totalLength) {
        this.background.delete(index);
        this.backgroundToolCallIds.delete(index);
      }
    }
    for (let offset = 0; offset < tasks.indices.length; offset++) {
      const entry = tasks.backgroundTasks[offset];
      const task = entry?.taskSnapshot;
      if (!task?.taskId) continue;
      const slot = tasks.indices[offset]!;
      this.background.set(slot, {
        id: task.taskId,
        kind: task.toolName ?? "task",
        description: task.description ?? task.toolSummary ?? null,
      });
      const toolCallId = entry?.step?.metadata?.toolCall?.id;
      if (toolCallId) this.backgroundToolCallIds.set(slot, toolCallId);
      else this.backgroundToolCallIds.delete(slot);
    }
    this.emit({
      type: "background_work",
      provider: this.provider,
      items: [...this.background.values()],
    });
    const activeTaskIds = new Set([...this.background.values()].map((item) => item.id));
    const activeToolCallIds = new Set(this.backgroundToolCallIds.values());
    const removedTaskIds = new Set([...previousTaskIds].filter((id) => !activeTaskIds.has(id)));
    const removedToolCallIds = new Set(
      [...previousToolCallIds].filter((id) => !activeToolCallIds.has(id)),
    );
    return removedTaskIds.size || removedToolCallIds.size
      ? { taskIds: removedTaskIds, toolCallIds: removedToolCallIds }
      : null;
  }
  private isActiveBackgroundStep(step: NativeStep): boolean {
    const taskId = step.taskDetails?.id;
    if (taskId) {
      for (const item of this.background.values()) {
        if (item.id === taskId) return true;
      }
    }
    const toolCallId = step.metadata?.toolCall?.id;
    if (toolCallId) {
      for (const activeToolCallId of this.backgroundToolCallIds.values()) {
        if (activeToolCallId === toolCallId) return true;
      }
    }
    return false;
  }
  private reconcileCompletedBackground(removed: RemovedBackgroundWork): void {
    const staleIndices: number[] = [];
    for (const [index, step] of this.steps) {
      if (isTerminal(step)) continue;
      const matchesTask =
        step.taskDetails?.id !== undefined && removed.taskIds.has(step.taskDetails.id);
      const matchesCall =
        step.metadata?.toolCall?.id !== undefined &&
        removed.toolCallIds.has(step.metadata.toolCall.id);
      if (matchesTask || matchesCall) staleIndices.push(index);
    }
    if (staleIndices.length) this.reconcileNonTerminalSteps(staleIndices);
  }
  private observeStep(
    state: NativeState,
    index: number,
    step: NativeStep,
    previous: NativeStep | undefined,
    child: boolean,
  ): void {
    if (step.userInput?.clientMessageId === this.uncertainInput) {
      this.confirmUncertainInput?.();
      this.confirmUncertainInput = null;
      this.uncertainInput = null;
      if (this.active) this.active.accepted = true;
    }
    const interaction = pendingInteraction(state.conversationId, state.trajectoryId, index, step);
    for (const [id, pending] of this.permissions) {
      if (
        pending.conversationId !== state.conversationId ||
        pending.index !== index ||
        id === interaction?.request.id
      )
        continue;
      this.permissions.delete(id);
      this.emit({
        type: "permission_resolved",
        provider: this.provider,
        requestId: id,
        resolution: { behavior: "deny", message: "Resolved by Antigravity" },
      });
    }
    if (interaction && !this.permissions.has(interaction.request.id)) {
      this.permissions.set(interaction.request.id, interaction);
      this.emit({
        type: "permission_requested",
        provider: this.provider,
        request: interaction.request,
        turnId: this.active?.id,
      });
    }
    this.discoverChildren(state.conversationId, step);
    const before = previous ? stepItems(state, index, previous) : [];
    for (const item of incrementalItems(stepItems(state, index, step), before)) {
      if (child)
        this.emit({
          type: "provider_subagent",
          provider: this.provider,
          event: {
            type: "timeline",
            id: state.conversationId,
            item,
            timestamp: step.metadata?.createdAt,
          },
        });
      else
        this.emit({
          type: "timeline",
          provider: this.provider,
          item,
          turnId: this.active?.id,
          timestamp: step.metadata?.createdAt,
        });
    }
  }
  private discoverChildren(parentId: string, step: NativeStep): void {
    for (const result of step.invokeSubagent?.results ?? []) {
      const id = result.conversationId;
      if (!id || this.children.has(id)) continue;
      this.children.add(id);
      this.emit({
        type: "provider_subagent",
        provider: this.provider,
        event: {
          type: "upsert",
          id,
          parentSubagentId: parentId === this.id ? null : parentId,
          title: step.invokeSubagent?.subagents?.[0]?.role,
          cwd: this.config.cwd,
        },
      });
      this.observerTasks.push(
        this.observe(id, new Map(), true).catch((error: unknown) => this.observerFailed(error)),
      );
    }
  }
  private finishIfIdle(): void {
    const turn = this.active;
    if (!turn?.accepted || this.sending || this.uncertainInput || !foregroundIdle(this.state))
      return;
    if (this.pendingWakeups) {
      // Sparse non-fully-idle updates (e.g. while background work is still active)
      // can omit an emptied pending-message queue. Reconcile against a fresh snapshot.
      this.reconcilePendingWakeups();
      return;
    }
    const added = [...this.steps]
      .filter(([index]) => index >= turn.initialLength)
      .sort(([left], [right]) => left - right);
    const received = added.filter(
      ([, step]) =>
        step.userInput?.clientMessageId && turn.inputIds.has(step.userInput.clientMessageId),
    );
    if (
      received.length < turn.inputIds.size ||
      (!turn.observedRunning && !added.some(([, step]) => !step.userInput))
    )
      return;
    const blocking = added.filter(
      ([, step]) => !isTerminal(step) && !this.isActiveBackgroundStep(step),
    );
    if (blocking.length > 0) {
      // StreamAgentStateUpdates only tracks a sliding tail window of HISTORY_PAGE_SIZE steps.
      // Steps that finish after sliding behind that window never receive a live terminal update.
      this.reconcileNonTerminalSteps(blocking.map(([index]) => index));
      return;
    }
    // A failed tool can be followed by a successful recovery in the same turn.
    const last = added.at(-1)?.[1];
    const error = last && nativeError(last);
    if (error && !turn.canceling) {
      this.failTurn(new Error(error));
      return;
    }
    this.active = null;
    this.emit(
      turn.canceling
        ? {
            type: "turn_canceled",
            provider: this.provider,
            turnId: turn.id,
            reason: "Stopped by user",
          }
        : { type: "turn_completed", provider: this.provider, turnId: turn.id },
    );
    turn.complete({
      sessionId: this.id,
      finalText: turn.timeline
        .filter((item) => item.type === "assistant_message")
        .map((item) => item.text)
        .join(""),
      timeline: turn.timeline,
      canceled: turn.canceling,
    });
  }
  private reconcilePendingWakeups(): void {
    if (this.reconcilingPending || this.closing || this.closed || this.transitioning) return;
    this.reconcilingPending = true;
    const conversationId = this.id;
    void (async () => {
      try {
        const snapshot = await readState(
          this.hub.rpc,
          conversationId,
          { startIndex: -1 },
          this.observerAbort.signal,
        );
        if (this.closing || this.closed || this.transitioning || this.id !== conversationId) return;
        this.pendingWakeups = snapshot.pendingAgentMessagesUpdate?.totalLength ?? 0;
        if (this.pendingWakeups === 0) this.finishIfIdle();
      } catch {
        return;
      } finally {
        this.reconcilingPending = false;
      }
    })();
  }
  private reconcileNonTerminalSteps(indices: number[]): void {
    if (this.closing || this.closed || this.transitioning || indices.length === 0) return;
    for (const index of indices) this.pendingReconcileIndices.add(index);
    if (this.reconcilingStepsToken) return;
    const token = Symbol("reconcile-steps");
    this.reconcilingStepsToken = token;
    const conversationId = this.id;
    void (async () => {
      let madeProgress = false;
      try {
        let retryAttempt = 0;
        while (this.pendingReconcileIndices.size > 0) {
          if (!this.canContinueReconcile(conversationId)) return;
          const batch = this.drainNonTerminalBatch();
          if (batch.length === 0) break;
          const outcome = await this.reconcileStepBatch(conversationId, batch);
          if (outcome.aborted) return;
          if (outcome.updated) {
            madeProgress = true;
            retryAttempt = 0;
          }
          if (!this.shouldRetryReconcile(outcome, retryAttempt)) continue;
          retryAttempt += 1;
          for (const index of outcome.remaining) this.pendingReconcileIndices.add(index);
          try {
            await delay(250 * retryAttempt, undefined, { signal: this.observerAbort.signal });
          } catch {
            return;
          }
        }
      } finally {
        if (this.reconcilingStepsToken === token) this.reconcilingStepsToken = null;
      }
      if (madeProgress && this.canContinueReconcile(conversationId)) this.finishIfIdle();
    })();
  }
  private canContinueReconcile(conversationId: string): boolean {
    return (
      !this.closing &&
      !this.closed &&
      !this.transitioning &&
      this.id === conversationId &&
      !this.observerAbort.signal.aborted
    );
  }
  private drainNonTerminalBatch(): number[] {
    const batch = [...this.pendingReconcileIndices]
      .filter((index) => {
        const current = this.steps.get(index);
        return current !== undefined && !isTerminal(current);
      })
      .sort((left, right) => left - right);
    this.pendingReconcileIndices.clear();
    return batch;
  }
  private shouldRetryReconcile(
    outcome: { failed: boolean; outOfWindowPending: boolean; remaining: number[] },
    retryAttempt: number,
  ): boolean {
    if (retryAttempt >= 3 || outcome.remaining.length === 0 || !foregroundIdle(this.state))
      return false;
    return outcome.failed || outcome.outOfWindowPending;
  }
  private async reconcileStepBatch(
    conversationId: string,
    batch: number[],
  ): Promise<{
    aborted: boolean;
    updated: boolean;
    failed: boolean;
    outOfWindowPending: boolean;
    remaining: number[];
  }> {
    let updated = false;
    let failed = false;
    let outOfWindowPending = false;
    const totalLength = this.state.mainTrajectoryUpdate?.stepsUpdate?.totalLength ?? 0;
    const windowStart = Math.max(0, totalLength - HISTORY_PAGE_SIZE);
    for (const range of stepRanges(batch)) {
      let snapshot: NativeState;
      try {
        snapshot = await readState(this.hub.rpc, conversationId, range, this.observerAbort.signal);
      } catch {
        failed = true;
        continue;
      }
      if (!this.canContinueReconcile(conversationId))
        return { aborted: true, updated, failed, outOfWindowPending, remaining: [] };
      const applied = this.applyReconciledSnapshot(snapshot, windowStart);
      if (applied.aborted)
        return { aborted: true, updated, failed, outOfWindowPending, remaining: [] };
      if (applied.updated) updated = true;
      if (applied.outOfWindowPending) outOfWindowPending = true;
    }
    const remaining = batch.filter((index) => {
      const current = this.steps.get(index);
      return current !== undefined && !isTerminal(current) && !this.isActiveBackgroundStep(current);
    });
    return { aborted: false, updated, failed, outOfWindowPending, remaining };
  }
  private applyReconciledSnapshot(
    snapshot: NativeState,
    windowStart: number,
  ): { aborted: boolean; updated: boolean; outOfWindowPending: boolean } {
    let updated = false;
    let outOfWindowPending = false;
    for (const { index, step } of indexedSteps(snapshot)) {
      const current = this.steps.get(index);
      if (!current || isTerminal(current)) continue;
      if (isTerminal(step)) {
        try {
          this.observeStep(snapshot, index, step, current, false);
        } catch (error) {
          this.observerFailed(error);
          return { aborted: true, updated, outOfWindowPending };
        }
        this.steps.set(index, step);
        updated = true;
      } else if (index < windowStart && snapshot.fullyIdle === true) {
        outOfWindowPending = true;
      }
    }
    return { aborted: false, updated, outOfWindowPending };
  }
  private failTurn(error: Error): void {
    const turn = this.active;
    if (!turn) return;
    this.active = null;
    this.emit({
      type: "turn_failed",
      provider: this.provider,
      turnId: turn.id,
      error: error.message,
    });
    turn.fail(error);
  }

  getPendingPermissions() {
    return [...this.permissions.values()].map((entry) => entry.request);
  }
  private async clearSupersededPermission(entry: PendingInteraction): Promise<void> {
    const state = await readState(this.hub.rpc, entry.conversationId, {
      startIndex: entry.index,
      endIndexExclusive: entry.index + 1,
    });
    const step = indexedSteps(state)[0]?.step;
    const current =
      step && pendingInteraction(entry.conversationId, state.trajectoryId, entry.index, step);
    if (current?.request.id === entry.request.id) {
      await this.respondToPermission(entry.request.id, {
        behavior: "deny",
        message: "Superseded by the user's new input.",
      });
    } else {
      this.permissions.delete(entry.request.id);
    }
  }
  async respondToPermission(id: string, response: AgentPermissionResponse): Promise<void> {
    const entry = this.permissions.get(id);
    if (!entry) throw new Error("Antigravity approval is no longer pending");
    const state = await readState(this.hub.rpc, entry.conversationId, {
      startIndex: entry.index,
      endIndexExclusive: entry.index + 1,
    });
    const step = indexedSteps(state)[0]?.step;
    const current =
      step && pendingInteraction(entry.conversationId, state.trajectoryId, entry.index, step);
    if (!current || current.request.id !== id)
      throw new Error("Antigravity approval changed; refresh before answering");
    await this.hub.rpc.call({
      method: "HandleCascadeUserInteraction",
      schema: EmptyResponse,
      body: { cascadeId: entry.conversationId, interaction: interactionResponse(entry, response) },
    });
    this.permissions.delete(id);
    this.emit({
      type: "permission_resolved",
      provider: this.provider,
      requestId: id,
      resolution: response,
      turnId: this.active?.id,
    });
  }
  async canStopRuntime(): Promise<boolean> {
    if (
      this.active ||
      this.sending ||
      this.transitioning ||
      this.uncertainInput ||
      this.permissions.size ||
      this.observerError
    )
      return false;
    const state = await readState(this.hub.rpc, this.id, { startIndex: -1 });
    return (
      state.fullyIdle === true &&
      !state.pendingAgentMessagesUpdate?.totalLength &&
      !state.backgroundTasksUpdate?.totalLength
    );
  }
  hasPendingWakeup(): boolean {
    return this.pendingWakeups > 0 || this.background.size > 0 || Boolean(this.uncertainInput);
  }
  interrupt(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    this.stopPromise = this.stop().finally(() => {
      this.stopPromise = null;
    });
    return this.stopPromise;
  }
  private async stop(): Promise<void> {
    if (this.options.historyOnly)
      throw new Error("History reader cannot stop an Antigravity conversation");
    if (this.active) this.active.canceling = true;
    await this.deliverySettled;
    if (this.uncertainInput && !(await this.findInput(this.uncertainInput))) {
      throw new Error("Input receipt is still unresolved; stopping cannot yet be confirmed");
    }
    await this.hub.rpc.call({
      method: "CancelCascadeInvocation",
      body: { cascadeId: this.id, killBackgroundTasks: true },
      schema: EmptyResponse,
    });
    const signal = AbortSignal.timeout(30_000);
    while (true) {
      signal.throwIfAborted();
      const state = await readState(this.hub.rpc, this.id, { startIndex: -1 }, signal);
      if (state.fullyIdle) {
        this.uncertainInput = null;
        this.pendingWakeups = 0;
        for (const entry of this.permissions.values())
          this.emit({
            type: "permission_resolved",
            provider: this.provider,
            requestId: entry.request.id,
            resolution: { behavior: "deny", message: "Stopped" },
          });
        this.permissions.clear();
        const turn = this.active;
        this.active = null;
        if (turn) {
          this.emit({
            type: "turn_canceled",
            provider: this.provider,
            turnId: turn.id,
            reason: "Stopped by user",
          });
          turn.complete({
            sessionId: this.id,
            finalText: "",
            timeline: turn.timeline,
            canceled: true,
          });
        }
        return;
      }
      await delay(100, undefined, { signal });
    }
  }
  async close(): Promise<void> {
    if (this.closed) return;
    this.closing = true;
    this.observerAbort.abort();
    // A failed close deliberately retains the native writer claim.
    await this.hub.close();
    await Promise.allSettled(this.observerTasks);
    this.releaseWriter();
    this.closed = true;
    this.stopTitleFeed?.();
    this.stopTitleFeed = undefined;
    this.failTurn(new Error("Antigravity runtime closed"));
    this.options.onClosed?.();
  }

  async *streamHistory(): AsyncGenerator<AgentStreamEvent> {
    let start = 0;
    let trajectoryId: string | undefined;
    let totalLength: number | undefined;
    while (totalLength === undefined || start < totalLength) {
      const end = start + HISTORY_PAGE_SIZE;
      const state = await readState(this.hub.rpc, this.id, {
        startIndex: start,
        endIndexExclusive: end,
      });
      if (trajectoryId !== undefined && state.trajectoryId !== trajectoryId) {
        throw new Error("Native history changed; reopen it before paging");
      }
      trajectoryId = state.trajectoryId;
      totalLength = state.mainTrajectoryUpdate?.stepsUpdate?.totalLength ?? 0;
      const page = indexedSteps(state);
      if (page.length === 0) break;
      for (const { index, step } of page) {
        const turn = state.turnsUpdate?.turns.findLast(
          (candidate) => candidate.startStepIndex <= index,
        );
        const turnId = turn ? this.id + ":" + turn.index : undefined;
        for (const item of stepItems(state, index, step)) {
          yield {
            type: "timeline",
            provider: this.provider,
            item,
            timestamp: step.metadata?.createdAt,
            turnId,
          };
        }
      }
      start = Math.max(end, page.at(-1)!.index + 1);
    }
  }
  async getRuntimeInfo() {
    return {
      provider: this.provider,
      sessionId: this.id,
      model: this.selection?.model ?? this.config.model ?? null,
      thinkingOptionId: this.selection?.thinkingOptionId ?? this.config.thinkingOptionId ?? null,
      modeId: this.config.modeId ?? "full-access",
    };
  }
  async getAvailableModes() {
    return MODES;
  }
  async getCurrentMode() {
    return this.config.modeId ?? "full-access";
  }
  async setMode(modeId: string) {
    validateMode(modeId);
    this.config.modeId = modeId;
  }
  private async inputModel(): Promise<ModelSelection> {
    // A manual catalogue refresh also changes the tokens used by existing sessions.
    const catalog = await this.options.getModels();
    this.selection = catalog.select(this.config);
    return this.selection;
  }

  async setModel(id: string | null) {
    const catalog = await this.options.getModels();
    const previous = this.selection;
    const model = id ?? undefined;
    const providerOptions = { ...this.config.providerOptions };
    if (previous?.executor) providerOptions.orchestrator = true;
    const next = catalog.select({ model, providerOptions }, id ? (previous ?? null) : null);
    this.config.model = id ? next.model : undefined;
    this.selection = next;
    const orchestrator = Boolean(next.executor);
    if (
      orchestrator !== Boolean(this.config.providerOptions?.orchestrator) ||
      orchestrator !== Boolean(previous?.executor)
    ) {
      this.config.providerOptions = { ...this.config.providerOptions, orchestrator };
      this.emit({ type: "options_changed", provider: this.provider, patch: { orchestrator } });
    }
    if (
      previous?.thinkingOptionId !== next.thinkingOptionId ||
      this.config.thinkingOptionId !== next.thinkingOptionId
    ) {
      this.config.thinkingOptionId = next.thinkingOptionId;
      this.emit({
        type: "thinking_option_changed",
        provider: this.provider,
        thinkingOptionId: next.thinkingOptionId ?? null,
      });
    }
    return { model: next.model };
  }

  async setThinkingOption(id: string | null) {
    const catalog = await this.options.getModels();
    const next = catalog.select({ ...this.config, thinkingOptionId: id ?? undefined });
    this.config.thinkingOptionId = next.thinkingOptionId;
    this.selection = next;
  }

  async applyOptions(options: ProviderOptions) {
    const catalog = await this.options.getModels();
    for (const key of Object.keys(options)) {
      if (!catalog.supportsOption(key)) throw new Error("Unsupported Antigravity option: " + key);
    }
    const providerOptions = { ...this.config.providerOptions, ...options };
    this.selection = catalog.select({ ...this.config, providerOptions });
    this.config.providerOptions = providerOptions;
  }
  describePersistence(): AgentPersistenceHandle {
    return {
      ...this.handle,
      provider: this.provider,
      nativeHandle: this.id,
      metadata: {
        ...this.handle.metadata,
        agyMcpServers: ownedServers(this.config, this.options.launchContext),
        agyPermissionGrants: this.previousGrants,
        agyStore: "antigravity-cli",
        cwd: this.config.cwd,
      },
    };
  }
  get rpc() {
    return this.hub.rpc;
  }

  async forkSpec(message: string, config: AgentSessionConfig, launch?: AgentLaunchContext) {
    const boundary = await resolveBoundary(this.hub.rpc, this.id, message);
    const state = await readState(this.hub.rpc, this.id, {
      startIndex: boundary.turnStart,
      endIndexExclusive: boundary.turnStart + 1,
    });
    const input = indexedSteps(state)[0]?.step.userInput;
    return sessionSpec(
      object(input?.userAgentSpec ?? this.baseSpec),
      config,
      launch,
      this.previousServerNames,
      (await this.options.getModels()).select(config),
    );
  }

  async revertConversation(input: {
    messageId: string;
    nativeTargetId?: string;
    reuseNativeTarget?: boolean;
    onPhase?: (phase: "creating_branch" | "confirming_branch" | "switching_branch") => void;
  }): Promise<{ rollback: () => Promise<void> }> {
    this.requireInteractive();
    if (!(await this.canStopRuntime()))
      throw new Error(
        "Rewind requires an idle Antigravity session with no pending messages or background tasks. Fork a completed turn to keep work running on the original branch.",
      );
    const boundary = await resolveBoundary(this.hub.rpc, this.id, input.messageId);
    if (!boundary.step.userInput) throw new Error("Rewind requires a native user message");
    const previous = this.describePersistence();
    delete previous.metadata?.rewindPending;
    const targetId = input.nativeTargetId ?? randomUUID();
    this.handle = {
      ...previous,
      metadata: {
        ...previous.metadata,
        rewindPending: { messageId: input.messageId, nativeTargetId: targetId },
      },
    };
    const sessionId = await startBranch(this.rpc, {
      targetId,
      reuseExisting: input.reuseNativeTarget,
      parent:
        boundary.turnStart === 0
          ? undefined
          : {
              conversationId: this.id,
              stepIndex: boundary.turnStart - 1,
            },
      cwd: this.config.cwd,
      spec: sessionSpec(
        this.baseSpec,
        this.config,
        this.options.launchContext,
        this.previousServerNames,
        this.selection,
      ),
      onProgress: input.onPhase,
    });
    input.onPhase?.("switching_branch");
    await this.switchBranch({
      ...previous,
      sessionId,
      nativeHandle: sessionId,
      metadata: {
        ...previous.metadata,
        agyPreviousBranch: previous,
        agyRewindBoundary: input.messageId,
      },
    });
    return { rollback: () => this.switchBranch(previous) };
  }
  private async switchBranch(handle: AgentPersistenceHandle): Promise<void> {
    const previous = this.handle;
    this.transitioning = true;
    this.observerAbort.abort();
    await Promise.allSettled(this.observerTasks);
    this.releaseWriter();
    this.handle = handle;
    this.steps.clear();
    this.children.clear();
    this.permissions.clear();
    this.background.clear();
    this.backgroundToolCallIds.clear();
    this.pendingReconcileIndices.clear();
    this.reconcilingStepsToken = null;
    this.pendingWakeups = 0;
    try {
      await this.initialize();
      this.transitioning = false;
    } catch (error) {
      this.releaseWriter();
      this.handle = previous;
      this.closed = false;
      this.closing = false;
      this.steps.clear();
      this.children.clear();
      this.permissions.clear();
      this.background.clear();
      this.backgroundToolCallIds.clear();
      this.pendingReconcileIndices.clear();
      this.reconcilingStepsToken = null;
      this.pendingWakeups = 0;
      await this.initialize();
      this.transitioning = false;
      throw error;
    }
  }
}

interface RemovedBackgroundWork {
  taskIds: Set<string>;
  toolCallIds: Set<string>;
}

function stepRanges(indices: number[]): Array<{ startIndex: number; endIndexExclusive: number }> {
  const ranges: Array<{ startIndex: number; endIndexExclusive: number }> = [];
  for (const index of indices) {
    const current = ranges.at(-1);
    if (current && index - current.startIndex < HISTORY_PAGE_SIZE) {
      current.endIndexExclusive = Math.max(current.endIndexExclusive, index + 1);
    } else {
      ranges.push({ startIndex: index, endIndexExclusive: index + 1 });
    }
  }
  return ranges;
}

function incrementalItems(
  next: AgentTimelineItem[],
  previous: AgentTimelineItem[],
): AgentTimelineItem[] {
  return next.flatMap((item, index): AgentTimelineItem[] => {
    const old = previous[index];
    if (JSON.stringify(old) === JSON.stringify(item)) return [];
    if (
      (item.type === "assistant_message" || item.type === "reasoning") &&
      old?.type === item.type
    ) {
      if (!item.text.startsWith(old.text))
        throw new Error(
          "Antigravity revised streamed text; reopen native history to load the revision",
        );
      const text = item.text.slice(old.text.length);
      return text ? [{ ...item, text }] : [];
    }
    return [item];
  });
}
