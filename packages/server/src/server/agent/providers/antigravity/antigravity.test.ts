import { createServer, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import pino from "pino";
import { startBranch } from "./branch.js";
import {
  AntigravityRpc,
  AntigravityRpcError,
  DEFAULT_STREAM_HANDSHAKE_TIMEOUT_MS,
} from "./native-rpc.js";
import {
  AntigravityHistoryReader,
  EMPTY_METADATA_PAGE_BOUNDS,
  STATE_READ_TIMEOUT_MS,
  STATE_STREAM_HANDSHAKE_TIMEOUT_MS,
  completedBoundary,
  messageId,
  readState,
} from "./history.js";
import { AntigravitySession } from "./session.js";
import { cascadeConfig, sessionSpec } from "./configuration.js";
import { AntigravityClient, nativeHandle } from "./client.js";
import { AntigravityModels } from "./models.js";
import { ModelResponse, NativeStep, type NativeState } from "./native-schema.js";
import type { AgentStreamEvent } from "../../agent-sdk-types.js";
import { buildAgentPrompt } from "../../prompt-attachments.js";
import { interactionResponse, pendingInteraction } from "./permissions.js";
import { AntigravityHub } from "./hub.js";
import {
  createManagedProcessRegistry,
  createSystemManagedProcessTable,
} from "../../../managed-processes/managed-processes.js";
import { terminateWithTreeKill } from "../../../../utils/tree-kill.js";

const releases: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of releases.splice(0).toReversed()) await close();
});

function writeConnectFrame(res: ServerResponse, update: unknown): void {
  res.writeHead(200, { "Content-Type": "application/connect+json" });
  const data = Buffer.from(JSON.stringify({ update }));
  const prefix = Buffer.alloc(5);
  prefix.writeUInt32BE(data.length, 1);
  res.write(prefix);
  res.write(data);
}

async function startMockRpcServer(
  handler: (ctx: {
    method: string;
    body: Record<string, unknown>;
    res: ServerResponse;
  }) => Promise<void>,
): Promise<AntigravityRpc> {
  const abort = new AbortController();
  const server = createServer((req, res) => {
    void handleMockRpcRequest(req, res, handler);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No mock RPC port");
  releases.push(() => closeMockRpcServer(abort, server));
  return new AntigravityRpc({ port: address.port, token: "test", signal: abort.signal });
}

async function handleMockRpcRequest(
  req: Parameters<Parameters<typeof createServer>[0]>[0],
  res: ServerResponse,
  handler: (ctx: {
    method: string;
    body: Record<string, unknown>;
    res: ServerResponse;
  }) => Promise<void>,
): Promise<void> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  const streaming = req.headers["content-type"] === "application/connect+json";
  const body = z.record(z.string(), z.unknown()).parse(
    JSON.parse(
      Buffer.concat(chunks)
        .subarray(streaming ? 5 : 0)
        .toString(),
    ),
  );
  const method = req.url!.split("/").at(-1)!;
  await handler({ method, body, res });
}

async function closeMockRpcServer(
  abort: AbortController,
  server: ReturnType<typeof createServer>,
): Promise<void> {
  abort.abort();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

function buildLargeHistorySteps(childId: string): { steps: NativeStep[]; lastTurnStart: number } {
  const steps: NativeStep[] = [];
  // Build a 260-step multi-turn history where the last turn starts >50 steps before the end
  // so initialize()/loadConfiguration() must fetch it separately from the tail page.
  for (let i = 0; i < 195; i++) {
    steps.push(i % 2 === 0 ? user(`turn-${i}`) : assistant(`reply-${i}`));
  }
  const lastTurnStart = steps.length;
  const inheritedUser = user("last-turn-start");
  inheritedUser.userInput!.userConfig = { inheritedCascadeSetting: "keep-from-user-config" };
  inheritedUser.userInput!.userAgentSpec = {
    builtinAgent: {
      cascadeConfig: {
        plannerConfig: {
          toolConfig: {
            permissionConfig: {
              effectiveGrants: { allow: ["read_file(/inherited-user-grant)"] },
            },
          },
        },
      },
    },
  };
  steps.push(inheritedUser);
  for (let i = 0; i < 58; i++) {
    steps.push({
      type: "CORTEX_STEP_TYPE_VIEW_FILE",
      status: "CORTEX_STEP_STATUS_DONE",
      metadata: {
        createdAt: new Date().toISOString(),
        modelApiContentId: `view-${i}`,
        toolCall: {
          id: `call-view-${i}`,
          name: "view_file",
          argumentsJson: JSON.stringify({ path: `/workspace/file-${i}.ts` }),
        },
      },
      viewFile: { content: `file-${i}` },
    });
  }
  steps.push(
    {
      type: "CORTEX_STEP_TYPE_GENERIC",
      status: "CORTEX_STEP_STATUS_DONE",
      metadata: {
        createdAt: new Date().toISOString(),
        modelApiContentId: "generic-tool",
        toolCall: {
          id: "call-generic",
          name: "custom_mcp_tool",
          argumentsJson: JSON.stringify({ query: "keep-args" }),
        },
      },
      generic: { ok: true },
    },
    {
      type: "CORTEX_STEP_TYPE_RUN_COMMAND",
      status: "CORTEX_STEP_STATUS_DONE",
      metadata: {
        createdAt: new Date().toISOString(),
        modelApiContentId: "run-cmd",
        toolCall: { id: "call-cmd", name: "run_command" },
      },
      runCommand: {
        commandLine: "echo full-output",
        cwd: "/workspace",
        exitCode: 0,
        combinedOutput: { full: "full-output" },
      },
    },
    {
      type: "CORTEX_STEP_TYPE_INVOKE_SUBAGENT",
      status: "CORTEX_STEP_STATUS_DONE",
      metadata: {
        createdAt: new Date().toISOString(),
        modelApiContentId: "subagent-step",
        toolCall: { id: "call-subagent", name: "invoke_subagent" },
      },
      invokeSubagent: {
        subagents: [{ typeName: "research", role: "Codebase Researcher" }],
        results: [{ conversationId: childId }],
      },
    },
    {
      type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
      status: "CORTEX_STEP_STATUS_DONE",
      metadata: { createdAt: new Date().toISOString(), modelApiContentId: "final-reply" },
      plannerResponse: {
        thinking: "checked history",
        response: "raw response",
        modifiedResponse: "modified response",
      },
    },
  );
  return { steps, lastTurnStart };
}

async function largeHistoryHub() {
  const parentId = randomUUID();
  const childId = randomUUID();
  const parentTrajectoryId = randomUUID();
  const childTrajectoryId = randomUUID();
  const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
  const subscriptions = new Map<string, Set<ServerResponse>>();
  let parentIdle = true;
  const { steps: parentSteps, lastTurnStart } = buildLargeHistorySteps(childId);
  const childSteps: NativeStep[] = [user("child task"), assistant("child answer")];

  const stateFor = (
    id: string,
    bounds?: { startIndex: number; endIndexExclusive?: number },
  ): NativeState => {
    const isChild = id === childId;
    const steps = isChild ? childSteps : parentSteps;
    const start = bounds
      ? Math.max(0, bounds.startIndex < 0 ? steps.length + bounds.startIndex : bounds.startIndex)
      : Math.max(0, steps.length - 50);
    const end = bounds?.endIndexExclusive ?? steps.length;
    const page = steps.slice(start, end);
    return {
      conversationId: id,
      trajectoryId: isChild ? childTrajectoryId : parentTrajectoryId,
      status: isChild || parentIdle ? "CASCADE_RUN_STATUS_IDLE" : "CASCADE_RUN_STATUS_RUNNING",
      executableStatus: "CASCADE_RUN_STATUS_IDLE",
      executorLoopStatus:
        isChild || parentIdle ? "CASCADE_RUN_STATUS_IDLE" : "CASCADE_RUN_STATUS_RUNNING",
      fullyIdle: isChild || parentIdle,
      mainTrajectoryUpdate: {
        stepsUpdate: {
          indices: page.map((_, offset) => start + offset),
          steps: page,
          totalLength: steps.length,
        },
      },
      turnsUpdate: {
        turns: steps.flatMap((step, index) =>
          step.userInput ? [{ index, startStepIndex: index }] : [],
        ),
        totalLength: steps.filter((step) => step.userInput).length,
      },
      backgroundTasksUpdate: { indices: [], backgroundTasks: [], totalLength: 0 },
      pendingAgentMessagesUpdate: { pendingAgentMessages: [], totalLength: 0 },
    };
  };

  const trackSubscription = (id: string, res: ServerResponse) => {
    let subs = subscriptions.get(id);
    if (!subs) {
      subs = new Set();
      subscriptions.set(id, subs);
    }
    subs.add(res);
    res.once("close", () => {
      subs.delete(res);
    });
  };

  const pushParentUpdate = () => {
    const data = Buffer.from(JSON.stringify({ update: stateFor(parentId) }));
    const prefix = Buffer.alloc(5);
    prefix.writeUInt32BE(data.length, 1);
    for (const sub of subscriptions.get(parentId) ?? []) {
      sub.write(prefix);
      sub.write(data);
    }
  };

  const rpc = await startMockRpcServer(async ({ method, body, res }) => {
    calls.push({ method, body });
    if (method === "StreamAgentStateUpdates") {
      // Fail loudly if any caller omits empty generator/executor metadata bounds
      // (simulating the 37MB+ whole-trajectory metadata blowup).
      const genBounds = body.initialGeneratorMetadatasPageBounds;
      const execBounds = body.initialExecutorMetadatasPageBounds;
      if (
        JSON.stringify(genBounds) !== JSON.stringify(EMPTY_METADATA_PAGE_BOUNDS) ||
        JSON.stringify(execBounds) !== JSON.stringify(EMPTY_METADATA_PAGE_BOUNDS)
      ) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ message: "Missing empty metadata page bounds" }));
        return;
      }
      const id = z.string().parse(body.conversationId);
      const bounds = body.initialStepsPageBounds as
        | { startIndex: number; endIndexExclusive?: number }
        | undefined;
      writeConnectFrame(res, stateFor(id, bounds));
      trackSubscription(id, res);
      return;
    }
    if (method === "SendUserCascadeMessage") {
      const items = z.array(z.object({ text: z.string() })).parse(body.items ?? []);
      const text = items.map((item) => item.text).join("\n");
      parentSteps.push(user(text, z.string().optional().parse(body.clientMessageId)));
      parentIdle = false;
      pushParentUpdate();
    }
    if (method === "CancelCascadeInvocation") {
      parentIdle = true;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end("{}");
  });

  return { rpc, parentId, childId, lastTurnStart, calls };
}

function user(text: string, clientMessageId = randomUUID()): NativeStep {
  return {
    type: "CORTEX_STEP_TYPE_USER_INPUT",
    status: "CORTEX_STEP_STATUS_DONE",
    metadata: { modelApiContentId: randomUUID(), createdAt: new Date().toISOString() },
    userInput: { userResponse: text, clientMessageId },
  };
}
function assistant(text: string): NativeStep {
  return {
    type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
    status: "CORTEX_STEP_STATUS_DONE",
    metadata: { modelApiContentId: randomUUID(), createdAt: new Date().toISOString() },
    plannerResponse: { response: text },
  };
}
const model = {
  label: "Test model",
  modelId: "test",
  modelOrAlias: { model: "MODEL_GOOGLE_GEMINI_2_5_PRO" },
};
const Request = z
  .object({
    conversationId: z.string().optional(),
    cascadeId: z.string().optional(),
    initialStepsPageBounds: z
      .object({ startIndex: z.number(), endIndexExclusive: z.number().optional() })
      .optional(),
    items: z.array(z.object({ text: z.string() })).optional(),
    clientMessageId: z.string().optional(),
    disableRehydration: z.boolean().optional(),
  })
  .passthrough();

async function fixture(
  initial: NativeStep[] = [],
  catalog: unknown = { clientModelConfigs: [model] },
  roles?: { orchestrators: string[]; executors: string[] },
) {
  const id = randomUUID(),
    trajectoryId = randomUUID();
  const steps = initial;
  const calls: Array<{ method: string; body: z.infer<typeof Request> }> = [];
  const subscriptions = new Set<ServerResponse>();
  const abort = new AbortController();
  let idle = true;
  let background = false;
  let sendCount = 0;
  let failSend: "none" | "after-accept" | "before-accept" = "none";
  let blockSend: Promise<void> | undefined;
  let pageFailure = false;
  let interactionFailure = false;
  const snapshot = (bounds?: { startIndex: number; endIndexExclusive?: number }): NativeState => {
    const start = bounds
      ? Math.max(0, bounds.startIndex < 0 ? steps.length + bounds.startIndex : bounds.startIndex)
      : Math.max(0, steps.length - 50);
    const end = bounds?.endIndexExclusive ?? steps.length;
    const page = steps.slice(start, end);
    return {
      conversationId: id,
      trajectoryId,
      status: idle ? "CASCADE_RUN_STATUS_IDLE" : "CASCADE_RUN_STATUS_RUNNING",
      executableStatus: "CASCADE_RUN_STATUS_IDLE",
      executorLoopStatus: idle ? "CASCADE_RUN_STATUS_IDLE" : "CASCADE_RUN_STATUS_RUNNING",
      fullyIdle: idle && !background,
      mainTrajectoryUpdate: {
        stepsUpdate: {
          indices: page.map((_, index) => start + index),
          steps: page,
          totalLength: steps.length,
        },
      },
      turnsUpdate: {
        turns: steps.flatMap((step, index) =>
          step.userInput ? [{ index, startStepIndex: index }] : [],
        ),
        totalLength: steps.filter((step) => step.userInput).length,
      },
      backgroundTasksUpdate: {
        indices: background ? [0] : [],
        backgroundTasks: background
          ? [{ taskSnapshot: { taskId: "background", description: "Running shell" } }]
          : [],
        totalLength: background ? 1 : 0,
      },
      pendingAgentMessagesUpdate: { pendingAgentMessages: [], totalLength: 0 },
    };
  };
  const frame = (res: ServerResponse, value: unknown) => {
    const data = Buffer.from(JSON.stringify(value)),
      prefix = Buffer.alloc(5);
    prefix.writeUInt32BE(data.length, 1);
    // Deliberately split a frame across writes to exercise Connect buffering.
    res.write(prefix.subarray(0, 2));
    res.write(prefix.subarray(2));
    res.write(data);
  };
  const broadcast = () => {
    for (const res of subscriptions) frame(res, { update: snapshot() });
  };
  const server = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const buffer = Buffer.concat(chunks);
      const streaming = req.headers["content-type"] === "application/connect+json";
      const body = Request.parse(JSON.parse(buffer.subarray(streaming ? 5 : 0).toString()));
      const method = req.url!.split("/").at(-1)!;
      calls.push({ method, body });
      if (method === "GetMendelFlags") {
        const experiments = [
          { keyString: "enable-orchestrator-model-selection", disabled: !roles },
          { keyString: "orchestrator-model-roles", string: JSON.stringify(roles) },
        ];
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ experimentConfig: { experiments } }));
        return;
      }
      if (method === "GetCascadeModelConfigData") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(catalog));
        return;
      }
      if (method === "JetboxSubscribeToSummaries") {
        res.writeHead(200, { "Content-Type": "application/connect+json" });
        frame(res, {
          updates: { [id]: { summary: "Hub summary", annotations: { title: "Native title" } } },
        });
        return;
      }
      if (method === "StreamAgentStateUpdates") {
        expect(body.disableRehydration).toBe(true);
        if (pageFailure) {
          res.writeHead(500);
          res.end(JSON.stringify({ message: "History unavailable" }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/connect+json" });
        frame(res, { update: snapshot(body.initialStepsPageBounds) });
        subscriptions.add(res);
        res.once("close", () => subscriptions.delete(res));
        return;
      }
      if (method === "SendUserCascadeMessage") {
        sendCount++;
        await blockSend;
        if (failSend === "before-accept") {
          res.destroy();
          return;
        }
        steps.push(
          user(body.items?.map((item) => item.text).join("\n") ?? "", body.clientMessageId),
        );
        idle = false;
        broadcast();
        if (failSend === "after-accept") {
          res.destroy();
          return;
        }
      }
      if (method === "CancelCascadeInvocation") {
        idle = true;
        background = false;
        broadcast();
      }
      if (method === "HandleCascadeUserInteraction" && interactionFailure) {
        res.writeHead(500);
        res.end(JSON.stringify({ message: "Question still pending" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{}");
    })().catch((error: unknown) => {
      res.writeHead(500);
      res.end(JSON.stringify({ message: String(error) }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No fixture port");
  const rpc = new AntigravityRpc({ port: address.port, token: "test", signal: abort.signal });
  const close = async () => {
    abort.abort();
    for (const res of subscriptions) res.destroy();
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => {
        if (error) reject(error);
        else resolve();
      }),
    );
  };
  releases.push(close);
  return {
    id,
    steps,
    calls,
    rpc,
    snapshot,
    broadcast,
    update(value: Partial<NativeState>) {
      for (const res of subscriptions)
        frame(res, { update: { conversationId: id, trajectoryId, ...value } });
    },
    setIdle(value: boolean) {
      idle = value;
      broadcast();
    },
    setBackground(value: boolean) {
      background = value;
      broadcast();
    },
    setFailure(value: typeof failSend) {
      failSend = value;
    },
    setPageFailure(value: boolean) {
      pageFailure = value;
    },
    setInteractionFailure(value: boolean) {
      interactionFailure = value;
    },
    holdSend(value: Promise<void>) {
      blockSend = value;
    },
    get sendCount() {
      return sendCount;
    },
    complete(text = "Done") {
      steps.push(assistant(text));
      idle = true;
      broadcast();
    },
  };
}

async function sessionFor(runtime: Awaited<ReturnType<typeof fixture>>) {
  const hub = { rpc: runtime.rpc, close: vi.fn(async () => undefined) };
  const session = new AntigravitySession({
    hub,
    handle: { provider: "antigravity", sessionId: runtime.id },
    config: { provider: "antigravity", cwd: "/workspace", model: "test" },
    getModels: async () =>
      new AntigravityModels(ModelResponse.parse({ clientModelConfigs: [model] })),
  });
  await session.initialize();
  releases.push(() => session.close());
  return { session, hub };
}

async function slowStartingHub(stall = false) {
  const directory = await mkdtemp(path.join(tmpdir(), "paseo-antigravity-startup-"));
  releases.push(() => rm(directory, { recursive: true, force: true }));
  const script = path.join(directory, "hub.cjs");
  const received = path.join(directory, "status-received");
  await writeFile(
    script,
    `const { createServer } = require("node:http");
const { writeFileSync } = require("node:fs");
const port = Number(process.argv.find(arg => arg.startsWith("--hub-port=")).split("=")[1]);
createServer((req, res) => {
  req.resume();
  res.writeHead(200, { "Content-Type": "application/json" });
  res.flushHeaders();
  if (req.url.endsWith("/GetStatus")) {
    writeFileSync(${JSON.stringify(received)}, String(process.pid));
    if (!${stall}) setTimeout(() => res.end("{}"), 1500);
  } else res.end("{}");
}).listen(port, "127.0.0.1");
`,
  );
  const logger = pino({ enabled: false });
  const processes = createSystemManagedProcessTable();
  const registry = createManagedProcessRegistry({
    paseoHome: directory,
    processTable: processes,
    terminateProcess: terminateWithTreeKill,
    logger,
  });
  return {
    received,
    registry,
    processes,
    start: (signal?: AbortSignal) =>
      AntigravityHub.start({
        cwd: directory,
        paseoHome: directory,
        managedProcesses: registry,
        logger,
        signal,
        runtimeSettings: {
          command: { mode: "replace", argv: [process.execPath, script] },
          env: { HOME: directory, USERPROFILE: directory },
        },
      }),
  };
}

describe("native Antigravity Hub startup", () => {
  it("allows a cold health response to take more than one second within the startup deadline", async () => {
    const startup = await slowStartingHub();
    const hub = await startup.start();
    releases.push(() => hub.close());
    const records = await startup.registry.list();
    expect(records).toHaveLength(1);
    expect(records[0]!.pid).toBe(Number(await readFile(startup.received, "utf8")));
    expect(hub.signal.aborted).toBe(false);
    await hub.close();
    expect(await startup.registry.list()).toEqual([]);
  });

  it("cancels an initializing Hub and releases its owned process", async () => {
    const startup = await slowStartingHub(true);
    const controller = new AbortController();
    const starting = startup.start(controller.signal);
    const rejected = expect(starting).rejects.toThrow("Startup cancelled by caller");
    let pid = 0;
    try {
      await vi.waitFor(async () => {
        pid = Number(await readFile(startup.received, "utf8"));
        expect(pid).toBeGreaterThan(0);
      });
    } finally {
      controller.abort(new Error("Startup cancelled by caller"));
      await rejected;
    }
    expect(await startup.registry.list()).toEqual([]);
    expect(await startup.processes.inspect(pid)).toEqual({ status: "not-found" });
  });
});

describe("native Antigravity request lifetime", () => {
  it("identifies the RPC and timeout when the caller's deadline expires", async () => {
    const controller = new AbortController();
    controller.abort(new DOMException("History snapshot timed out", "TimeoutError"));
    const rpc = new AntigravityRpc({ port: 1, token: "test", signal: controller.signal });
    const result = rpc.call({ method: "GetStatus", body: {}, schema: z.object({}) });
    await expect(result).rejects.toBeInstanceOf(AntigravityRpcError);
    await expect(result).rejects.toMatchObject({
      method: "GetStatus",
      code: "deadline_exceeded",
      message: "Antigravity GetStatus: History snapshot timed out",
      cause: controller.signal.reason,
    });
  });

  it("preserves the reason when an established native stream is interrupted", async () => {
    const runtime = await fixture();
    const controller = new AbortController();
    const stream = runtime.rpc.stream({
      method: "StreamAgentStateUpdates",
      body: { conversationId: runtime.id, disableRehydration: true },
      schema: z.unknown(),
      signal: controller.signal,
    });
    expect((await stream.next()).done).toBe(false);
    const rejected = expect(stream.next()).rejects.toMatchObject({
      method: "StreamAgentStateUpdates",
      code: "cancelled",
      message: "Antigravity StreamAgentStateUpdates: Hub exited",
    });
    controller.abort(new Error("Hub exited"));
    await rejected;
  });

  it("honors timeoutMs: null on stream and reports diagnosable handshake timeouts", async () => {
    expect(DEFAULT_STREAM_HANDSHAKE_TIMEOUT_MS).toBe(90_000);
    expect(STATE_STREAM_HANDSHAKE_TIMEOUT_MS).toBe(90_000);
    expect(STATE_READ_TIMEOUT_MS).toBe(90_000);

    let mode: "hang" | "delay" = "hang";
    const rpc = await startMockRpcServer(async ({ res }) => {
      if (mode === "hang") return;
      await new Promise((resolve) => setTimeout(resolve, 60));
      writeConnectFrame(res, { ok: true });
    });

    const timedOut = rpc.stream({
      method: "StreamAgentStateUpdates",
      body: { conversationId: "conv-hang" },
      schema: z.unknown(),
      timeoutMs: 35,
    });
    await expect(timedOut.next()).rejects.toMatchObject({
      method: "StreamAgentStateUpdates",
      code: "deadline_exceeded",
      message: expect.stringMatching(
        /Native stream handshake timed out after \d+ms \(limit 35ms\)/,
      ),
    });

    mode = "delay";
    const unbounded = rpc.stream({
      method: "StreamAgentStateUpdates",
      body: { conversationId: "conv-delay" },
      schema: z.object({ update: z.object({ ok: z.boolean() }) }),
      timeoutMs: null,
    });
    await expect(unbounded.next()).resolves.toMatchObject({
      done: false,
      value: { update: { ok: true } },
    });
    await unbounded.return(undefined);
  });

  it("enforces one diagnosable deadline across handshake and first frame in readState", async () => {
    let sendHeadersOnly = true;
    const rpc = await startMockRpcServer(async ({ res }) => {
      if (sendHeadersOnly) {
        res.writeHead(200, { "Content-Type": "application/connect+json" });
        res.flushHeaders();
        // Keep the stream open without emitting the initial snapshot frame.
        return;
      }
      // Stall before sending HTTP headers.
    });

    const stalledAfterHeaders = readState(
      rpc,
      "conv-stalled-frame",
      { startIndex: -50 },
      undefined,
      50,
    );
    await expect(stalledAfterHeaders).rejects.toMatchObject({
      method: "StreamAgentStateUpdates",
      code: "deadline_exceeded",
      message: expect.stringMatching(
        /Timed out after \d+ms \(limit 50ms\) waiting for state snapshot \(conv-stalled-frame, steps -50\.\.end\)/,
      ),
    });

    sendHeadersOnly = false;
    const callerPreempted = readState(
      rpc,
      "conv-caller-abort",
      { startIndex: 0, endIndexExclusive: 5 },
      AbortSignal.timeout(40),
      60_000,
    );
    await expect(callerPreempted).rejects.toMatchObject({
      method: "StreamAgentStateUpdates",
      code: "deadline_exceeded",
    });
  });

  it("decodes multi-megabyte and split Connect frames without framing corruption", async () => {
    const bigText = "x".repeat(2 * 1024 * 1024);
    const frameFor = (flags: number, value: unknown) => {
      const payload = Buffer.from(JSON.stringify(value));
      const header = Buffer.alloc(5);
      header[0] = flags;
      header.writeUInt32BE(payload.length, 1);
      return Buffer.concat([header, payload]);
    };
    const combined = Buffer.concat([
      frameFor(0, { seq: 1, text: bigText }),
      frameFor(0, { seq: 2, text: "tail" }),
      frameFor(2, {}),
    ]);
    const rpc = await startMockRpcServer(async ({ res }) => {
      res.writeHead(200, { "Content-Type": "application/connect+json" });
      // Split the first 5-byte header across 1 + 2 + 2 bytes, then stream 4 KiB slices.
      res.write(combined.subarray(0, 1));
      res.write(combined.subarray(1, 3));
      res.write(combined.subarray(3, 5));
      for (let offset = 5; offset < combined.length; offset += 4096) {
        res.write(combined.subarray(offset, Math.min(combined.length, offset + 4096)));
      }
      res.end();
    });

    const received = await Array.fromAsync(
      rpc.stream({
        method: "StreamAgentStateUpdates",
        body: {},
        schema: z.object({ seq: z.number(), text: z.string() }),
      }),
    );
    expect(received).toHaveLength(2);
    expect(received[0]!.seq).toBe(1);
    expect(received[0]!.text.length).toBe(bigText.length);
    expect(received[1]).toEqual({ seq: 2, text: "tail" });
  });
});

describe("native Antigravity history", () => {
  it("keeps execution metadata out of history pages, the live stream and input checks", async () => {
    const runtime = await fixture(Array.from({ length: 105 }, (_, i) => user(String(i))));
    const { session } = await sessionFor(runtime);
    const history = await Array.fromAsync(session.streamHistory());
    expect(history).toHaveLength(105);
    expect(history[0]).toMatchObject({ item: { text: "0" } });
    expect(history.at(-1)).toMatchObject({ item: { text: "104" } });
    await session.startTurn("Continue");
    expect(runtime.sendCount).toBe(1);
    const reads = runtime.calls.filter(({ method }) => method === "StreamAgentStateUpdates");
    expect(reads.length).toBeGreaterThanOrEqual(6);
    for (const { body } of reads) {
      expect(body).toMatchObject({
        disableRehydration: true,
        trajectoryVerbosity: "CLIENT_TRAJECTORY_VERBOSITY_FULL",
        initialGeneratorMetadatasPageBounds: EMPTY_METADATA_PAGE_BOUNDS,
        initialExecutorMetadatasPageBounds: EMPTY_METADATA_PAGE_BOUNDS,
      });
    }
  });

  it("enforces empty metadata bounds on large histories, subagents and stop polling while preserving FULL step fields", async () => {
    const hub = await largeHistoryHub();

    // 1. Page through the entire 260-step history and verify identity, turns and FULL-verbosity fields.
    const reader = new AntigravityHistoryReader(hub.rpc, hub.parentId, async () => undefined);
    const pages = [];
    let cursor: string | undefined;
    do {
      const page = await reader.readBefore(cursor);
      pages.push(page);
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    await reader.close();
    expect(pages.length).toBe(6);
    const allEntries = pages.toReversed().flatMap((page) => page.entries);
    expect(allEntries.at(-1)).toMatchObject({
      turnId: `${hub.parentId}:${hub.lastTurnStart}`,
      item: { type: "assistant_message", text: "modified response" },
    });
    expect(allEntries).toContainEqual(
      expect.objectContaining({
        turnId: `${hub.parentId}:${hub.lastTurnStart}`,
        item: expect.objectContaining({
          type: "tool_call",
          callId: "call-view-57",
          name: "view_file",
          detail: expect.objectContaining({
            type: "unknown",
            input: { path: "/workspace/file-57.ts" },
          }),
        }),
      }),
    );
    expect(allEntries).toContainEqual(
      expect.objectContaining({
        item: expect.objectContaining({
          type: "tool_call",
          callId: "call-generic",
          name: "custom_mcp_tool",
          detail: expect.objectContaining({
            type: "unknown",
            input: { query: "keep-args" },
          }),
        }),
      }),
    );
    expect(allEntries).toContainEqual(
      expect.objectContaining({
        item: expect.objectContaining({
          type: "tool_call",
          callId: "call-cmd",
          detail: expect.objectContaining({ type: "shell", output: "full-output" }),
        }),
      }),
    );

    // 2. Open interactive session: triggers initialize, out-of-window loadConfiguration,
    //    live parent observer, and child subagent live observer.
    const session = new AntigravitySession({
      hub: { rpc: hub.rpc, close: async () => undefined },
      handle: { provider: "antigravity", sessionId: hub.parentId },
      config: { provider: "antigravity", cwd: "/workspace", model: "test", modeId: "default" },
      getModels: async () =>
        new AntigravityModels(ModelResponse.parse({ clientModelConfigs: [model] })),
    });
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));
    await session.initialize();
    releases.push(() => session.close());

    await vi.waitFor(() =>
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "provider_subagent",
          event: expect.objectContaining({ type: "upsert", id: hub.childId, status: "completed" }),
        }),
      ),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "provider_subagent",
        event: expect.objectContaining({
          type: "timeline",
          id: hub.childId,
          item: expect.objectContaining({ type: "assistant_message", text: "child answer" }),
        }),
      }),
    );

    // 3. Start a turn and interrupt: verify inherited userConfig & userAgentSpec survived
    //    and stop() polls only -1.
    await session.startTurn("Follow up");
    const sendCall = hub.calls.find(({ method }) => method === "SendUserCascadeMessage");
    expect(sendCall?.body).toMatchObject({
      cascadeConfig: {
        inheritedCascadeSetting: "keep-from-user-config",
        plannerConfig: {
          toolConfig: {
            permissionConfig: {
              effectiveGrants: {
                allow: expect.arrayContaining(["read_file(/inherited-user-grant)"]),
              },
            },
          },
        },
      },
    });
    await session.interrupt();

    const stateCalls = hub.calls.filter(({ method }) => method === "StreamAgentStateUpdates");
    const childCalls = stateCalls.filter(({ body }) => body.conversationId === hub.childId);
    expect(childCalls.length).toBeGreaterThanOrEqual(1);
    const cancelIndex = hub.calls.findIndex(({ method }) => method === "CancelCascadeInvocation");
    const postCancelReads = hub.calls
      .slice(cancelIndex + 1)
      .filter(({ method }) => method === "StreamAgentStateUpdates");
    expect(postCancelReads.length).toBeGreaterThanOrEqual(1);
    for (const { body } of postCancelReads) {
      expect(body.initialStepsPageBounds).toEqual({ startIndex: -1 });
    }
    for (const { body } of stateCalls) {
      expect(body).toMatchObject({
        disableRehydration: true,
        trajectoryVerbosity: "CLIENT_TRAJECTORY_VERBOSITY_FULL",
        initialGeneratorMetadatasPageBounds: EMPTY_METADATA_PAGE_BOUNDS,
        initialExecutorMetadatasPageBounds: EMPTY_METADATA_PAGE_BOUNDS,
      });
    }
  });

  it("reads an active conversation on its existing Hub without owning or stopping it", async () => {
    const runtime = await fixture([user("existing history"), assistant("existing answer")]);
    const { session, hub } = await sessionFor(runtime);
    // This client has no process registry: creating an extra Hub would fail.
    const client = new AntigravityClient({ logger: pino({ enabled: false }) });
    const config = { provider: "antigravity", cwd: "/workspace" };
    const reader = await client.openHistoryReader(session.describePersistence(), config);
    expect((await reader.readBefore()).entries).toHaveLength(2);
    await reader.close();
    const historical = await client.resumeSession(
      session.describePersistence(),
      config,
      undefined,
      { purpose: "history" },
    );
    expect(historical.rpc).toBe(session.rpc);
    await historical.close();
    await client.shutdown();
    expect(hub.close).not.toHaveBeenCalled();
    await session.startTurn("The writer still works");
    expect(runtime.sendCount).toBe(1);
  });
  it("pages bounded native steps and rejects a cursor after identity drift", async () => {
    const runtime = await fixture(
      Array.from({ length: 130 }, (_, index) =>
        index % 2 ? assistant(String(index)) : user(String(index)),
      ),
    );
    const reader = new AntigravityHistoryReader(runtime.rpc, runtime.id, async () => undefined);
    const first = await reader.readBefore();
    expect(first.entries).toHaveLength(50);
    expect(first.entries[0]?.item).toMatchObject({ type: "user_message", text: "80" });
    const second = await reader.readBefore(first.nextCursor!);
    expect(second.entries).toHaveLength(50);
    expect(second.entries[0]?.item).toMatchObject({ text: "30" });
    expect(runtime.calls.every(({ body }) => body.disableRehydration)).toBe(true);
    runtime.steps[80] = user("Replaced");
    await expect(reader.readBefore(first.nextCursor!)).rejects.toThrow("Native history changed");
  });
  it("streams history forward page by page without buffering the entire trajectory", async () => {
    const runtime = await fixture(
      Array.from({ length: 130 }, (_, index) =>
        index % 2 ? assistant(`msg-${index}`) : user(`msg-${index}`),
      ),
    );
    const { session } = await sessionFor(runtime);
    expect(session.supportsHistoryProviderSubagents).toBe(false);
    runtime.calls.length = 0;

    // Stopping after the first yielded event must only fetch the first forward page.
    let firstItem: string | undefined;
    for await (const event of session.streamHistory()) {
      if (event.type === "timeline" && event.item.type === "user_message") {
        firstItem = event.item.text;
        break;
      }
    }
    const pagedCalls = () =>
      runtime.calls.filter(
        ({ body }) =>
          (body.initialStepsPageBounds as { endIndexExclusive?: number } | undefined)
            ?.endIndexExclusive !== undefined,
      );
    expect(firstItem).toBe("msg-0");
    expect(pagedCalls()).toHaveLength(1);
    expect(pagedCalls()[0]?.body).toMatchObject({
      initialStepsPageBounds: { startIndex: 0, endIndexExclusive: 50 },
      initialGeneratorMetadatasPageBounds: EMPTY_METADATA_PAGE_BOUNDS,
      initialExecutorMetadatasPageBounds: EMPTY_METADATA_PAGE_BOUNDS,
    });

    // Full forward replay yields all 130 steps in chronological order.
    runtime.calls.length = 0;
    const texts: string[] = [];
    for await (const event of session.streamHistory()) {
      if (
        event.type === "timeline" &&
        (event.item.type === "user_message" || event.item.type === "assistant_message")
      ) {
        texts.push(event.item.text);
      }
    }
    expect(texts).toHaveLength(130);
    expect(texts[0]).toBe("msg-0");
    expect(texts[129]).toBe("msg-129");
    expect(pagedCalls()).toHaveLength(3);
    for (const { body } of pagedCalls()) {
      expect(body).toMatchObject({
        initialGeneratorMetadatasPageBounds: EMPTY_METADATA_PAGE_BOUNDS,
        initialExecutorMetadatasPageBounds: EMPTY_METADATA_PAGE_BOUNDS,
      });
    }
  });
  it("forks an earlier complete tool boundary while the source is running", async () => {
    const tool: NativeStep = {
      type: "CORTEX_STEP_TYPE_RUN_COMMAND",
      status: "CORTEX_STEP_STATUS_DONE",
      metadata: { modelApiContentId: "tool" },
      runCommand: { commandLine: "pwd", combinedOutput: { full: "/workspace" } },
    };
    const runtime = await fixture([user("first"), tool, assistant("result"), user("next")]);
    runtime.setIdle(false);
    expect(
      await completedBoundary(
        runtime.rpc,
        runtime.id,
        messageId(runtime.snapshot(), 0, runtime.steps[0]!),
      ),
    ).toBe(2);
    await expect(
      completedBoundary(
        runtime.rpc,
        runtime.id,
        messageId(runtime.snapshot(), 3, runtime.steps[3]!),
      ),
    ).rejects.toThrow("earlier completed turn");
  });
  it("reports a failed read instead of replacing history with an empty session", async () => {
    const runtime = await fixture([user("preserve me")]);
    runtime.setPageFailure(true);
    const reader = new AntigravityHistoryReader(runtime.rpc, runtime.id, async () => undefined);
    await expect(reader.readBefore()).rejects.toThrow("History unavailable");
    expect(runtime.calls.every(({ method }) => method === "StreamAgentStateUpdates")).toBe(true);
  });
});

describe("native Antigravity input and runtime", () => {
  it("sends pasted images as ordered Hub media on a turn and an image-only steer", async () => {
    const runtime = await fixture();
    const { session } = await sessionFor(runtime);
    const png = {
      mimeType: "image/png",
      data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    };
    const gif = {
      mimeType: "image/gif",
      data: "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==",
    };
    const turn = await session.startTurn(buildAgentPrompt("Compare", [png, gif]));
    await session.steerActiveTurn(buildAgentPrompt("", [png]), { expectedTurnId: turn.turnId });

    const sends = runtime.calls.filter(({ method }) => method === "SendUserCascadeMessage");
    expect(sends.map(({ body }) => ({ items: body.items, media: body.media }))).toEqual([
      {
        items: [{ text: "Compare" }],
        media: [
          { mimeType: png.mimeType, inlineData: png.data },
          { mimeType: gif.mimeType, inlineData: gif.data },
        ],
      },
      { items: [], media: [{ mimeType: png.mimeType, inlineData: png.data }] },
    ]);
    for (const { body } of sends) expect(body).not.toHaveProperty("images");
  });

  it("settles a sparse fully-idle snapshot without retaining old queued work", async () => {
    const runtime = await fixture();
    const { session } = await sessionFor(runtime);
    const result = session.run("Reply once");
    await vi.waitFor(() => expect(runtime.sendCount).toBe(1));
    runtime.update({
      fullyIdle: false,
      pendingAgentMessagesUpdate: {
        totalLength: 1,
        pendingAgentMessages: [{ id: "native-wakeup" }],
      },
      backgroundTasksUpdate: {
        totalLength: 1,
        indices: [0],
        backgroundTasks: [{ taskSnapshot: { taskId: "native-task" } }],
      },
    });
    await vi.waitFor(() => expect(session.hasPendingWakeup()).toBe(true));
    runtime.steps.push(assistant("Completed"));
    const idle = runtime.snapshot();
    delete idle.pendingAgentMessagesUpdate;
    delete idle.backgroundTasksUpdate;
    runtime.update({
      ...idle,
      fullyIdle: true,
      executableStatus: "CASCADE_RUN_STATUS_IDLE",
      executorLoopStatus: "CASCADE_RUN_STATUS_IDLE",
    });
    await expect(result).resolves.toMatchObject({ finalText: "Completed" });
    expect(session.hasPendingWakeup()).toBe(false);
  });

  it("keeps an accepted steer accepted when clearing the previous question fails", async () => {
    const runtime = await fixture();
    const { session } = await sessionFor(runtime);
    const start = await session.startTurn("Ask a question");
    runtime.steps.push({
      type: "CORTEX_STEP_TYPE_ASK_QUESTION",
      status: "CORTEX_STEP_STATUS_WAITING",
      requestedInteraction: {
        askQuestion: { questions: [{ question: "Choose", options: [{ id: "a", text: "A" }] }] },
      },
    });
    runtime.broadcast();
    await vi.waitFor(() => expect(session.getPendingPermissions()).toHaveLength(1));
    runtime.setInteractionFailure(true);
    await expect(
      session.steerActiveTurn("Use my correction", {
        expectedTurnId: start.turnId,
        clientMessageId: "correction",
        clearPendingPermissions: true,
      }),
    ).resolves.toMatchObject({ status: "accepted" });
    expect(runtime.sendCount).toBe(2);
    expect(session.getPendingPermissions()).toHaveLength(1);
  });

  it("records the effective model when uncertain input is confirmed later", async () => {
    const runtime = await fixture();
    const { session } = await sessionFor(runtime);
    runtime.setFailure("before-accept");
    await expect(session.startTurn("late receipt", { clientMessageId: "late" })).rejects.toThrow();
    runtime.steps.push(user("late receipt", "late"));
    runtime.setIdle(false);
    runtime.complete("Accepted once");
    await vi.waitFor(async () => expect(await session.canStopRuntime()).toBe(true));
    expect(runtime.sendCount).toBe(1);
    expect(session.describePersistence().metadata?.agyPermissionGrants).toEqual([
      "read_file(/workspace)",
    ]);
  });

  it("takes fork configuration from the selected historical turn", async () => {
    const old = user("old");
    old.userInput!.userAgentSpec = sessionSpec(
      {},
      { provider: "antigravity", cwd: "/workspace", systemPrompt: "old source identity" },
    );
    const recent = user("recent");
    recent.userInput!.userAgentSpec = sessionSpec(
      {},
      { provider: "antigravity", cwd: "/workspace", systemPrompt: "recent source identity" },
    );
    const runtime = await fixture([old, assistant("old answer"), recent, assistant("new answer")]);
    const { session } = await sessionFor(runtime);
    const result = await session.forkSpec(messageId(runtime.snapshot(), 0, old), {
      provider: "antigravity",
      cwd: "/workspace",
      systemPrompt: "target identity",
    });
    expect(JSON.stringify(result)).toContain("target identity");
    expect(JSON.stringify(result)).not.toContain("source identity");
    expect(runtime.calls.every(({ method }) => method === "StreamAgentStateUpdates")).toBe(true);
  });

  it("does not finish at a completed tool while the native model loop is still running", async () => {
    const runtime = await fixture();
    const { session } = await sessionFor(runtime);
    const types: string[] = [];
    session.subscribe((event) => types.push(event.type));
    await session.startTurn("run a tool then answer");
    runtime.steps.push({
      type: "CORTEX_STEP_TYPE_RUN_COMMAND",
      status: "CORTEX_STEP_STATUS_DONE",
      runCommand: { commandLine: "pwd" },
    });
    runtime.broadcast();
    await vi.waitFor(() => expect(types).toContain("timeline"));
    expect(types).not.toContain("turn_completed");
    expect(await session.canStopRuntime()).toBe(false);
    runtime.complete("Tool finished, answer ready");
    await vi.waitFor(() => expect(types).toContain("turn_completed"));
  });
  it("treats a repeated accepted client message as a receipt without leaving a phantom turn", async () => {
    const runtime = await fixture([
      user("already sent", "same-input"),
      assistant("already answered"),
    ]);
    const { session } = await sessionFor(runtime);
    const result = await session.run("already sent", { clientMessageId: "same-input" });
    expect(result.canceled).toBe(false);
    expect(runtime.sendCount).toBe(0);
    expect(await session.canStopRuntime()).toBe(true);
  });

  it("completes a turn that recovered from a failed tool", async () => {
    const runtime = await fixture();
    const { session } = await sessionFor(runtime);
    const result = session.run("Recover after the command fails");
    await vi.waitFor(() => expect(runtime.sendCount).toBe(1));
    runtime.steps.push({
      type: "CORTEX_STEP_TYPE_GENERIC",
      status: "CORTEX_STEP_STATUS_ERROR",
      error: { shortError: "First command failed" },
    });
    runtime.complete("Recovered successfully");
    await expect(result).resolves.toMatchObject({ finalText: "Recovered successfully" });
  });

  it("reports a native background wakeup as another foreground turn", async () => {
    const runtime = await fixture();
    const { session } = await sessionFor(runtime);
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));
    const eventTypes = () => events.map((event) => event.type);
    runtime.setIdle(false);
    await vi.waitFor(() => expect(eventTypes()).toContain("turn_started"));
    runtime.complete("Background result");
    await vi.waitFor(() => expect(eventTypes()).toContain("turn_completed"));
  });

  it("streams a turn, accepts steer, and waits for both native inputs before completing", async () => {
    const runtime = await fixture();
    const { session } = await sessionFor(runtime);
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));
    const start = await session.startTurn("first", { clientMessageId: "first" });
    expect(
      await session.steerActiveTurn("correction", {
        expectedTurnId: start.turnId,
        clientMessageId: "second",
      }),
    ).toMatchObject({ status: "accepted" });
    expect(runtime.sendCount).toBe(2);
    expect(await session.canStopRuntime()).toBe(false);
    runtime.complete();
    const completed = () => events.filter((event) => event.type === "turn_completed");
    await vi.waitFor(() => expect(completed()).toHaveLength(1));
    expect(
      events.filter((event) => event.type === "timeline").map((event) => event.item.type),
    ).toEqual(["user_message", "user_message", "assistant_message"]);
    expect(await session.canStopRuntime()).toBe(true);
    runtime.setBackground(true);
    expect(await session.canStopRuntime()).toBe(false);
  });
  it("recognizes an accepted input after the HTTP response is lost without resending it", async () => {
    const runtime = await fixture();
    const { session } = await sessionFor(runtime);
    runtime.setFailure("after-accept");
    await session.startTurn("accepted once", { clientMessageId: "receipt" });
    expect(runtime.sendCount).toBe(1);
    runtime.complete();
    await vi.waitFor(async () => expect(await session.canStopRuntime()).toBe(true));
  });
  it("retains uncertain delivery and blocks blind retry or a false stop confirmation", async () => {
    const runtime = await fixture();
    const { session } = await sessionFor(runtime);
    runtime.setFailure("before-accept");
    await expect(session.startTurn("uncertain", { clientMessageId: "unknown" })).rejects.toThrow();
    await expect(session.startTurn("uncertain", { clientMessageId: "unknown" })).rejects.toThrow(
      "unresolved",
    );
    await expect(session.interrupt()).rejects.toThrow("unresolved");
    expect(runtime.sendCount).toBe(1);
    expect(await session.canStopRuntime()).toBe(false);
  });
  it("serializes Stop behind an in-flight send", async () => {
    const runtime = await fixture();
    const { session } = await sessionFor(runtime);
    let release!: () => void;
    runtime.holdSend(
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );
    const sending = session.startTurn("pending");
    await vi.waitFor(() => expect(runtime.sendCount).toBe(1));
    const stopping = session.interrupt();
    expect(runtime.calls.some(({ method }) => method === "CancelCascadeInvocation")).toBe(false);
    release();
    await sending;
    await stopping;
    expect(
      runtime.calls.findLastIndex(({ method }) => method === "CancelCascadeInvocation"),
    ).toBeGreaterThan(runtime.calls.findIndex(({ method }) => method === "SendUserCascadeMessage"));
  });
  it("reconciles stale pending wakeups when foreground goes idle with background work still active", async () => {
    const runtime = await fixture();
    const { session } = await sessionFor(runtime);
    const result = session.run("Launch background work");
    await vi.waitFor(() => expect(runtime.sendCount).toBe(1));
    runtime.update({
      fullyIdle: false,
      pendingAgentMessagesUpdate: {
        totalLength: 1,
        pendingAgentMessages: [{ id: "native-wakeup" }],
      },
      backgroundTasksUpdate: {
        totalLength: 1,
        indices: [0],
        backgroundTasks: [{ taskSnapshot: { taskId: "bg-task" } }],
      },
    });
    await vi.waitFor(() => expect(session.hasPendingWakeup()).toBe(true));
    runtime.steps.push(assistant("Running in background"));
    const snapshot = runtime.snapshot();
    delete snapshot.pendingAgentMessagesUpdate;
    runtime.update({
      ...snapshot,
      fullyIdle: false,
      executableStatus: "CASCADE_RUN_STATUS_IDLE",
      executorLoopStatus: "CASCADE_RUN_STATUS_IDLE",
      backgroundTasksUpdate: {
        totalLength: 1,
        indices: [0],
        backgroundTasks: [{ taskSnapshot: { taskId: "bg-task" } }],
      },
    });
    await expect(result).resolves.toMatchObject({ finalText: "Running in background" });
    expect(session.hasPendingWakeup()).toBe(true);
  });

  it("reconciles a non-terminal step that slid out of the 50-step stream window", async () => {
    const runtime = await fixture();
    const { session } = await sessionFor(runtime);
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));
    const result = session.run("Install workspace dependencies");
    await vi.waitFor(() => expect(runtime.sendCount).toBe(1));

    const bgStepIndex = runtime.steps.length;
    runtime.steps.push({
      type: "CORTEX_STEP_TYPE_GENERIC",
      status: "CORTEX_STEP_STATUS_RUNNING",
      metadata: {
        createdAt: new Date().toISOString(),
        toolCall: {
          id: "call-install",
          name: "run_command",
          argumentsJson: '{"CommandLine":"npm install"}',
        },
      },
      taskDetails: { id: "conv/task-install" },
    });
    runtime.broadcast();
    await vi.waitFor(() =>
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "timeline",
          item: expect.objectContaining({
            type: "tool_call",
            callId: "call-install",
            status: "running",
          }),
        }),
      ),
    );

    // Push >50 more steps so bgStepIndex slides outside the 50-step live tail window.
    for (let i = 0; i < 62; i++) {
      runtime.steps.push({
        type: "CORTEX_STEP_TYPE_GENERIC",
        status: "CORTEX_STEP_STATUS_DONE",
        metadata: {
          createdAt: new Date().toISOString(),
          toolCall: { id: `call-mid-${i}`, name: "read_file", argumentsJson: "{}" },
        },
      });
    }
    runtime.broadcast();

    // The background step now finishes on the Hub, outside the 50-step live window.
    runtime.steps[bgStepIndex] = {
      ...runtime.steps[bgStepIndex]!,
      status: "CORTEX_STEP_STATUS_DONE",
    };
    runtime.complete("Install and follow-up work finished");

    await expect(result).resolves.toMatchObject({
      finalText: "Install and follow-up work finished",
    });
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "timeline",
        item: expect.objectContaining({
          type: "tool_call",
          callId: "call-install",
          status: "completed",
        }),
      }),
    );
    expect(await session.canStopRuntime()).toBe(true);
  });

  it("finishes foreground turn while a background tool step stays running and reconciles it after completion", async () => {
    const runtime = await fixture();
    const { session } = await sessionFor(runtime);
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));
    const result = session.run("Start a long background command");
    await vi.waitFor(() => expect(runtime.sendCount).toBe(1));

    const bgStepIndex = runtime.steps.length;
    runtime.steps.push({
      type: "CORTEX_STEP_TYPE_GENERIC",
      status: "CORTEX_STEP_STATUS_RUNNING",
      metadata: {
        createdAt: new Date().toISOString(),
        toolCall: {
          id: "call-bg",
          name: "run_command",
          argumentsJson: '{"CommandLine":"sleep 60"}',
        },
      },
      taskDetails: { id: "bg-task-live" },
    });
    runtime.steps.push(assistant("Started in background"));
    runtime.update({
      ...runtime.snapshot(),
      fullyIdle: false,
      executableStatus: "CASCADE_RUN_STATUS_IDLE",
      executorLoopStatus: "CASCADE_RUN_STATUS_IDLE",
      backgroundTasksUpdate: {
        totalLength: 1,
        indices: [0],
        backgroundTasks: [{ taskSnapshot: { taskId: "bg-task-live", toolName: "run_command" } }],
      },
    });

    await expect(result).resolves.toMatchObject({ finalText: "Started in background" });
    expect(session.hasPendingWakeup()).toBe(true);

    // Push >50 steps so the background step slides out of the 50-step window before finishing.
    for (let i = 0; i < 55; i++) {
      runtime.steps.push({
        type: "CORTEX_STEP_TYPE_GENERIC",
        status: "CORTEX_STEP_STATUS_DONE",
        metadata: { createdAt: new Date().toISOString() },
      });
    }
    runtime.steps[bgStepIndex] = {
      ...runtime.steps[bgStepIndex]!,
      status: "CORTEX_STEP_STATUS_DONE",
    };
    const doneSnapshot = runtime.snapshot();
    delete doneSnapshot.backgroundTasksUpdate;
    runtime.update({
      ...doneSnapshot,
      fullyIdle: true,
      executableStatus: "CASCADE_RUN_STATUS_IDLE",
      executorLoopStatus: "CASCADE_RUN_STATUS_IDLE",
    });

    await vi.waitFor(() =>
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "timeline",
          item: expect.objectContaining({
            type: "tool_call",
            callId: "call-bg",
            status: "completed",
          }),
        }),
      ),
    );
    expect(session.hasPendingWakeup()).toBe(false);
  });

  it("does not complete a turn when a reconciled non-background step is genuinely still running", async () => {
    const runtime = await fixture();
    const { session } = await sessionFor(runtime);
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));
    await session.startTurn("Wait for foreground tool");

    const stepIndex = runtime.steps.length;
    runtime.steps.push({
      type: "CORTEX_STEP_TYPE_GENERIC",
      status: "CORTEX_STEP_STATUS_RUNNING",
      metadata: {
        createdAt: new Date().toISOString(),
        toolCall: { id: "call-fg", name: "run_command", argumentsJson: "{}" },
      },
    });
    runtime.update({
      ...runtime.snapshot(),
      fullyIdle: false,
      executableStatus: "CASCADE_RUN_STATUS_IDLE",
      executorLoopStatus: "CASCADE_RUN_STATUS_IDLE",
    });

    const hasStepRead = () =>
      runtime.calls.some(
        ({ method, body }) =>
          method === "StreamAgentStateUpdates" &&
          body.initialStepsPageBounds?.startIndex === stepIndex,
      );
    const hasTurnCompleted = () => events.some((event) => event.type === "turn_completed");
    await vi.waitFor(() => expect(hasStepRead()).toBe(true));
    expect(hasTurnCompleted()).toBe(false);

    runtime.steps[stepIndex] = {
      ...runtime.steps[stepIndex]!,
      status: "CORTEX_STEP_STATUS_DONE",
    };
    runtime.complete("Done now");
    await vi.waitFor(() => expect(hasTurnCompleted()).toBe(true));
  });

  it("retries out-of-window step reconciliation after a transient snapshot failure", async () => {
    const runtime = await fixture();
    const { session } = await sessionFor(runtime);
    const result = session.run("Transient read error");
    await vi.waitFor(() => expect(runtime.sendCount).toBe(1));

    const bgStepIndex = runtime.steps.length;
    runtime.steps.push({
      type: "CORTEX_STEP_TYPE_GENERIC",
      status: "CORTEX_STEP_STATUS_RUNNING",
      metadata: {
        createdAt: new Date().toISOString(),
        toolCall: { id: "call-retry", name: "run_command", argumentsJson: "{}" },
      },
    });
    runtime.broadcast();
    for (let i = 0; i < 55; i++) {
      runtime.steps.push({
        type: "CORTEX_STEP_TYPE_GENERIC",
        status: "CORTEX_STEP_STATUS_DONE",
        metadata: { createdAt: new Date().toISOString() },
      });
    }
    runtime.broadcast();
    runtime.steps[bgStepIndex] = {
      ...runtime.steps[bgStepIndex]!,
      status: "CORTEX_STEP_STATUS_DONE",
    };

    const hasStepRead = () =>
      runtime.calls.some(
        ({ method, body }) =>
          method === "StreamAgentStateUpdates" &&
          body.initialStepsPageBounds?.startIndex === bgStepIndex,
      );
    runtime.setPageFailure(true);
    runtime.complete("Recovered after retry");
    await vi.waitFor(() => expect(hasStepRead()).toBe(true));
    runtime.setPageFailure(false);

    await expect(result).resolves.toMatchObject({ finalText: "Recovered after retry" });
  });

  it("keeps writer ownership after close fails and rejects a replacement writer", async () => {
    const runtime = await fixture();
    const { session, hub } = await sessionFor(runtime);
    hub.close.mockRejectedValueOnce(new Error("kill timeout"));
    await expect(session.close()).rejects.toThrow("kill timeout");
    const other = new AntigravitySession({
      hub,
      handle: session.describePersistence(),
      config: { provider: "antigravity", cwd: "/workspace" },
      getModels: async () =>
        new AntigravityModels(ModelResponse.parse({ clientModelConfigs: [model] })),
    });
    await expect(other.initialize()).rejects.toThrow("already has a Paseo writer");
    await session.close();
  });
});

async function multiConversationHub(
  options: { failForkHistory?: boolean; dropForkResponse?: boolean } = {},
) {
  const conversations = new Map<
    string,
    {
      trajectoryId: string;
      steps: NativeStep[];
      backgroundTasksUpdate?: NativeState["backgroundTasksUpdate"];
    }
  >();
  const parents = new Map<
    string,
    { conversationId: string; trajectoryId: string; stepIndex: number; referenceType: string }
  >();
  const subscriptions = new Map<string, Set<ServerResponse>>();
  const abort = new AbortController();
  const frame = (res: ServerResponse, value: unknown) => {
    const data = Buffer.from(JSON.stringify(value)),
      prefix = Buffer.alloc(5);
    prefix.writeUInt32BE(data.length, 1);
    res.write(prefix);
    res.write(data);
  };
  const snapshot = (
    id: string,
    bounds?: { startIndex: number; endIndexExclusive?: number },
  ): NativeState => {
    const conv = conversations.get(id)!;
    const start = bounds
      ? Math.max(
          0,
          bounds.startIndex < 0 ? conv.steps.length + bounds.startIndex : bounds.startIndex,
        )
      : Math.max(0, conv.steps.length - 50);
    const end = bounds?.endIndexExclusive ?? conv.steps.length;
    const page = conv.steps.slice(start, end);
    return {
      conversationId: id,
      trajectoryId: conv.trajectoryId,
      status: "CASCADE_RUN_STATUS_IDLE",
      executableStatus: "CASCADE_RUN_STATUS_IDLE",
      executorLoopStatus: "CASCADE_RUN_STATUS_IDLE",
      fullyIdle: !conv.backgroundTasksUpdate?.totalLength,
      backgroundTasksUpdate: conv.backgroundTasksUpdate,
      mainTrajectoryUpdate: {
        parentReferences: parents.has(id) ? [parents.get(id)!] : [],
        stepsUpdate: {
          indices: page.map((_, offset) => start + offset),
          steps: page,
          totalLength: conv.steps.length,
        },
      },
      turnsUpdate: {
        turns: conv.steps.flatMap((step, index) =>
          step.userInput ? [{ index, startStepIndex: index }] : [],
        ),
        totalLength: conv.steps.filter((step) => step.userInput).length,
      },
    };
  };
  const startCascade = (body: Record<string, unknown>, res: ServerResponse) => {
    const cascadeId = z.string().optional().parse(body.cascadeId) ?? randomUUID();
    if (conversations.has(cascadeId)) {
      res.writeHead(409);
      res.end(JSON.stringify({ message: "conversation already exists" }));
      return;
    }
    const base = z
      .object({
        forkFrom: z.object({
          cascadeId: z.string(),
          stepIndex: z.number(),
          referenceType: z.string(),
        }),
      })
      .optional()
      .parse(body.baseTrajectoryIdentifier);
    let steps: NativeStep[] = [];
    if (base) {
      const from = base.forkFrom;
      const source = conversations.get(from.cascadeId)!;
      steps = structuredClone(source.steps.slice(0, from.stepIndex + 1));
      steps.push({ type: "CORTEX_STEP_TYPE_SYSTEM_MESSAGE", status: "CORTEX_STEP_STATUS_DONE" });
      const origin = source.steps[from.stepIndex]?.metadata?.sourceTrajectoryStepInfo;
      parents.set(cascadeId, {
        conversationId: origin?.cascadeId ?? from.cascadeId,
        trajectoryId: origin?.trajectoryId ?? source.trajectoryId,
        stepIndex: origin?.stepIndex ?? from.stepIndex,
        referenceType: from.referenceType,
      });
    }
    conversations.set(cascadeId, { trajectoryId: randomUUID(), steps });
    if (base && options.dropForkResponse) {
      res.destroy();
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ cascadeId }));
  };
  const handleRequest = async (
    req: Parameters<Parameters<typeof createServer>[0]>[0],
    res: ServerResponse,
  ) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const buffer = Buffer.concat(chunks);
    const streaming = req.headers["content-type"] === "application/connect+json";
    const body = z
      .record(z.string(), z.unknown())
      .parse(JSON.parse(buffer.subarray(streaming ? 5 : 0).toString()));
    const method = req.url!.split("/").at(-1)!;
    if (method === "StartCascade") return startCascade(body, res);
    if (method === "GetMendelFlags") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{}");
      return;
    }
    if (method === "GetCascadeModelConfigData") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ clientModelConfigs: [model] }));
      return;
    }
    if (method === "StreamAgentStateUpdates") {
      const id = z.string().parse(body.conversationId);
      if (options.failForkHistory && parents.has(id)) {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ message: "Fork history unavailable" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/connect+json" });
      frame(res, {
        update: snapshot(
          id,
          body.initialStepsPageBounds as
            | { startIndex: number; endIndexExclusive?: number }
            | undefined,
        ),
      });
      let subs = subscriptions.get(id);
      if (!subs) {
        subs = new Set();
        subscriptions.set(id, subs);
      }
      subs.add(res);
      res.once("close", () => subs?.delete(res));
      return;
    }
    if (method === "SendUserCascadeMessage") {
      const id = z.string().parse(body.cascadeId);
      const items = z.array(z.object({ text: z.string() })).parse(body.items ?? []);
      const clientMessageId = z.string().optional().parse(body.clientMessageId);
      const conv = conversations.get(id)!;
      conv.steps.push(
        user(items.map((item) => item.text).join("\n"), clientMessageId),
        assistant("Reply on " + id),
      );
      for (const sub of subscriptions.get(id) ?? []) frame(sub, { update: snapshot(id) });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{}");
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end("{}");
  };
  const server = createServer((req, res) => {
    void handleRequest(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No multi-hub port");
  const rpc = new AntigravityRpc({ port: address.port, token: "test", signal: abort.signal });
  let closed = false;
  const close = vi.fn(async () => {
    if (closed) return;
    closed = true;
    abort.abort();
    for (const subs of subscriptions.values()) for (const res of subs) res.destroy();
    server.closeAllConnections();
    if (!server.listening) return;
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  });
  releases.push(close);
  return { rpc, signal: abort.signal, abort, close, conversations };
}

function modelCatalog() {
  return {
    clientModelConfigs: [
      {
        modelId: "gemini-4-neon-xhigh",
        label: "Gemini 4 Neon (XHigh)",
        modelOrAlias: { model: 37 },
      },
      {
        modelId: "gemini-4-neon-high",
        label: "Gemini 4 Neon (High)",
        modelOrAlias: { model: 42 },
        supportedMimeTypes: { "image/png": true, "audio/mp3": false },
      },
      { modelId: "gemini-4-neon-low", label: "Gemini 4 Neon (Low)", modelOrAlias: { model: 23 } },
      { modelId: "gemini-4-neon-medium", label: "Gemini 4 Neon (Medium)", disabled: true },
      {
        modelId: "claude-opus-5-5-medium",
        label: "Claude Opus 5.5 (Medium)",
        modelOrAlias: { model: 94 },
      },
      {
        modelId: "claude-opus-5-5-low",
        label: "Claude Opus 5.5 (Low)",
        modelOrAlias: { model: 95 },
      },
      { ...model, modelId: "special-high", label: "Special (Preview)" },
    ],
    groupedModels: {
      "claude-opus-5-5": {
        displayName: "Claude Opus 5.5",
        supportedThinkingLevels: [
          { thinkingSuffix: "low", thinkingDisplayName: "Low" },
          { thinkingSuffix: "medium", thinkingDisplayName: "Medium" },
        ],
      },
      "gemini-4-neon": {
        displayName: "Gemini 4 Neon",
        supportedThinkingLevels: [
          { thinkingSuffix: "low", thinkingDisplayName: "Low" },
          { thinkingSuffix: "medium", thinkingDisplayName: "Medium" },
          { thinkingSuffix: "high", thinkingDisplayName: "High" },
          { thinkingSuffix: "xhigh", thinkingDisplayName: "Extra High" },
        ],
      },
    },
    defaultOverrideModelConfig: { modelOrAlias: { model: 42 } },
  };
}

describe("shared native Antigravity Hub", () => {
  it("keeps ungrouped models intact even when their names and IDs look like variants", () => {
    const clientModelConfigs = [
      { modelId: "example-high", label: "Example (High)" },
      { modelId: "example-low", label: "Example (Low)" },
    ];
    const catalog = new AntigravityModels(ModelResponse.parse({ clientModelConfigs }));
    expect(catalog.models.map((entry) => entry.id)).toEqual(["example-high", "example-low"]);
    expect(catalog.models[0].thinkingOptions).toBeUndefined();
  });

  it("resolves deprecatedModelReplacements including orchestrator presets and thinking variants", () => {
    const catalog = new AntigravityModels(
      ModelResponse.parse({
        ...modelCatalog(),
        clientModelConfigs: [
          ...modelCatalog().clientModelConfigs,
          {
            modelId: "gemini-pro-orchestrator-neon",
            label: "Orchestrator (Neon)",
            modelOrAlias: { model: "PRESET" },
          },
        ],
        deprecatedModelReplacements: {
          "gemini-pro-orchestrator-g1-pro": { newModelId: "gemini-pro-orchestrator-neon" },
          "legacy-neon-deep": { newModelId: "gemini-4-neon-xhigh" },
          "missing-model": { newModelId: "does-not-exist" },
          "cycle-a": { newModelId: "cycle-b" },
          "cycle-b": { newModelId: "cycle-a" },
        },
      }),
      {
        orchestrators: ["gemini-4-neon"],
        executors: ["claude-opus-5-5"],
      },
    );

    expect(catalog.models.map((entry) => entry.id)).toEqual([
      "gemini-4-neon",
      "claude-opus-5-5",
      "special-high",
    ]);
    expect(catalog.draftControls({ model: "gemini-pro-orchestrator-g1-pro" }).options).toEqual({
      orchestrator: true,
    });
    expect(catalog.select({ model: "gemini-pro-orchestrator-g1-pro" })).toMatchObject({
      model: "gemini-4-neon",
      thinkingOptionId: "high",
      executor: { modelId: "claude-opus-5-5-medium" },
    });
    expect(catalog.select({ model: "legacy-neon-deep" })).toMatchObject({
      model: "gemini-4-neon",
      thinkingOptionId: "xhigh",
      native: { modelId: "gemini-4-neon-xhigh" },
    });
    expect(() => catalog.select({ model: "missing-model" })).toThrow("missing-model");
    expect(() => catalog.select({ model: "cycle-a" })).toThrow("cycle-a");
  });

  it("loads the model catalog even when GetMendelFlags fails or returns invalid orchestrator roles", async () => {
    const rpc = await startMockRpcServer(async ({ method, res }) => {
      if (method === "GetCascadeModelConfigData") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(modelCatalog()));
        return;
      }
      if (method === "GetMendelFlags") {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ code: "internal", message: "flags unavailable" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{}");
    });
    const client = new AntigravityClient({
      logger: pino({ enabled: false }),
      openHub: async () => ({ rpc, close: async () => undefined }),
    });
    releases.push(() => client.shutdown());

    const catalog = await client.fetchCatalog({ scope: "global" });
    expect(catalog.models.map((entry) => entry.id)).toEqual([
      "gemini-4-neon",
      "claude-opus-5-5",
      "special-high",
    ]);
  });

  it("inspects the installed agy CLI version through createCliInstallation", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "paseo-agy-install-"));
    releases.push(() => rm(dir, { recursive: true, force: true }));
    const fakeCli = path.join(dir, "agy.cjs");
    await writeFile(
      fakeCli,
      `if (process.argv.includes("--version")) { console.log("1.6.4"); process.exit(0); }\n`,
    );
    const client = new AntigravityClient({
      logger: pino({ enabled: false }),
      runtimeSettings: { command: { mode: "replace", argv: [process.execPath, fakeCli] } },
    });
    releases.push(() => client.shutdown());

    const inspected = await client.installation.inspect({
      signal: AbortSignal.timeout(5_000),
    });
    expect(inspected).toEqual({ status: "installed", version: "1.6.4" });
  });

  it("groups native effort variants and keeps the Hub default and enabled choices per model", async () => {
    const hub = await fixture([], modelCatalog());
    const client = new AntigravityClient({
      logger: pino({ enabled: false }),
      openHub: async () => ({ rpc: hub.rpc, close: async () => undefined }),
    });
    releases.push(() => client.shutdown());
    const catalog = await client.fetchCatalog({ scope: "workspace", cwd: "/workspace" });
    expect(catalog.models).toMatchObject([
      {
        id: "gemini-4-neon",
        label: "Gemini 4 Neon",
        isDefault: true,
        metadata: { supportedMimeTypes: ["image/png"] },
        aliases: ["gemini-4-neon-low", "gemini-4-neon-high", "gemini-4-neon-xhigh"],
        defaultThinkingOptionId: "high",
        thinkingOptions: [
          { id: "low" },
          { id: "high", isDefault: true },
          { id: "xhigh", label: "Extra High" },
        ],
      },
      {
        id: "claude-opus-5-5",
        label: "Claude Opus 5.5",
        isDefault: false,
        defaultThinkingOptionId: "medium",
        thinkingOptions: [{ id: "low" }, { id: "medium", isDefault: true }],
      },
      { id: "special-high", label: "Special (Preview)" },
    ]);
  });

  it("uses Hub-only levels, preserves flat references and rejects retired choices without sending", async () => {
    const catalog = {
      clientModelConfigs: [
        { modelId: "gemini-next-test-slow", label: "Slow", modelOrAlias: { model: 61 } },
        { modelId: "gemini-next-test-quick", label: "Quick", modelOrAlias: { model: 62 } },
      ],
      groupedModels: {
        "gemini-next-test": {
          displayName: "Gemini Next Test",
          defaultThinkingSuffix: "quick",
          supportedThinkingLevels: [
            { thinkingSuffix: "slow", thinkingDisplayName: "Deep" },
            { thinkingSuffix: "quick", thinkingDisplayName: "Quick" },
          ],
        },
      },
    };
    const hub = await fixture([], catalog);
    const client = new AntigravityClient({
      logger: pino({ enabled: false }),
      openHub: async () => ({ rpc: hub.rpc, close: async () => undefined }),
    });
    releases.push(() => client.shutdown());
    const config = { provider: "antigravity", cwd: "/workspace", model: "gemini-next-test" };
    const handle = { provider: "antigravity", sessionId: hub.id };
    const session = await client.resumeSession(handle, config);
    expect(await session.getRuntimeInfo()).toMatchObject({
      model: config.model,
      thinkingOptionId: "quick",
    });
    await session.setModel("gemini-next-test-slow");
    expect(await session.getRuntimeInfo()).toMatchObject({
      model: config.model,
      thinkingOptionId: "slow",
    });
    catalog.clientModelConfigs.shift();
    await client.fetchCatalog({ scope: "workspace", cwd: config.cwd });
    await expect(session.startTurn("Rejected")).rejects.toThrow("slow");
    expect(hub.sendCount).toBe(0);
    await session.setThinkingOption("quick");
    await session.startTurn("Retry");
    expect(hub.calls.find(({ method }) => method === "SendUserCascadeMessage")?.body).toMatchObject(
      { customAgentSpec: { builtinAgent: { model: 62 } } },
    );
    hub.complete();
  });

  it("takes roles from the Hub independently of effort grouping and clears a resumed executor", async () => {
    const planner = { ...model, modelId: "planner", label: "Planner" };
    const worker = { modelId: "worker", label: "Worker", modelOrAlias: { model: 12 } };
    const hub = await fixture(
      [],
      { clientModelConfigs: [planner, worker] },
      {
        orchestrators: ["planner"],
        executors: ["worker"],
      },
    );
    const client = new AntigravityClient({
      logger: pino({ enabled: false }),
      openHub: async () => ({ rpc: hub.rpc, close: async () => undefined }),
    });
    releases.push(() => client.shutdown());
    const config = { provider: "antigravity", cwd: "/workspace", model: "planner" };
    const controls = await client.listControls({
      ...config,
      providerOptions: { orchestrator: true },
    });
    expect(controls.controls.map((control) => control.key)).toEqual([
      "orchestrator",
      "executionModel",
    ]);
    const catalog = new AntigravityModels(
      ModelResponse.parse({ clientModelConfigs: [planner, worker] }),
    );
    expect(catalog.draftControls(config).controls).toEqual([]);
    const base = {
      builtinAgent: {
        defaultAgent: { planExecute: true },
        cascadeConfig: { plannerConfig: { planExecuteConfig: { executionModel: 12 } } },
      },
    };
    const direct = sessionSpec(base, config, undefined, [], catalog.select(config));
    expect(direct).toMatchObject({ builtinAgent: { defaultAgent: { planExecute: false } } });
    expect(JSON.stringify(direct)).not.toContain("planExecuteConfig");
  });

  it("maps native planner and executor roles, independent efforts and the switch through turns and steers", async () => {
    const catalog = modelCatalog();
    const hub = await fixture(
      [],
      {
        ...catalog,
        clientModelConfigs: [
          ...catalog.clientModelConfigs,
          {
            modelId: "gemini-pro-orchestrator-neon",
            label: "Orchestrator (Neon)",
            modelOrAlias: { model: "PRESET" },
          },
          {
            modelId: "gemini-pro-orchestrator-argon",
            label: "Orchestrator (Argon)",
            modelOrAlias: { model: "ARGON" },
          },
        ],
      },
      {
        orchestrators: ["gemini-4-neon", "claude-opus-5-5", "unknown-planner"],
        executors: ["missing-executor", "gemini-4-neon", "claude-opus-5-5"],
      },
    );
    const client = new AntigravityClient({
      logger: pino({ enabled: false }),
      openHub: async () => ({ rpc: hub.rpc, close: async () => undefined }),
    });
    releases.push(() => client.shutdown());
    const config = { provider: "antigravity", cwd: "/workspace", model: "gemini-4-neon" };
    const { models } = await client.fetchCatalog({ scope: "workspace", cwd: config.cwd });
    expect(models.map((entry) => entry.id)).toEqual([
      "gemini-4-neon",
      "claude-opus-5-5",
      "special-high",
      "gemini-pro-orchestrator-argon",
    ]);
    expect(await client.listControls(config)).toMatchObject({
      controls: [{ type: "toggle", key: "orchestrator", label: "Orchestrator" }],
      options: { orchestrator: false },
    });
    expect(
      await client.listControls({
        ...config,
        model: "special-high",
        providerOptions: { orchestrator: true, executionModel: "gemini-4-neon" },
      }),
    ).toEqual({ controls: [], options: {} });
    expect(hub.calls.map(({ method }) => method)).toEqual([
      "GetCascadeModelConfigData",
      "GetMendelFlags",
    ]);
    const session = await client.resumeSession(
      { provider: "antigravity", sessionId: hub.id },
      { ...config, model: "gemini-pro-orchestrator-neon" },
    );
    expect(session.openOptionsPatch).toEqual({ orchestrator: true });
    expect(session.controls).toMatchObject([
      { key: "orchestrator" },
      {
        key: "executionModel",
        choices: [{ value: "gemini-4-neon" }, { value: "claude-opus-5-5" }],
      },
      {
        key: "executionEffort.gemini-4-neon",
        choices: [{ value: "low" }, { value: "high" }, { value: "xhigh" }],
      },
    ]);
    const changes: AgentStreamEvent[] = [];
    const stop = session.subscribe((event) => changes.push(event));
    await session.setModel(config.model);
    stop();
    expect(changes).toContainEqual({
      type: "options_changed",
      provider: "antigravity",
      patch: { orchestrator: true },
    });
    await session.applyOptions({ "executionEffort.gemini-4-neon": "low" });
    await session.setThinkingOption("xhigh");
    expect(await session.getRuntimeInfo()).toMatchObject({
      model: config.model,
      thinkingOptionId: "xhigh",
    });
    const turn = await session.startTurn("Start");
    await session.applyOptions({ executionModel: "claude-opus-5-5" });
    expect(session.controls?.[2]).toMatchObject({
      key: "executionEffort.claude-opus-5-5",
      defaultValue: "medium",
      choices: [{ value: "low" }, { value: "medium" }],
    });
    await expect(
      session.applyOptions({ "executionEffort.claude-opus-5-5": "xhigh" }),
    ).rejects.toThrow("xhigh");
    await expect(session.applyOptions({ executionModel: "special-high" })).rejects.toThrow(
      "executor",
    );
    await session.steerActiveTurn("New executor", { expectedTurnId: turn.turnId });
    await session.setModel("claude-opus-5-5");
    await session.applyOptions({
      executionModel: "gemini-4-neon",
      "executionEffort.gemini-4-neon": "high",
    });
    await session.steerActiveTurn("New planner", { expectedTurnId: turn.turnId });
    await session.applyOptions({ orchestrator: false });
    expect(session.controls).toMatchObject([{ key: "orchestrator" }]);
    await session.steerActiveTurn("Direct", { expectedTurnId: turn.turnId });
    await session.setModel("special-high");
    expect(session.controls).toEqual([]);
    await expect(session.applyOptions({ orchestrator: true })).rejects.toThrow("Orchestrator");
    const sent = hub.calls
      .filter(({ method }) => method === "SendUserCascadeMessage")
      .map(({ body }) => body);
    const expected = [
      [37, 23],
      [37, 94],
      [94, 42],
      [94, null],
    ];
    expect(sent).toMatchObject(
      expected.map(([planModel, executionModel]) => {
        const plannerConfig = {
          planModel,
          ...(executionModel ? { planExecuteConfig: { executionModel } } : {}),
        };
        return {
          customAgentSpec: {
            builtinAgent: {
              defaultAgent: { planExecute: !!executionModel },
              model: planModel,
              cascadeConfig: { plannerConfig },
            },
          },
          cascadeConfig: { plannerConfig },
        };
      }),
    );
    expect(JSON.stringify(sent.at(-1))).not.toContain("planExecuteConfig");
    hub.complete();
  });

  it("recovers an existing Hub title from the initial subscription snapshot before any reply", async () => {
    const hub = await fixture([user("First message")]);
    const client = new AntigravityClient({
      logger: pino({ enabled: false }),
      openHub: async () => ({ rpc: hub.rpc, close: async () => undefined }),
    });
    releases.push(() => client.shutdown());
    const result = await client.recoverSessionTitle({
      config: { cwd: "/workspace", provider: "antigravity" },
      handle: { sessionId: hub.id, provider: "antigravity" },
      context: {},
      signal: AbortSignal.timeout(5000),
      hasReply: false,
      acceptsPrompt: (prompt) => prompt === "First message",
    });
    expect(result).toEqual({ title: "Native title", pending: true });
    expect(hub.calls.map((call) => call.method)).toEqual([
      "StreamAgentStateUpdates",
      "JetboxSubscribeToSummaries",
    ]);
  });

  it("lists unsupported native commands without starting a Hub or creating a conversation", async () => {
    const openHub = vi.fn(async () => multiConversationHub());
    const client = new AntigravityClient({ logger: pino({ enabled: false }), openHub });
    releases.push(() => client.shutdown());
    await expect(client.listCommands()).resolves.toEqual([]);
    expect(openHub).not.toHaveBeenCalled();
    const { session } = await sessionFor(await fixture());
    await expect(session.listCommands()).resolves.toEqual([]);
  });

  it("forks a finished reply while its scheduler stays on the source only", async () => {
    const hub = await multiConversationHub();
    const client = new AntigravityClient({
      logger: pino({ enabled: false }),
      openHub: async () => hub,
    });
    releases.push(() => client.shutdown());
    const config = { provider: "antigravity", cwd: "/workspace", model: "test" };
    const source = await client.createSession(config);
    const conversation = hub.conversations.get(source.id)!;
    const command: NativeStep = {
      type: "CORTEX_STEP_TYPE_GENERIC",
      status: "CORTEX_STEP_STATUS_RUNNING",
      metadata: { toolCall: { id: "schedule-call", name: "run_command" } },
      taskDetails: { id: "scheduler" },
    };
    conversation.steps.push(user("Launch scheduler"), command, assistant("Started"));
    const reader = await client.openHistoryReader(source.describePersistence(), config);
    const page = await reader.readBefore();
    await reader.close();
    const fork = () =>
      client.forkSession(source, {
        boundaryMessageId: page.entries.at(-1)!.providerMessageId!,
        targetConfig: config,
      });
    conversation.backgroundTasksUpdate = {
      indices: [0],
      backgroundTasks: [{ taskSnapshot: { taskId: "unrelated" } }],
      totalLength: 1,
    };
    await expect(fork()).rejects.toThrow("not complete");
    conversation.backgroundTasksUpdate.backgroundTasks = [
      { taskSnapshot: { taskId: "scheduler", toolName: "run_command" } },
    ];
    const branch = await fork();
    await expect(branch.run("Another topic")).resolves.toMatchObject({
      finalText: "Reply on " + branch.id,
    });
    expect(await branch.canStopRuntime()).toBe(true);
    expect(await source.canStopRuntime()).toBe(false);
    expect(conversation.steps).toHaveLength(3);
    expect(command.status).toBe("CORTEX_STEP_STATUS_RUNNING");
    await expect(
      source.revertConversation({ messageId: page.entries[0]!.providerMessageId! }),
    ).rejects.toThrow("Fork");
  });

  it("reports the created native identity when opening a fork fails and keeps its source usable", async () => {
    const hub = await multiConversationHub({ failForkHistory: true });
    const client = new AntigravityClient({
      logger: pino({ enabled: false }),
      openHub: async () => hub,
    });
    releases.push(() => client.shutdown());
    const config = { provider: "antigravity", cwd: "/workspace", model: "test" };
    const source = await client.createSession(config);
    await source.run("Base turn");
    const reader = await client.openHistoryReader(source.describePersistence(), config);
    const page = await reader.readBefore();
    await reader.close();
    const boundary = page.entries.find((entry) => entry.item.type === "assistant_message")!;
    const result = client.forkSession(source, {
      boundaryMessageId: boundary.providerMessageId!,
      targetConfig: config,
    });
    await expect(result).rejects.toThrow("Fork history unavailable");
    const forkId = [...hub.conversations.keys()].find((id) => id !== source.id)!;
    await expect(result).rejects.toThrow(`created native conversation ${forkId}`);
    await expect(result).rejects.toThrow("Import that native conversation to recover it");
    expect(hub.conversations.get(forkId)!.steps.slice(0, -1)).toEqual(
      hub.conversations.get(source.id)!.steps,
    );
    await expect(source.run("Continue after failed fork")).resolves.toMatchObject({
      finalText: "Reply on " + source.id,
    });
  });

  it("shares one Hub across concurrent sessions, forks, rewinds, and catalog reads until the last lease closes", async () => {
    const started: Array<Awaited<ReturnType<typeof multiConversationHub>>> = [];
    const openHub = vi.fn(async () => {
      const hub = await multiConversationHub({ dropForkResponse: true });
      started.push(hub);
      return hub;
    });
    const client = new AntigravityClient({ logger: pino({ enabled: false }), openHub });
    const config = { provider: "antigravity" as const, cwd: "/workspace", model: "test" };
    const [first, second, catalog] = await Promise.all([
      client.createSession(config),
      client.createSession(config),
      client.fetchCatalog({ scope: "workspace", cwd: "/workspace" }),
    ]);
    expect(openHub).toHaveBeenCalledTimes(1);
    expect(first.rpc).toBe(second.rpc);
    expect(catalog.models).toHaveLength(1);

    await first.run("Base turn");
    const reader = await client.openHistoryReader(first.describePersistence(), config);
    const page = await reader.readBefore();
    await reader.close();
    const boundary = page.entries.find((entry) => entry.item.type === "user_message")!;
    const forked = await client.forkSession(first, {
      boundaryMessageId: boundary.providerMessageId!,
      targetConfig: config,
    });
    expect(openHub).toHaveBeenCalledTimes(1);
    expect(forked.rpc).toBe(first.rpc);

    await forked.run("Second turn on fork");
    const forkReader = await client.openHistoryReader(forked.describePersistence(), config);
    const forkPage = await forkReader.readBefore();
    await forkReader.close();
    const secondUser = forkPage.entries.findLast((entry) => entry.item.type === "user_message")!;
    await forked.revertConversation({ messageId: secondUser.providerMessageId! });
    expect(openHub).toHaveBeenCalledTimes(1);
    expect(started[0]!.close).not.toHaveBeenCalled();

    await first.close();
    await forked.close();
    expect(started[0]!.close).not.toHaveBeenCalled();
    await expect(second.run("Still alive")).resolves.toMatchObject({
      finalText: "Reply on " + second.id,
    });

    await second.close();
    expect(started[0]!.close).toHaveBeenCalledTimes(1);

    const third = await client.createSession(config);
    expect(openHub).toHaveBeenCalledTimes(2);
    await third.close();
    expect(started[1]!.close).toHaveBeenCalledTimes(1);
    await client.shutdown();
  });

  it("recovers a nested fork whose native reference names the inherited step's original trajectory", async () => {
    const hub = await multiConversationHub({ dropForkResponse: true });
    const { cascadeId } = await hub.rpc.call({
      method: "StartCascade",
      body: {},
      schema: z.object({ cascadeId: z.string() }),
    });
    const step = user("copied input");
    step.metadata = {
      ...step.metadata,
      sourceTrajectoryStepInfo: {
        cascadeId: randomUUID(),
        trajectoryId: randomUUID(),
        stepIndex: 0,
      },
    };
    hub.conversations.get(cascadeId)!.steps.push(step);
    const targetId = randomUUID();
    expect(
      await startBranch(hub.rpc, {
        cwd: "/workspace",
        spec: {},
        targetId,
        parent: { conversationId: cascadeId, stepIndex: 0 },
      }),
    ).toBe(targetId);
  });

  it("keeps a partial native copy unresolved after a lost acknowledgment", async () => {
    const hub = await multiConversationHub();
    const { cascadeId } = await hub.rpc.call({
      method: "StartCascade",
      body: {},
      schema: z.object({ cascadeId: z.string() }),
    });
    hub.conversations.get(cascadeId)!.steps.push(user("first"));
    const input = {
      cwd: "/workspace",
      spec: {},
      targetId: randomUUID(),
      parent: { conversationId: cascadeId, stepIndex: 0 },
    };
    const id = await startBranch(hub.rpc, input);
    hub.conversations.get(id)!.steps.pop();
    await expect(startBranch(hub.rpc, input)).rejects.toMatchObject({
      code: "native_branch_outcome_unknown",
      message: expect.stringContaining(id),
    });
    expect(hub.conversations.size).toBe(2);
  });

  it("coalesces concurrent startBranch calls for the same reserved ID and waits while Hub stays healthy", async () => {
    const sourceId = randomUUID();
    const targetId = randomUUID();
    const sourceTrajectoryId = randomUUID();
    const targetTrajectoryId = randomUUID();
    const sourceSteps = [user("first")];
    let startCalls = 0;
    let statusCalls = 0;
    let releaseStart!: () => void;
    const startGate = new Promise<void>((resolve) => {
      releaseStart = resolve;
    });
    const rpc = await startMockRpcServer(async ({ method, body, res }) => {
      if (method === "GetStatus") {
        statusCalls += 1;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end("{}");
        return;
      }
      if (method === "StreamAgentStateUpdates") {
        writeConnectFrame(res, {
          conversationId: body.conversationId,
          trajectoryId: body.conversationId === sourceId ? sourceTrajectoryId : targetTrajectoryId,
          fullyIdle: true,
          mainTrajectoryUpdate: {
            stepsUpdate: { indices: [0], steps: [sourceSteps[0]!], totalLength: 1 },
          },
        });
        return;
      }
      if (method === "StartCascade") {
        startCalls += 1;
        await startGate;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ cascadeId: body.cascadeId }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{}");
    });
    const stagesA: string[] = [];
    const stagesB: string[] = [];
    const input = {
      cwd: "/workspace",
      spec: {},
      targetId,
      parent: { conversationId: sourceId, stepIndex: 0 },
      liveness: { probeIntervalMs: 25, probeTimeoutMs: 200, maxProbeFailures: 2 },
    };
    const first = startBranch(rpc, { ...input, onProgress: (stage) => stagesA.push(stage) });
    const second = startBranch(rpc, { ...input, onProgress: (stage) => stagesB.push(stage) });

    await vi.waitFor(() => expect(statusCalls).toBeGreaterThanOrEqual(3));
    expect(startCalls).toBe(1);
    releaseStart();

    await expect(Promise.all([first, second])).resolves.toEqual([targetId, targetId]);
    expect(stagesA).toContain("creating_branch");
    expect(stagesB).toContain("creating_branch");
  });

  it("aborts StartCascade when Hub stops answering GetStatus liveness probes", async () => {
    const targetId = randomUUID();
    const rpc = await startMockRpcServer(async ({ method, res }) => {
      if (method === "GetStatus" || method === "StartCascade") {
        // Intentionally hang to simulate an unresponsive Hub.
        return;
      }
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ message: "unavailable" }));
    });
    await expect(
      startBranch(rpc, {
        cwd: "/workspace",
        spec: {},
        targetId,
        liveness: {
          probeIntervalMs: 20,
          probeTimeoutMs: 40,
          maxProbeFailures: 2,
          confirmTimeoutMs: 80,
          pollIntervalMs: 20,
        },
      }),
    ).rejects.toMatchObject({
      code: "native_branch_outcome_unknown",
      message: expect.stringContaining("stopped responding"),
    });
  });

  it("waits for an external 'already being created' branch while Hub is healthy and adopts reused completed branches without calling StartCascade", async () => {
    const sourceId = randomUUID();
    const targetId = randomUUID();
    const sourceTrajectoryId = randomUUID();
    const targetTrajectoryId = randomUUID();
    const sourceStep = user("first");
    let targetReady = false;
    let targetReadAttempts = 0;
    let startCalls = 0;
    const rpc = await startMockRpcServer(async ({ method, body, res }) => {
      if (method === "GetStatus") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end("{}");
        return;
      }
      if (method === "StartCascade") {
        startCalls += 1;
        res.writeHead(409, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            message: `conversation with ID ${targetId} is already being created`,
          }),
        );
        return;
      }
      if (method === "StreamAgentStateUpdates") {
        if (body.conversationId === sourceId) {
          writeConnectFrame(res, {
            conversationId: sourceId,
            trajectoryId: sourceTrajectoryId,
            fullyIdle: true,
            mainTrajectoryUpdate: {
              stepsUpdate: { indices: [0], steps: [sourceStep], totalLength: 1 },
            },
          });
          return;
        }
        targetReadAttempts += 1;
        if (!targetReady) {
          // Simulate AGY blocking StreamAgentStateUpdates while creation is still in flight.
          if (targetReadAttempts >= 2) targetReady = true;
          return;
        }
        writeConnectFrame(res, {
          conversationId: targetId,
          trajectoryId: targetTrajectoryId,
          fullyIdle: true,
          mainTrajectoryUpdate: {
            parentReferences: [
              {
                conversationId: sourceId,
                trajectoryId: sourceTrajectoryId,
                stepIndex: 0,
                referenceType: "CORTEX_TRAJECTORY_REFERENCE_TYPE_FORK",
              },
            ],
            stepsUpdate: {
              indices: [1],
              steps: [
                {
                  type: "CORTEX_STEP_TYPE_SYSTEM_MESSAGE",
                  status: "CORTEX_STEP_STATUS_DONE",
                },
              ],
              totalLength: 2,
            },
          },
        });
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{}");
    });
    const stages: string[] = [];
    const recovered = await startBranch(rpc, {
      cwd: "/workspace",
      spec: {},
      targetId,
      parent: { conversationId: sourceId, stepIndex: 0 },
      onProgress: (stage) => stages.push(stage),
      liveness: {
        probeIntervalMs: 30,
        probeTimeoutMs: 60,
        maxProbeFailures: 3,
        pollIntervalMs: 20,
      },
    });
    expect(recovered).toBe(targetId);
    expect(startCalls).toBe(1);
    expect(stages).toEqual(["creating_branch", "confirming_branch"]);

    // Now that the branch is complete, a retry with reuseExisting adopts it without calling StartCascade.
    const adopted = await startBranch(rpc, {
      cwd: "/workspace",
      spec: {},
      targetId,
      reuseExisting: true,
      parent: { conversationId: sourceId, stepIndex: 0 },
      liveness: { probeIntervalMs: 30, probeTimeoutMs: 200, maxProbeFailures: 3 },
    });
    expect(adopted).toBe(targetId);
    expect(startCalls).toBe(1);
  });

  it("restarts the shared Hub after an unexpected exit and rejects per-session launch wrappers", async () => {
    const started: Array<Awaited<ReturnType<typeof multiConversationHub>>> = [];
    const openHub = vi.fn(async () => {
      const hub = await multiConversationHub();
      started.push(hub);
      return hub;
    });
    const client = new AntigravityClient({ logger: pino({ enabled: false }), openHub });
    const config = { provider: "antigravity" as const, cwd: "/workspace", model: "test" };

    await expect(
      client.createSession(config, {
        wrap: (command, args) => ({ command, args }),
      }),
    ).rejects.toThrow("per-session launch wrappers");
    expect(openHub).not.toHaveBeenCalled();

    const first = await client.createSession(config);
    expect(openHub).toHaveBeenCalledTimes(1);
    started[0]!.abort.abort(new Error("Hub crashed"));
    await first.close().catch(() => undefined);

    const recovered = await client.createSession(config);
    expect(openHub).toHaveBeenCalledTimes(2);
    await recovered.close();
    await client.shutdown();
  });
});

it("removes only Paseo's previous permission grants when changing modes after resume", () => {
  const base = {
    plannerConfig: {
      toolConfig: { permissionConfig: { effectiveGrants: { allow: ["read_file(/user-config)"] } } },
    },
  };
  const editing = cascadeConfig(
    base,
    { provider: "antigravity", cwd: "/workspace", modeId: "accept-edits" },
    model,
  );
  const restored = cascadeConfig(
    editing,
    { provider: "antigravity", cwd: "/workspace", modeId: "default" },
    model,
    ["read_file(/workspace)", "write_file(/workspace)"],
  );
  expect(restored).toMatchObject({
    plannerConfig: {
      toolConfig: {
        permissionConfig: {
          effectiveGrants: {
            allow: ["read_file(/user-config)", "read_file(/workspace)"],
          },
        },
      },
    },
  });
});

it("binds native question answers to the pending trajectory and preserves custom text", () => {
  const waiting: NativeStep = {
    type: "CORTEX_STEP_TYPE_ASK_QUESTION",
    status: "CORTEX_STEP_STATUS_WAITING",
    requestedInteraction: {
      askQuestion: { questions: [{ question: "Choose", options: [{ id: "a", text: "A" }] }] },
    },
  };
  const pending = pendingInteraction("conversation", "trajectory", 9, waiting)!;
  expect(
    interactionResponse(pending, {
      behavior: "allow",
      updatedInput: { answers: { "1": "custom answer" } },
    }),
  ).toMatchObject({
    trajectoryId: "trajectory",
    stepIndex: 9,
    askQuestion: {
      responses: [{ question: "Choose", selectedOptionIds: [], writeInResponse: "custom answer" }],
    },
  });
  expect(interactionResponse(pending, { behavior: "deny" })).toMatchObject({
    askQuestion: { cancelled: true },
  });
  expect(
    pendingInteraction("conversation", "trajectory", 9, { ...waiting, completedInteractions: [{}] })
      ?.request.id,
  ).not.toBe(pending.request.id);
});

it("rebinds current MCP identity and instructions while preserving user configuration", () => {
  const spec = sessionSpec(
    {
      builtinAgent: {
        cascadeConfig: {
          plannerConfig: {
            customizationConfig: {
              mcpServers: [
                { serverName: "user", command: "custom" },
                { serverName: "paseo", headers: { Authorization: "old" } },
              ],
            },
            promptSectionCustomizationConfig: {
              appendPromptSections: [
                { title: "User", content: "keep" },
                { title: "Paseo session", content: "old identity" },
              ],
            },
          },
        },
      },
    },
    { provider: "antigravity", cwd: "/project", systemPrompt: "new identity" },
    {
      mcpServers: {
        paseo: { type: "http", url: "http://localhost/new", headers: { Authorization: "current" } },
      },
    },
    ["paseo"],
  );
  const encoded = JSON.stringify(spec);
  expect(encoded).toContain("current");
  expect(encoded).toContain("http://localhost/new");
  expect(encoded).toContain("custom");
  expect(encoded).toContain("keep");
  expect(encoded).toContain("new identity");
  expect(encoded).not.toContain("old");
  expect(Object.keys(spec)).toEqual(["builtinAgent"]);
  expect(spec).toMatchObject({
    builtinAgent: {
      customizationDiscovery: {
        mcp: {
          inheritUser: true,
          servers: [
            { serverName: "user", command: "custom" },
            {
              serverName: expect.stringMatching(/^paseo__paseo_[a-f0-9]{12}$/),
              serverUrl: "http://localhost/new",
              headers: { Authorization: "current" },
            },
          ],
        },
      },
    },
  });
  const rebound = sessionSpec(
    spec,
    { provider: "antigravity", cwd: "/project" },
    {
      mcpServers: {
        paseo: {
          type: "http",
          url: "http://localhost/new",
          headers: { Authorization: "replacement" },
        },
      },
    },
    ["paseo"],
  );
  expect(JSON.stringify(rebound)).not.toContain('"current"');
  expect(JSON.stringify(rebound)).toContain("replacement");
  expect(JSON.stringify(rebound)).toContain("custom");
  expect(
    cascadeConfig({}, { provider: "antigravity", cwd: "/project", modeId: "default" }, model),
  ).toMatchObject({
    plannerConfig: {
      planModel: model.modelOrAlias.model,
      toolConfig: { autoAllowAllInteractions: false, mcp: { nonBlockingTurnLoad: false } },
    },
  });
});

it.each(["sessionId", "conversationId"])(
  "migrates legacy %s handles without discarding unknown metadata",
  (field) => {
    const old = {
      provider: "antigravity",
      sessionId: "plugin:" + JSON.stringify({ version: 1, data: { [field]: "native", future: 7 } }),
      metadata: { unknown: { keep: true } },
    };
    expect(nativeHandle(old)).toMatchObject({
      sessionId: "native",
      nativeHandle: "native",
      metadata: { ...old.metadata, agyLegacyHandle: old.sessionId },
    });
    expect(() => nativeHandle({ ...old, sessionId: "plugin:{}" })).toThrow();
  },
);
