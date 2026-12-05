import { z } from "zod";
import type { CodexAppServerClient } from "./app-server-transport.js";

// Mirrors codex-rs/tui/src/{app/thread_title,temporary_structured_request}.rs in 0.174.0.
const titleModel = "gpt-5.6-luna";
const instructions =
  "Generate a concise, single-line task title of at most 36 characters and under five words where possible. Start with an imperative verb. Capitalize only the first word unless the user's language, proper nouns, acronyms, or code terms require otherwise. Preserve ticket references exactly. Write in the user's language. Do not use quotes, markdown, or trailing punctuation. Do not answer the request.\n\nUser prompt:\n";
const schema = {
  type: "object",
  properties: { title: { type: "string", minLength: 1, maxLength: 36 } },
  required: ["title"],
  additionalProperties: false,
};
const disabledFeatures = [
  "apps",
  "code_mode",
  "code_mode_only",
  "context_management",
  "current_time_reminder",
  "deferred_executor",
  "enable_fanout",
  "goals",
  "hooks",
  "image_generation",
  "memories",
  "multi_agent",
  "multi_agent_v2",
  "plugins",
  "request_permissions_tool",
  "shell_snapshot",
  "shell_tool",
  "standalone_web_search",
  "token_budget",
  "tool_suggest",
  "unified_exec",
  "view_image",
];

type TitleClient = Pick<
  CodexAppServerClient,
  "request" | "setNotificationHandler" | "setUnexpectedTerminationHandler"
>;

export async function generateCodexThreadTitle(
  client: TitleClient,
  options: {
    cwd: string;
    model: string;
    provider: string;
    providerDefinitions?: unknown;
    prompt: string;
    signal: AbortSignal;
    listModels: () => Promise<ReadonlyArray<{ id: string; model?: string }>>;
  },
): Promise<string | null> {
  const { cwd, provider, signal } = options;
  let model = options.model;
  if (provider === "openai") {
    const { account } = z
      .object({ account: z.object({ type: z.string() }).nullish() })
      .parse(await client.request("account/read", { refreshToken: false }));
    if (
      account?.type === "chatgpt" &&
      (await options.listModels()).some((m) => (m.model ?? m.id) === titleModel)
    )
      model = titleModel;
  }
  const { config } = z
    .object({ config: z.object({ mcp_servers: z.record(z.string(), z.unknown()).nullish() }) })
    .parse(await client.request("config/read", { cwd, includeLayers: false }));
  const started = z
    .object({
      thread: z.object({ id: z.string() }),
      sandbox: z.object({ type: z.literal("readOnly") }),
    })
    .parse(
      await client.request("thread/start", {
        cwd,
        model,
        modelProvider: provider,
        threadSource: "thread_title",
        ephemeral: true,
        permissions: ":read-only",
        approvalPolicy: "never",
        runtimeWorkspaceRoots: [],
        environments: [],
        dynamicTools: [],
        selectedCapabilityRoots: [],
        config: {
          ...Object.fromEntries(disabledFeatures.map((feature) => ["features." + feature, false])),
          ...(options.providerDefinitions ? { model_providers: options.providerDefinitions } : {}),
          "cloud.skills.enabled": false,
          "skills.include_instructions": false,
          "tools.experimental_request_user_input.enabled": false,
          "tools.update_plan.enabled": false,
          web_search: "disabled",
          mcp_servers: Object.fromEntries(
            Object.keys(config.mcp_servers ?? {}).map((key) => [key, { enabled: false }]),
          ),
        },
      }),
    );
  const threadId = started.thread.id;
  let prompt = instructions;
  let size = Buffer.byteLength(prompt);
  for (const ch of options.prompt.trim()) {
    size += Buffer.byteLength(ch);
    if (size > 960) break;
    prompt += ch;
  }
  let response = "";
  let resolveTurn!: () => void;
  let rejectTurn!: (err: unknown) => void;
  const completed = new Promise<void>((resolve, reject) => {
    resolveTurn = resolve;
    rejectTurn = reject;
  });
  const abort = () => rejectTurn(signal.reason);
  signal.throwIfAborted();
  signal.addEventListener("abort", abort, { once: true });
  client.setUnexpectedTerminationHandler(rejectTurn);
  client.setNotificationHandler((method, raw) => {
    const params = z
      .object({ threadId: z.string(), item: z.unknown().optional(), turn: z.unknown().optional() })
      .safeParse(raw);
    if (!params.success || params.data.threadId !== threadId) return;
    if (method === "item/completed") {
      const item = z
        .object({ type: z.literal("agentMessage"), text: z.string().max(8192) })
        .safeParse(params.data.item);
      if (item.success) response = item.data.text;
    } else if (method === "turn/completed") {
      const turn = z.object({ status: z.literal("completed") }).safeParse(params.data.turn);
      if (turn.success) resolveTurn();
      else rejectTurn(new Error("Codex title turn did not complete"));
    }
  });
  try {
    await Promise.all([
      completed,
      client.request("turn/start", {
        threadId,
        input: [{ type: "text", text: prompt, text_elements: [] }],
        outputSchema: schema,
        permissions: ":read-only",
        runtimeWorkspaceRoots: [],
        ...(model === titleModel ? { effort: "low" } : {}),
      }),
    ]);
    const { title } = z.object({ title: z.string() }).parse(JSON.parse(response));
    const normalized = title
      .trim()
      .replace(/^["'`“”‘’]+|["'`“”‘’]+$/gu, "")
      .trim()
      .replace(/\s+/gu, " ")
      .replace(/[.?!]+$/u, "")
      .trimEnd();
    return [...normalized].slice(0, 36).join("") || null;
  } finally {
    signal.removeEventListener("abort", abort);
  }
}
