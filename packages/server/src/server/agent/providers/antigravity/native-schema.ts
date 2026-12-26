import { NativeTitleFields } from "./session-titles.js";
import { z } from "zod";

// JSON protobuf fields with default values are omitted. Validate at the transport
// boundary, retaining native configuration and tool payloads we do not interpret.
export const JsonObject = z.record(z.string(), z.unknown());
export const EmptyResponse = z.object({});
const ErrorDetails = z.object({
  userErrorMessage: z.string().optional(),
  shortError: z.string().optional(),
  modelErrorMessage: z.string().optional(),
});
export const NativeSpec = JsonObject;
const PromptItem = z.object({ text: z.string().optional() }).passthrough();
export const NativeStep = z
  .object({
    type: z.string(),
    status: z.string().optional(),
    metadata: z
      .object({
        createdAt: z.string().optional(),
        executionId: z.string().optional(),
        modelApiContentId: z.string().optional(),
        toolCall: z
          .object({
            id: z.string().optional(),
            name: z.string().optional(),
            argumentsJson: z.string().optional(),
          })
          .optional(),
        sourceTrajectoryStepInfo: z
          .object({
            cascadeId: z.string().optional(),
            trajectoryId: z.string().optional(),
            stepIndex: z.number().default(0),
          })
          .optional(),
      })
      .passthrough()
      .optional(),
    userInput: z
      .object({
        userResponse: z.string().optional(),
        items: z.array(PromptItem).optional(),
        clientMessageId: z.string().optional(),
        userConfig: JsonObject.optional(),
        userAgentSpec: NativeSpec.optional(),
      })
      .passthrough()
      .optional(),
    plannerResponse: z
      .object({
        response: z.string().optional(),
        modifiedResponse: z.string().optional(),
        thinking: z.string().optional(),
      })
      .passthrough()
      .optional(),
    requestedInteraction: JsonObject.optional(),
    completedInteractions: z.array(z.unknown()).optional(),
    taskDetails: z
      .object({
        id: z.string().optional(),
      })
      .passthrough()
      .optional(),
    runCommand: z
      .object({
        commandLine: z.string().optional(),
        cwd: z.string().optional(),
        exitCode: z.number().optional(),
        combinedOutput: z.object({ full: z.string().optional() }).optional(),
      })
      .passthrough()
      .optional(),
    invokeSubagent: z
      .object({
        subagents: z
          .array(z.object({ typeName: z.string().optional(), role: z.string().optional() }))
          .optional(),
        results: z.array(z.object({ conversationId: z.string().optional() })).optional(),
      })
      .passthrough()
      .optional(),
    error: ErrorDetails.optional(),
    errorMessage: z.object({ error: ErrorDetails.optional() }).optional(),
    systemMessage: z
      .object({
        agentMessage: z
          .object({
            content: z.string().optional(),
            hideFromUser: z.boolean().optional(),
            eventType: z.string().optional(),
          })
          .optional(),
      })
      .optional(),
  })
  .passthrough();
export type NativeStep = z.infer<typeof NativeStep>;
export const NativeMetadata = z
  .object({
    createdAt: z.string().optional(),
    parentConversationId: z.string().optional(),
    workspaceUris: z.array(z.string()).optional(),
    staticConfig: NativeSpec.optional(),
  })
  .passthrough();
const Reference = z.object({
  conversationId: z.string().optional(),
  trajectoryId: z.string().optional(),
  stepIndex: z.number().default(0),
  referenceType: z.string().optional(),
});
export const NativeState = z.object({
  conversationId: z.string(),
  trajectoryId: z.string(),
  status: z.string().optional(),
  executableStatus: z.string().optional(),
  executorLoopStatus: z.string().optional(),
  fullyIdle: z.boolean().optional(),
  openElsewhere: z.boolean().optional(),
  mainTrajectoryUpdate: z
    .object({
      metadata: NativeMetadata.optional(),
      status: z.string().optional(),
      fullyIdle: z.boolean().optional(),
      killed: z.boolean().optional(),
      lastStepError: ErrorDetails.optional(),
      parentReferences: z.array(Reference).optional(),
      stepsUpdate: z
        .object({
          indices: z.array(z.number().int().nonnegative()).default([]),
          steps: z.array(NativeStep).default([]),
          totalLength: z.number().int().nonnegative().default(0),
          pageBounds: z
            .object({ startIndex: z.number().default(0), endIndexExclusive: z.number().optional() })
            .optional(),
        })
        .optional(),
    })
    .optional(),
  turnsUpdate: z
    .object({
      turns: z
        .array(
          z.object({
            index: z.number().default(0),
            startStepIndex: z.number().default(0),
            startTime: z.string().optional(),
          }),
        )
        .default([]),
      totalLength: z.number().default(0),
    })
    .optional(),
  backgroundTasksUpdate: z
    .object({
      indices: z.array(z.number()).default([]),
      backgroundTasks: z
        .array(
          z.object({
            taskSnapshot: z
              .object({
                taskId: z.string().optional(),
                toolName: z.string().optional(),
                toolSummary: z.string().optional(),
                description: z.string().optional(),
              })
              .passthrough()
              .optional(),
            step: NativeStep.optional(),
          }),
        )
        .default([]),
      totalLength: z.number().default(0),
    })
    .optional(),
  pendingAgentMessagesUpdate: z
    .object({
      pendingAgentMessages: z.array(z.unknown()).default([]),
      totalLength: z.number().default(0),
    })
    .optional(),
});
export type NativeState = z.infer<typeof NativeState>;
export function foregroundIdle(state: NativeState): boolean {
  return (
    state.executableStatus === "CASCADE_RUN_STATUS_IDLE" &&
    state.executorLoopStatus === "CASCADE_RUN_STATUS_IDLE"
  );
}
export const StateResponse = z.object({ update: NativeState });
export const StartResponse = z.object({ cascadeId: z.string().min(1) });
const ModelReference = z.object({
  model: z.union([z.string(), z.number()]).optional(),
  alias: z.union([z.string(), z.number()]).optional(),
});
export const ModelConfig = z.object({
  label: z.string(),
  modelId: z.string(),
  modelOrAlias: ModelReference.optional(),
  disabled: z.boolean().optional(),
  supportedMimeTypes: z.record(z.string(), z.boolean()).optional(),
});
export const ModelResponse = z.object({
  errorMessage: z.string().optional(),
  clientModelConfigs: z.array(ModelConfig).default([]),
  groupedModels: z
    .record(
      z.string(),
      z.object({
        displayName: z.string().optional(),
        defaultThinkingSuffix: z.string().optional(),
        supportedThinkingLevels: z
          .array(
            z.object({
              thinkingSuffix: z.string(),
              thinkingDisplayName: z.string().optional(),
            }),
          )
          .default([]),
      }),
    )
    .default({}),
  defaultOverrideModelConfig: z
    .object({ modelOrAlias: ModelReference.optional(), versionId: z.string().optional() })
    .optional(),
  deprecatedModelReplacements: z
    .record(
      z.string(),
      z.object({
        newModelId: z.string().optional(),
        oldModelEnum: z.union([z.string(), z.number()]).optional(),
        newModelEnum: z.union([z.string(), z.number()]).optional(),
      }),
    )
    .default({}),
});
export const ModelFlags = z.object({
  experimentConfig: z
    .object({
      experiments: z
        .array(
          z.object({
            keyString: z.string().optional(),
            disabled: z.boolean().optional(),
            string: z.string().optional(),
          }),
        )
        .default([]),
    })
    .optional(),
});

const ModelRoles = z.object({
  orchestrators: z.array(z.string()),
  executors: z.array(z.string()),
});
export type ModelRoles = z.infer<typeof ModelRoles>;

export function modelRoles(flags: z.infer<typeof ModelFlags>): ModelRoles | undefined {
  const active = flags.experimentConfig?.experiments.filter((flag) => !flag.disabled);
  if (!active?.some((flag) => flag.keyString === "enable-orchestrator-model-selection")) return;
  const roles = active.find((flag) => flag.keyString === "orchestrator-model-roles")?.string;
  if (!roles) return undefined;
  try {
    const parsed = ModelRoles.safeParse(JSON.parse(roles));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

export type NativeModel = z.infer<typeof ModelConfig>;
export type NativeCatalog = z.infer<typeof ModelResponse>;
export function defaultModelId(catalog: NativeCatalog): string | undefined {
  const reference = catalog.defaultOverrideModelConfig?.modelOrAlias;
  if (!reference) return undefined;
  return catalog.clientModelConfigs.find(
    (model) =>
      !model.disabled &&
      model.modelOrAlias?.model === reference.model &&
      model.modelOrAlias?.alias === reference.alias,
  )?.modelId;
}
export const SummariesResponse = z.object({
  trajectorySummaries: z
    .record(
      z.string(),
      NativeTitleFields.extend({
        trajectoryId: z.string(),
        createdTime: z.string().optional(),
        lastModifiedTime: z.string().optional(),
        forkParentConversationId: z.string().optional(),
        trajectoryMetadata: NativeMetadata.optional(),
        workspaces: z
          .array(z.object({ workspaceFolderAbsoluteUri: z.string().optional() }))
          .optional(),
      }),
    )
    .default({}),
});

export function isTerminal(step: NativeStep): boolean {
  return [
    "CORTEX_STEP_STATUS_DONE",
    "CORTEX_STEP_STATUS_ERROR",
    "CORTEX_STEP_STATUS_CANCELED",
  ].includes(step.status ?? "");
}

export function nativeError(step: NativeStep): string | undefined {
  const error = step.errorMessage?.error ?? step.error;
  return error?.shortError ?? error?.modelErrorMessage ?? error?.userErrorMessage;
}
