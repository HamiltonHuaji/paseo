import { ANTIGRAVITY_MODES } from "@getpaseo/protocol/provider-manifest";
import { createHash } from "node:crypto";
import { z } from "zod";
import type {
  AgentCapabilityFlags,
  AgentLaunchContext,
  AgentPromptInput,
  AgentSessionConfig,
  McpServerConfig,
} from "../../agent-sdk-types.js";
import type { ModelSelection } from "./models.js";
import { JsonObject, type NativeModel } from "./native-schema.js";

export const CAPABILITIES: AgentCapabilityFlags = {
  supportsStreaming: true,
  supportsSessionPersistence: true,
  supportsSessionListing: true,
  supportsDynamicModes: true,
  supportsMcpServers: true,
  supportsReasoningStream: true,
  supportsToolInvocations: true,
  supportsNativeConversationFork: true,
  supportsRewindConversation: true,
};
export const MODES = ANTIGRAVITY_MODES;

export function validateMode(mode: string): void {
  if (!MODES.some((entry) => entry.id === mode))
    throw new Error("Unknown Antigravity permission mode: " + mode);
}

export function object(value: unknown): Record<string, unknown> {
  return JsonObject.parse(value ?? {});
}

export function ownedServers(config: AgentSessionConfig, launch?: AgentLaunchContext): string[] {
  return Object.keys({ ...config.mcpServers, ...launch?.mcpServers });
}

function applyModelSelection(
  builtin: Record<string, unknown>,
  planner: Record<string, unknown>,
  { native, executor }: ModelSelection,
) {
  builtin.model = native.modelOrAlias?.model;
  planner.planModel = builtin.model;
  builtin.defaultAgent = { ...object(builtin.defaultAgent), planExecute: Boolean(executor) };
  // A resumed input can still contain the previous executor.
  if (executor) planner.planExecuteConfig = { executionModel: executor.modelOrAlias?.model };
  else delete planner.planExecuteConfig;
}

export function sessionSpec(
  base: Record<string, unknown>,
  config: AgentSessionConfig,
  launch?: AgentLaunchContext,
  previousServerNames: readonly string[] = [],
  selection?: ModelSelection,
): Record<string, unknown> {
  const servers = { ...config.mcpServers, ...launch?.mcpServers };
  const owned = new Set([...previousServerNames, ...Object.keys(servers)]);
  const filterServers = (value: unknown) =>
    z
      .array(JsonObject)
      .parse(value ?? [])
      .filter((server) => {
        const name = z.string().parse(server.serverName);
        return ![...owned].some(
          (ownedName) => name === ownedName || name.startsWith(ownedName + "__paseo_"),
        );
      });
  const builtin = object(base.builtinAgent);
  const cascade = object(builtin.cascadeConfig ?? base.cascadeConfig);
  const planner = object(cascade.plannerConfig);
  if (selection) applyModelSelection(builtin, planner, selection);
  const customization = object(planner.customizationConfig ?? base.customizationConfig);
  const discovery = object(builtin.customizationDiscovery ?? planner.customizationDiscoveryConfig);
  const mcpDiscovery = object(discovery.mcp);
  const prompts = object(
    planner.promptSectionCustomizationConfig ?? base.promptSectionCustomization,
  );
  const sections = z
    .array(JsonObject)
    .parse(prompts.appendPromptSections ?? [])
    .filter((section) => section.title !== "Paseo session");
  const instructions = [
    config.systemPrompt,
    config.daemonAppendSystemPrompt,
    ...(config.pluginAppendSystemPrompt ?? []),
    ...(launch?.appendSystemPrompt ?? []),
    ...(config.modeId === "plan"
      ? ["Propose a plan and ask for approval before implementing changes."]
      : []),
  ].filter((text): text is string => Boolean(text));
  if (instructions.length)
    sections.push({ title: "Paseo session", content: instructions.join("\n\n") });
  const nativeServers = new Map<string, Record<string, unknown>>();
  for (const server of [
    ...filterServers(base.mcpServers),
    ...filterServers(base.launchedMcpServers),
    ...filterServers(customization.mcpServers),
    ...filterServers(mcpDiscovery.servers),
  ]) {
    nativeServers.set(z.string().parse(server.serverName), server);
  }
  for (const [name, server] of Object.entries(servers))
    nativeServers.set(name, nativeMcp(name, server, config.cwd));
  const effectiveDiscovery = {
    ...discovery,
    mcp: {
      ...mcpDiscovery,
      inheritUser: mcpDiscovery.inheritUser ?? true,
      servers: [...nativeServers.values()],
    },
  };
  // 1.5.20 accepts per-input overrides only through builtinAgent. The legacy
  // outer customization fields are mapped into its planner configuration.
  return {
    builtinAgent: {
      ...builtin,
      defaultAgent: { ...object(builtin.defaultAgent), isGoogle: true, isInteractive: true },
      customizationDiscovery: effectiveDiscovery,
      cascadeConfig: {
        ...cascade,
        plannerConfig: {
          ...planner,
          customizationDiscoveryConfig: effectiveDiscovery,
          promptSectionCustomizationConfig: { ...prompts, appendPromptSections: sections },
          customizationConfig: {
            ...customization,
            customizationDiscoveryConfig: effectiveDiscovery,
            workspacePaths: { absolutePaths: [config.cwd] },
            mcpServers: [],
          },
        },
      },
    },
  };
}

function nativeMcp(name: string, server: McpServerConfig, cwd: string): Record<string, unknown> {
  // Native MCP clients are cached by server name. Rotate that name with the
  // connection configuration so resume cannot reuse the previous caller's client.
  const identity = createHash("sha256").update(JSON.stringify(server)).digest("hex").slice(0, 12);
  const common = {
    serverName: name + "__paseo_" + identity,
    forceAllToolsEager: server.alwaysLoad ?? false,
  };
  if (server.type === "stdio")
    return {
      ...common,
      command: server.command,
      args: server.args ?? [],
      env: server.env ?? {},
      cwd,
    };
  return {
    ...common,
    serverUrl: server.url,
    headers: server.headers ?? {},
    disableStandaloneSse: server.type === "http",
  };
}

export function cascadeConfig(
  base: Record<string, unknown>,
  config: AgentSessionConfig,
  model: NativeModel,
  previousGrants: readonly string[] = [],
): Record<string, unknown> {
  validateMode(config.modeId ?? "default");
  const token = model.modelOrAlias?.model;
  if (token === undefined)
    throw new Error("Antigravity did not advertise a native token for model " + model.modelId);
  const planner = object(base.plannerConfig);
  const tool = object(planner.toolConfig);
  const permission = object(tool.permissionConfig);
  const grants = object(permission.effectiveGrants);
  const allow = z
    .array(z.string())
    .parse(grants.allow ?? [])
    .filter((grant) => !previousGrants.includes(grant));
  allow.push(...paseoPermissionGrants(config));
  return {
    ...base,
    plannerConfig: {
      ...planner,
      planModel: token,
      conversational: { ...object(planner.conversational), agenticMode: true },
      toolConfig: {
        ...tool,
        // The native default loads tools after the first turn starts. Wait for
        // session MCP discovery so the very first input can use Paseo's tools.
        mcp: { ...object(tool.mcp), nonBlockingTurnLoad: false },
        runCommand: {
          ...object(tool.runCommand),
          autoCommandConfig: {
            ...object(object(tool.runCommand).autoCommandConfig),
            autoExecutionPolicy:
              config.modeId === "full-access"
                ? "CASCADE_COMMANDS_AUTO_EXECUTION_EAGER"
                : "CASCADE_COMMANDS_AUTO_EXECUTION_OFF",
          },
        },
        permissionConfig: {
          ...permission,
          effectiveGrants: { ...grants, allow: [...new Set(allow)] },
        },
        autoAllowAllInteractions: config.modeId === "full-access",
      },
    },
  };
}

export function paseoPermissionGrants(config: AgentSessionConfig): string[] {
  return [
    "read_file(" + config.cwd + ")",
    ...(config.modeId === "accept-edits" ? ["write_file(" + config.cwd + ")"] : []),
  ];
}

export function nativePermissionGrants(config: Record<string, unknown>): string[] {
  return z
    .array(z.string())
    .parse(
      object(
        object(object(object(config.plannerConfig).toolConfig).permissionConfig).effectiveGrants,
      ).allow ?? [],
    );
}

interface NativePromptPayload {
  items: Array<{ text: string }>;
  media: Array<{ inlineData: string; mimeType: string }>;
}

export function promptPayload(prompt: AgentPromptInput): NativePromptPayload {
  if (typeof prompt === "string") return { items: [{ text: prompt }], media: [] };
  const payload: NativePromptPayload = { items: [], media: [] };
  for (const block of prompt) {
    if (block.type === "text") {
      payload.items.push({ text: block.text });
    } else if (block.type === "image") {
      // The Hub accepts the deprecated images field but drops it from the native input.
      payload.media.push({ inlineData: block.data, mimeType: block.mimeType });
    } else {
      throw new Error("Unsupported Antigravity attachment; attach text or an image");
    }
  }
  return payload;
}
