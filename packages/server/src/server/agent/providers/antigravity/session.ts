import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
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
  AntigravityHistoryReader,
  indexedSteps,
  messageId,
  readState,
  resolveBoundary,
  stepItems,
} from "./history.js";
import type { AntigravityHub } from "./hub.js";
import {
  EmptyResponse,
  ForkResponse,
  type NativeModel,
  type NativeState,
  type NativeStep,
  StartResponse,
  StateResponse,
  isTerminal,
  nativeError,
  foregroundIdle,
} from "./native-schema.js";
import { interactionResponse, pendingInteraction, type PendingInteraction } from "./permissions.js";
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
  resolveModel: (hub: Pick<AntigravityHub, "rpc">, id?: string) => Promise<NativeModel>;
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
  private handle: AgentPersistenceHandle;
  private hub: Pick<AntigravityHub, "rpc" | "close">;
  private readonly config: AgentSessionConfig;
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
  private pendingWakeups = 0;
  private reconcilingPending = false;

  constructor(private readonly options: SessionOptions) {
    this.handle = structuredClone(options.handle);
    this.hub = options.hub;
    this.config = { modeId: "full-access", ...options.config };
  }
  get id(): string {
    return this.handle.sessionId;
  }

  async initialize(): Promise<void> {
    if (!this.options.historyOnly) this.claimWriter();
    const state = await readState(this.hub.rpc, this.id);
    if (!this.options.historyOnly && state.openElsewhere)
      throw new Error("This Antigravity conversation is open in another client");
    this.state = state;
    await this.loadConfiguration(state);
    if (!this.options.historyOnly) this.startObserver();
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
    const model = await this.options.resolveModel(this.hub, this.config.model);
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
    const model = await this.options.resolveModel(this.hub, this.config.model);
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
    model: NativeModel,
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
      );
      const builtin = object(spec.builtinAgent);
      const baseConfig = { ...this.baseConfig, ...object(builtin.cascadeConfig) };
      const inheritedGrants = new Set(
        nativePermissionGrants(baseConfig).filter((grant) => !this.previousGrants.includes(grant)),
      );
      const appliedGrants = paseoPermissionGrants(this.config).filter(
        (grant) => !inheritedGrants.has(grant),
      );
      const nativeConfig = cascadeConfig(baseConfig, this.config, model, this.previousGrants);
      recordAcceptedConfig = () => {
        this.config.model = model.modelId;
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
              model: model.modelOrAlias?.model,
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
    const stream = this.hub.rpc.stream({
      method: "StreamAgentStateUpdates",
      body: {
        conversationId,
        subscriberId: randomUUID(),
        disableRehydration: true,
        initialStepsPageBounds: { startIndex: -50 },
        trajectoryVerbosity: "CLIENT_TRAJECTORY_VERBOSITY_FULL",
      },
      schema: StateResponse,
      signal: this.observerAbort.signal,
    });
    for await (const { update } of stream) {
      if (update.conversationId !== conversationId)
        throw new Error("Native subscription changed conversation");
      if (!child) this.updateState(update);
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
      else this.finishIfIdle();
    }
    if (!this.observerAbort.signal.aborted) throw new Error("Antigravity state subscription ended");
  }
  private updateState(update: NativeState): void {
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
    this.updateBackground(update);
  }

  private updateBackground(update: NativeState): void {
    const tasks = update.backgroundTasksUpdate;
    if (!tasks) {
      // A native fully-idle snapshot can omit empty collections. Do not keep
      // an older pending task/message count alive after that authoritative idle.
      if (update.fullyIdle === true && this.background.size) {
        this.background.clear();
        this.emit({ type: "background_work", provider: this.provider, items: [] });
      }
      return;
    }
    for (const index of this.background.keys())
      if (index >= tasks.totalLength) this.background.delete(index);
    for (let offset = 0; offset < tasks.indices.length; offset++) {
      const task = tasks.backgroundTasks[offset]?.taskSnapshot;
      if (!task?.taskId) continue;
      this.background.set(tasks.indices[offset]!, {
        id: task.taskId,
        kind: task.toolName ?? "task",
        description: task.description ?? task.toolSummary ?? null,
      });
    }
    this.emit({
      type: "background_work",
      provider: this.provider,
      items: [...this.background.values()],
    });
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
      .sort(([left], [right]) => left - right)
      .map(([, step]) => step);
    const received = added.filter(
      (step) =>
        step.userInput?.clientMessageId && turn.inputIds.has(step.userInput.clientMessageId),
    );
    if (
      received.length < turn.inputIds.size ||
      (!turn.observedRunning && !added.some((step) => !step.userInput)) ||
      added.some((step) => !isTerminal(step))
    )
      return;
    // A failed tool can be followed by a successful recovery in the same turn.
    const last = added.at(-1);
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
      const state = await readState(this.hub.rpc, this.id, { startIndex: -50 }, signal);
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
    this.failTurn(new Error("Antigravity runtime closed"));
    this.options.onClosed?.();
  }

  async *streamHistory(): AsyncGenerator<AgentStreamEvent> {
    const reader = new AntigravityHistoryReader(this.hub.rpc, this.id, async () => undefined);
    const pages = [];
    let cursor: string | undefined;
    do {
      const page = await reader.readBefore(cursor);
      pages.push(page.entries);
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    for (const page of pages.toReversed())
      for (const entry of page)
        yield {
          type: "timeline",
          provider: this.provider,
          item: entry.item,
          timestamp: entry.timestamp,
          turnId: entry.turnId,
        };
  }
  async getRuntimeInfo() {
    return {
      provider: this.provider,
      sessionId: this.id,
      model: this.config.model ?? null,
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
  async setModel(id: string | null) {
    const model = await this.options.resolveModel(this.hub, id ?? undefined);
    this.config.model = model.modelId;
    return { model: model.modelId };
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
    );
  }

  async revertConversation(input: {
    messageId: string;
  }): Promise<{ rollback: () => Promise<void> }> {
    this.requireInteractive();
    if (!(await this.canStopRuntime()))
      throw new Error("Stop Antigravity and its background work before rewinding");
    const boundary = await resolveBoundary(this.hub.rpc, this.id, input.messageId);
    if (!boundary.step.userInput) throw new Error("Rewind requires a native user message");
    const previous = this.describePersistence();
    let sessionId: string;
    if (boundary.turnStart === 0) {
      const result = await this.hub.rpc.call({
        method: "StartCascade",
        schema: StartResponse,
        body: {
          workspaceUris: [pathToFileURL(this.config.cwd).href],
          source: "CORTEX_TRAJECTORY_SOURCE_CLI",
          customAgentSpec: sessionSpec(
            this.baseSpec,
            this.config,
            this.options.launchContext,
            this.previousServerNames,
          ),
        },
      });
      sessionId = result.cascadeId;
    } else {
      const result = await this.hub.rpc.call({
        method: "ForkConversation",
        schema: ForkResponse,
        body: {
          sourceCascadeId: this.id,
          forkAtStepIndex: boundary.turnStart - 1,
          targetForkWorkspace: "FORK_TARGET_CURRENT_WORKSPACE",
          sourceWorkspaceUris: [pathToFileURL(this.config.cwd).href],
        },
      });
      sessionId = result.newCascadeId;
    }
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
      this.pendingWakeups = 0;
      await this.initialize();
      this.transitioning = false;
      throw error;
    }
  }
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
