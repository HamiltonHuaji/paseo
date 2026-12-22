import type { AgentModelDefinition, ProviderOptions } from "@getpaseo/protocol/agent-types";

export function findModelByReference(
  models: readonly AgentModelDefinition[] | null,
  modelId: string,
): AgentModelDefinition | null {
  if (!models || models.length === 0) return null;
  const normalizedModelId = modelId.trim();
  if (!normalizedModelId) return null;
  return (
    models.find((model) => model.id === normalizedModelId) ??
    models.find((model) => model.aliases?.includes(normalizedModelId)) ??
    null
  );
}

export function filterSelectableModels(
  models: AgentModelDefinition[] | null,
): AgentModelDefinition[] | null {
  return models?.filter((model) => model.isSelectable !== false) ?? null;
}

// COMPAT(antigravity-model-variants): added in v0.18.1, remove once flat AGY selections have migrated.
export function thinkingFromModelAlias(
  model: AgentModelDefinition | null,
  reference: string | null | undefined,
): string | undefined {
  if (!reference || reference === model?.id) return undefined;
  return model?.thinkingOptions?.find((option) => option.metadata?.nativeModelId === reference)?.id;
}

export function isOrchestratorActive(
  model: AgentModelDefinition | null,
  options: ProviderOptions | undefined,
  reference: string | null | undefined,
): boolean {
  const orchestratorId = model?.metadata?.orchestratorModelId;
  if (!model?.metadata?.orchestratorControl && !orchestratorId) return false;
  if (typeof options?.orchestrator === "boolean") return options.orchestrator;
  if (reference && reference !== model?.id) return reference === orchestratorId;
  return model?.metadata?.orchestratorDefault === true;
}
