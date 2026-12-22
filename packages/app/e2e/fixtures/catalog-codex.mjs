import readline from "node:readline";
import { randomUUID } from "node:crypto";

const fast = { id: "priority", name: "Fast", description: "Faster processing, increased usage" };
const ultra = {
  id: "ultrafast",
  name: "Ultrafast",
  description: "Lowest latency, increased usage",
};
const models = [
  { id: "gpt-6.1-sol", displayName: "GPT-6.1 Sol", isDefault: true, serviceTiers: [fast, ultra] },
  { id: "gpt-6-sol", displayName: "GPT-6 Sol", serviceTiers: [fast] },
  { id: "gpt-6.3-astra", displayName: "GPT-6.3 Astra" },
].map((model) =>
  Object.assign(model, {
    model: model.id,
    defaultReasoningEffort: "medium",
    supportedReasoningEfforts: [
      { reasoningEffort: "medium", description: "Medium" },
      ...(model.id === "gpt-6.3-astra"
        ? [{ reasoningEffort: "persistent", description: "Persistent" }]
        : []),
    ],
  }),
);

function send(message) {
  process.stdout.write(JSON.stringify(message) + "\n");
}
let sleep;
function respond(method, params) {
  switch (method) {
    case "initialize":
      return { userAgent: "codex/0.159.0" };
    case "model/list":
      return { data: models };
    case "config/read":
      return { config: { model: models[0].id, model_reasoning_effort: "medium" } };
    case "collaborationMode/list":
      return { data: [] };
    case "skills/list":
      return { data: [] };
    case "thread/list":
    case "thread/loaded/list":
      return { data: [] };
    case "thread/start":
      return { thread: { id: randomUUID() }, model: params.model };
    case "thread/resume":
      return { thread: { id: params.threadId } };
    case "thread/read":
      return { thread: { id: params.threadId, turns: [] } };
    case "turn/steer": {
      if (!sleep || sleep.turnId !== params.expectedTurnId)
        throw new Error("Expected a sleeping turn");
      send({ method: "item/completed", params: { ...sleep, completedAtMs: Date.now() } });
      sleep = undefined;
      return { turnId: params.expectedTurnId };
    }
    case "turn/interrupt":
      send({
        method: "turn/completed",
        params: { threadId: params.threadId, turn: { id: params.turnId, status: "interrupted" } },
      });
      return {};
    case "turn/start": {
      const turnId = randomUUID();
      setTimeout(() => {
        send({
          method: "turn/started",
          params: { threadId: params.threadId, turn: { id: turnId } },
        });
        if (params.effort === "persistent") {
          sleep = {
            threadId: params.threadId,
            turnId,
            startedAtMs: Date.now(),
            item: { id: randomUUID(), type: "sleep", durationMs: 600_000 },
          };
          send({ method: "item/started", params: sleep });
          return;
        }
        send({
          method: "item/completed",
          params: {
            threadId: params.threadId,
            turnId,
            item: {
              id: randomUUID(),
              type: "agentMessage",
              text: "Ready to work on this project.",
            },
          },
        });
        send({
          method: "turn/completed",
          params: { threadId: params.threadId, turn: { id: turnId, status: "completed" } },
        });
      }, 50);
      return { turn: { id: turnId } };
    }
    default:
      throw new Error(`Unsupported Codex fixture request: ${method}`);
  }
}

if (process.argv.includes("--version")) {
  console.log("codex-cli 0.159.0");
} else {
  readline.createInterface({ input: process.stdin }).on("line", (line) => {
    const request = JSON.parse(line);
    if (request.id === undefined) return;
    try {
      send({ id: request.id, result: respond(request.method, request.params ?? {}) });
    } catch (error) {
      send({ id: request.id, error: { code: -32601, message: error.message } });
    }
  });
}
