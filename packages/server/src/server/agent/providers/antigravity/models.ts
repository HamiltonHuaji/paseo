import type {
  AgentDraftControls,
  AgentModelDefinition,
  AgentOptionControl,
  AgentOptionToggleControl,
  AgentSessionConfig,
} from "../../agent-sdk-types.js";
import {
  defaultModelId,
  type ModelRoles,
  type NativeCatalog,
  type NativeModel,
} from "./native-schema.js";

export class AntigravitySelectionError extends Error {}

const ORCHESTRATOR: AgentOptionToggleControl = {
  type: "toggle",
  key: "orchestrator",
  label: "Orchestrator",
  icon: "Network",
  tooltip: "Use the selected model to plan and review work performed by an executor.",
  defaultValue: false,
};

// COMPAT(antigravity-presets): added in v0.18.1, remove once Hub stops listing
// these shortcuts and stored references have migrated. Roles come from GetMendelFlags.
const presetIds = new Map([
  ["gemini-4-neon", "gemini-pro-orchestrator-neon"],
  ["gemini-4-carbon", "gemini-pro-orchestrator"],
]);

export interface ModelSelection {
  model: string;
  thinkingOptionId?: string;
  native: NativeModel;
  executor?: NativeModel;
  controls: AgentOptionControl[];
}

type ModelConfig = Pick<AgentSessionConfig, "model" | "thinkingOptionId" | "providerOptions">;

function definition(model: NativeModel, defaultId?: string): AgentModelDefinition {
  return {
    provider: "antigravity",
    id: model.modelId,
    label: model.label,
    isDefault: model.modelId === defaultId,
    metadata: {
      supportedMimeTypes: Object.entries(model.supportedMimeTypes ?? {})
        .filter(([, enabled]) => enabled)
        .map(([mime]) => mime),
    },
  };
}

export class AntigravityModels {
  readonly models: AgentModelDefinition[];
  private readonly native = new Map<string, NativeModel>();
  private readonly byId = new Map<string, AgentModelDefinition>();
  private readonly replacements = new Map<string, string>();
  private readonly executors: AgentModelDefinition[];
  private readonly defaultId?: string;

  constructor(catalog: NativeCatalog, roles?: ModelRoles) {
    const enabled = catalog.clientModelConfigs.filter((model) => !model.disabled);
    for (const model of enabled) this.native.set(model.modelId, model);
    const override = defaultModelId(catalog);
    this.defaultId = override ?? enabled[0]?.modelId;

    this.registerGroups(catalog, enabled, override);
    for (const native of enabled) {
      if (!this.byId.has(native.modelId))
        this.byId.set(native.modelId, definition(native, this.defaultId));
    }
    this.executors = (roles?.executors ?? []).flatMap((id) => this.byId.get(id) ?? []);
    if (this.executors.length) {
      for (const id of roles?.orchestrators ?? []) {
        const model = this.byId.get(id);
        if (!model) continue;
        model.metadata = { ...model.metadata, orchestratorControl: ORCHESTRATOR };
        const preset = presetIds.get(id);
        if (preset && this.native.has(preset)) {
          model.aliases = [...(model.aliases ?? []), preset];
          model.metadata.orchestratorModelId = preset;
          model.metadata.orchestratorDefault = preset === this.defaultId;
          if (preset === this.defaultId) model.isDefault = true;
          this.byId.set(preset, model);
        }
      }
    }
    this.registerDeprecatedReplacements(catalog);
    this.models = [...new Set(enabled.map((model) => this.byId.get(model.modelId)!))];
  }

  private registerDeprecatedReplacements(catalog: NativeCatalog) {
    const raw = catalog.deprecatedModelReplacements ?? {};
    for (const [deprecatedId, replacement] of Object.entries(raw)) {
      const nextId = replacement.newModelId?.trim();
      if (!nextId || deprecatedId === nextId || this.byId.has(deprecatedId)) continue;
      this.replacements.set(deprecatedId, nextId);
    }
    for (const deprecatedId of this.replacements.keys()) {
      const resolvedId = this.resolveModelId(deprecatedId);
      const target = resolvedId ? this.byId.get(resolvedId) : undefined;
      if (!target) {
        this.replacements.delete(deprecatedId);
        continue;
      }
      if (resolvedId && resolvedId !== deprecatedId) {
        this.replacements.set(deprecatedId, resolvedId);
      }
      this.byId.set(deprecatedId, target);
      if (!target.aliases?.includes(deprecatedId)) {
        target.aliases = [...(target.aliases ?? []), deprecatedId];
      }
    }
  }

  private resolveModelId(id?: string): string | undefined {
    if (!id) return undefined;
    let current = id;
    const seen = new Set<string>();
    while (!seen.has(current)) {
      const next = this.replacements.get(current);
      if (!next) break;
      seen.add(current);
      current = next;
    }
    return current;
  }

  private registerGroups(catalog: NativeCatalog, enabled: NativeModel[], override?: string) {
    for (const [id, group] of Object.entries(catalog.groupedModels)) {
      const levels = group.supportedThinkingLevels.flatMap((level) => {
        const native = this.native.get(id + "-" + level.thinkingSuffix);
        return native ? [{ ...level, native }] : [];
      });
      if (!levels.length || this.native.has(id)) continue;
      // The selector's order is independent of the Hub's preferred variant.
      const first = enabled.find((model) => levels.some((level) => level.native === model));
      const preferred =
        levels.find((level) => level.native.modelId === override) ??
        levels.find((level) => level.thinkingSuffix === group.defaultThinkingSuffix) ??
        levels.find((level) => level.native === first)!;
      const model: AgentModelDefinition = {
        ...definition(preferred.native),
        isDefault: levels.some((level) => level.native.modelId === this.defaultId),
        id,
        label: group.displayName || id,
        aliases: levels.map((level) => level.native.modelId),
        defaultThinkingOptionId: preferred.thinkingSuffix,
        thinkingOptions: levels.map((level) => ({
          id: level.thinkingSuffix,
          label: level.thinkingDisplayName || level.thinkingSuffix,
          metadata: { nativeModelId: level.native.modelId },
          isDefault: level === preferred,
        })),
      };
      this.byId.set(id, model);
      for (const level of levels) this.byId.set(level.native.modelId, model);
    }
  }

  private model(id = this.defaultId) {
    const resolved = this.resolveModelId(id);
    const model = resolved && this.byId.get(resolved);
    if (model) return model;
    throw new AntigravitySelectionError(
      id
        ? "Antigravity model is unavailable: " + id
        : "Antigravity advertised no model; sign into the native Hub and check account eligibility",
    );
  }

  private variant(model: AgentModelDefinition, effort: unknown): NativeModel {
    const option = model.thinkingOptions?.find((level) => level.id === effort);
    if (effort != null && !option)
      throw new AntigravitySelectionError(
        `Antigravity thinking level '${effort}' is unavailable for ${model.label}`,
      );
    return this.native.get(option ? model.id + "-" + option.id : model.id)!;
  }

  // Each executor has its own set of valid efforts. The draft and profile
  // option models suspend a control's value when its key is no longer drawn.
  private effortKey(executor: AgentModelDefinition) {
    return "executionEffort." + executor.id;
  }

  supportsOption(key: string) {
    return (
      key === "orchestrator" ||
      key === "executionModel" ||
      this.executors.some((executor) => this.effortKey(executor) === key)
    );
  }

  draftControls(config: ModelConfig): AgentDraftControls {
    const resolvedModelId = this.resolveModelId(config.model);
    const model = this.model(resolvedModelId);
    const options = { ...config.providerOptions };
    const controls: AgentOptionControl[] = [];
    if (model.metadata?.orchestratorControl) {
      controls.push(ORCHESTRATOR);
      options.orchestrator ??=
        resolvedModelId && resolvedModelId !== model.id
          ? model.metadata.orchestratorModelId === resolvedModelId
          : model.metadata.orchestratorDefault === true;
    } else delete options.orchestrator;
    if (!options.orchestrator) {
      delete options.executionModel;
      for (const executor of this.executors) delete options[this.effortKey(executor)];
      return { controls, options };
    }
    const executor =
      this.executors.find((entry) => entry.id === options.executionModel) ?? this.executors[0];
    controls.push({
      type: "select",
      key: "executionModel",
      label: "Executor",
      icon: "Bot",
      defaultValue: this.executors[0].id,
      choices: this.executors.map(({ id, label }) => ({ value: id, label })),
    });
    if (executor.thinkingOptions?.length)
      controls.push({
        type: "select",
        key: this.effortKey(executor),
        label: "Executor effort",
        icon: "Brain",
        defaultValue: executor.defaultThinkingOptionId,
        choices: executor.thinkingOptions.map(({ id, label }) => ({ value: id, label })),
      });
    return { controls, options };
  }

  // On a model change, retain only choices supported by the new model.
  // Opening or sending an explicit config instead validates every active choice.
  select(config: ModelConfig, previous?: ModelSelection | null): ModelSelection {
    const resolvedModelId = this.resolveModelId(config.model);
    const model = this.model(resolvedModelId);
    const alias = model.thinkingOptions?.find(
      (level) => level.metadata?.nativeModelId === resolvedModelId,
    );
    const retained = model.thinkingOptions?.find(
      (level) => level.id === previous?.thinkingOptionId,
    );
    const thinkingOptionId =
      config.thinkingOptionId ?? alias?.id ?? retained?.id ?? model.defaultThinkingOptionId;
    const { controls, options } = this.draftControls(config);
    if (previous === undefined && config.providerOptions?.orchestrator && !options.orchestrator)
      throw new AntigravitySelectionError("Orchestrator is unavailable for " + model.label);
    if (options.orchestrator != null && typeof options.orchestrator !== "boolean")
      throw new AntigravitySelectionError("Antigravity orchestrator must be a boolean");
    let executor: NativeModel | undefined;
    if (options.orchestrator) {
      const id = options.executionModel ?? this.executors[0].id;
      const choice = this.executors.find((entry) => entry.id === id);
      if (!choice)
        throw new AntigravitySelectionError("Antigravity executor is unavailable: " + id);
      executor = this.variant(
        choice,
        options[this.effortKey(choice)] ?? choice.defaultThinkingOptionId,
      );
      if (executor.modelOrAlias?.model == null)
        throw new AntigravitySelectionError("Missing executor model token for " + choice.label);
    }
    return {
      model: model.id,
      thinkingOptionId,
      native: this.variant(model, thinkingOptionId),
      executor,
      controls,
    };
  }
}
